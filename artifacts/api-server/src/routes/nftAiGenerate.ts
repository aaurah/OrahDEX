/**
 * nftAiGenerate.ts — NFT "Generate with AI" endpoints (local engine).
 *
 * POST /nft/ai/generate        create a generation job (signed challenge)
 * GET  /nft/ai/generate/:jobId poll job status/result (owner address +
 *      x-nft-ai-poll-token header from the submit response)
 * GET  /nft/ai/status          availability probe for the frontend panel
 *
 * Auth reuses the social signed-challenge flow: the wallet signs a
 * server-issued challenge (POST /api/social/challenge, action
 * "nft-ai-generate") binding { address, prompt, style }; non-EVM actors
 * fail closed, consistent with social mutations.
 *
 * The feature is opt-in (NFT_AI_GENERATOR_ENABLED=true) and requires the
 * local image engine command (NFT_IMAGE_CMD). Where either is missing
 * (e.g. production Replit) endpoints return a clear 503 and the NFT tab
 * shows an unavailable state instead of breaking.
 */
import { Router, type IRouter } from "express";
import rateLimit from "express-rate-limit";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";
import { createDbCloudSpendStore } from "../lib/aiCloudSpendCap.js";
import { createDbAiJobStore } from "../lib/aiJobStore.js";
import { requireSocialMutationAuth } from "../lib/socialMutationAuth.js";
import {
  createNftAiGenerator,
  nftAiConfigFromEnv,
  validateNftAiPrompt,
  validateNftAiStyle,
  validateNftImageProvider,
  validateNftImageQuality,
  validateNftImageSize,
  NftAiError,
  type NftAiGenerator,
} from "../lib/nftAiGenerator.js";

const router: IRouter = Router();

let generator: NftAiGenerator | null = null;
function getGenerator(): NftAiGenerator {
  if (!generator) {
    generator = createNftAiGenerator(nftAiConfigFromEnv(), {
      log: (msg, meta) => logger.info(meta ?? {}, msg),
      // Persisted global daily cloud spend cap (C2): survives restarts
      // and is shared across instances; cloud fails closed without it.
      cloudSpendStore: createDbCloudSpendStore(pool),
      // Persisted jobs + poll-token hashes (AI04): polls survive
      // restarts and routing to another instance; queued jobs are
      // recovered (atomic claim prevents double execution).
      jobStore: createDbAiJobStore(pool),
    });
    if (typeof generator.recoverPersistedJobs === "function") {
      // AI04: retry recovery with backoff — a DB outage at startup
      // must not strand queued persisted jobs until the next restart.
      const gen = generator;
      const attemptRecovery = (attempt: number): void => {
        void gen.recoverPersistedJobs().catch((err) => {
          logger.warn({ err: err?.message, attempt }, "NFT AI persisted job recovery failed");
          if (attempt < 6) {
            const timer = setTimeout(() => attemptRecovery(attempt + 1), 5_000 * 2 ** attempt);
            timer.unref?.();
          }
        });
      };
      attemptRecovery(0);
    }
  }
  return generator;
}

// Outer per-IP throttle for job creation; per-address/IP job limits are
// enforced inside the generator as well.
const createLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({ error: "Too many image requests — please wait a minute." }),
});

// Polling is expected every few seconds while a job runs.
const pollLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({ error: "Too many status requests — please slow down." }),
});

function sendError(res: any, err: unknown): void {
  if (err instanceof NftAiError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  logger.error({ err: (err as any)?.message }, "NFT AI generation request failed");
  res.status(500).json({ error: "Internal server error" });
}

/* GET /nft/ai/status — availability probe (no auth, no side effects).
   Contract (C1): the Create Post + NFT panels enable provider options
   from `providers` booleans and preselect `defaultProvider`; returning
   only `available` left every option disabled (dead UI). Booleans only
   — no keys, endpoints, spend counts or engine paths are disclosed. */
router.get("/nft/ai/status", (_req, res) => {
  const avail = getGenerator().availability();
  const providers = {
    termux: avail.providers?.termux === true,
    flux: avail.providers?.flux === true,
    openai: avail.providers?.openai === true,
    ideogram: avail.providers?.ideogram === true,
  };
  res.json({
    available: avail.available === true && Object.values(providers).some(Boolean),
    providers,
    defaultProvider: avail.defaultProvider ?? "termux",
    // AI05/AI02: machine-readable per-provider unavailability (e.g.
    // CLOUD_BUDGET_DISABLED, CLOUD_MODEL_UNPRICED) so panels can show
    // why a cloud option is disabled instead of offering a dead button.
    ...(avail.providerReasonCodes && Object.keys(avail.providerReasonCodes).length > 0
      ? { providerReasons: avail.providerReasonCodes }
      : {}),
    ...(avail.available
      ? {}
      : {
          reason: avail.reason ?? "AI generation is unavailable on this server.",
          ...(avail.reasonCode ? { reasonCode: avail.reasonCode } : {}),
        }),
  });
});

/* POST /nft/ai/generate — create job */
router.post("/nft/ai/generate", createLimiter, async (req, res) => {
  try {
    const gen = getGenerator();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const address = typeof body.address === "string" ? body.address : "";
    const prompt = validateNftAiPrompt(body.prompt);
    const style = validateNftAiStyle(body.style ?? "digital-art");
    const provider = validateNftImageProvider(body.provider ?? gen.availability().defaultProvider ?? "termux");
    const quality = validateNftImageQuality(body.quality ?? "high");
    const size = validateNftImageSize(body.size ?? "1024x1024");
    const avail = gen.availability(provider);
    if (!avail.available) {
      res.status(503).json({
        error: avail.reason,
        code: avail.reasonCode ??
          (provider === "termux" ? "AI_GENERATOR_UNAVAILABLE" : "CLOUD_PROVIDER_UNCONFIGURED"),
      });
      return;
    }

    // Context recomputed server-side from the actual request fields.
    if (
      !requireSocialMutationAuth(req, res, address, "nft-ai-generate", {
        address: address.toLowerCase(),
        prompt,
        style,
        provider,
        quality,
        size,
      })
    ) {
      return;
    }

    const job = await gen.submitAsync({ address, ip: req.ip ?? "unknown", prompt, style, provider, quality, size });
    res.status(202).json(job);
  } catch (err) {
    sendError(res, err);
  }
});

/* GET /nft/ai/generate/:jobId?address=0x… — poll job */
router.get("/nft/ai/generate/:jobId", pollLimiter, async (req, res) => {
  try {
    const address = typeof req.query.address === "string" ? req.query.address : "";
    if (!address) {
      res.status(400).json({ error: "address query parameter required" });
      return;
    }
    // Poll requires the submit-time poll token (header), not just the
    // public owner address + job UUID (F-5).
    const pollToken = req.header("x-nft-ai-poll-token") ?? "";
    // AI04: verify against shared storage so polls work after a
    // restart or on another instance (hash comparison only).
    const gen = getGenerator();
    const verified = typeof gen.verifyPollTokenAsync === "function"
      ? await gen.verifyPollTokenAsync(String(req.params.jobId), address, pollToken)
      : gen.verifyPollToken(String(req.params.jobId), address, pollToken);
    if (!verified) {
      res.status(404).json({
        error: "Job not found or expired. Please generate again.",
        code: "JOB_NOT_FOUND",
      });
      return;
    }
    const job = typeof gen.getJobAsync === "function"
      ? await gen.getJobAsync(String(req.params.jobId), address)
      : gen.getJob(String(req.params.jobId), address);
    if (!job) {
      res.status(404).json({
        error: "Job not found or expired. Please generate again.",
        code: "JOB_NOT_FOUND",
      });
      return;
    }
    res.json(job);
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
