/**
 * nftAiGenerator.ts — local NFT AI image generation pipeline.
 *
 * Prompt -> Ollama (text only, enhances prompt + title/traits metadata)
 *        -> local image engine command (generate.sh <prompt> <out.png> [seed])
 *        -> PNG data URI + metadata returned for mint-form prefill.
 *
 * Design constraints:
 * - Fail closed: feature flag off or image engine missing => unavailable
 *   (route returns 503); the NFT tab itself never depends on this module.
 * - Ollama is optional enrichment. If it is down, slow, or returns invalid
 *   JSON, the job continues with deterministic fallback metadata derived
 *   from the user's prompt (metadataSource: "fallback") instead of failing.
 * - Single-concurrency queue: the target engine runs on a phone-class
 *   device, so jobs are processed strictly one at a time.
 * - No new DB schema: jobs live in memory with a short TTL; the result is
 *   a data URI the client prefills into the existing create/mint flow,
 *   which already stores data-URI image_url values.
 * - The image command is executed with execFile argument arrays only
 *   (never a shell), so prompt text cannot inject shell syntax.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const NFT_AI_STYLES = [
  "digital-art",
  "anime",
  "photoreal",
  "pixel-art",
  "3d-render",
  "watercolor",
  "cyberpunk",
  "fantasy",
] as const;
export type NftAiStyle = (typeof NFT_AI_STYLES)[number];

export const NFT_AI_MAX_PROMPT = 500;
export const NFT_AI_MIN_PROMPT = 3;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface NftAiTrait {
  trait_type: string;
  value: string;
}

export interface NftAiMetadata {
  title: string;
  description: string;
  enhancedPrompt: string;
  traits: NftAiTrait[];
}

export type NftAiJobStatus =
  | "queued"
  | "enhancing"
  | "generating"
  | "done"
  | "error";

export interface NftAiJobView {
  jobId: string;
  status: NftAiJobStatus;
  queuePosition: number;
  prompt: string;
  style: string;
  seed: number;
  createdAt: string;
  expiresAt: string;
  metadataSource?: "ollama" | "fallback";
  result?: {
    imageDataUri: string;
    metadata: NftAiMetadata;
  };
  error?: string;
}

export interface NftAiGeneratorConfig {
  enabled: boolean;
  ollamaUrl: string;
  ollamaModel: string;
  ollamaTimeoutMs: number;
  imageCmd: string;
  imageTimeoutMs: number;
  jobTtlMs: number;
  maxQueue: number;
  rateLimitWindowMs: number;
  rateLimitPerAddress: number;
  rateLimitPerIp: number;
}

export interface NftAiGeneratorDeps {
  fetchFn?: typeof fetch;
  execFileFn?: (
    file: string,
    args: string[],
    options: { timeout: number; shell: false },
  ) => Promise<void>;
  readFileFn?: (filePath: string) => Buffer;
  unlinkFn?: (filePath: string) => void;
  accessFn?: (filePath: string) => boolean;
  tmpDir?: string;
  now?: () => number;
  randomUUID?: () => string;
  randomSeed?: () => number;
  log?: (msg: string, meta?: Record<string, unknown>) => void;
}

export class NftAiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/* ── Prompt validation ────────────────────────────────────────────────────── */

// Minimal explicit-content denylist. This is a floor, not a moderation
// system: the local engine/operator remains responsible for output review.
const BLOCKED_PROMPT_TERMS = [
  "child sexual",
  "csam",
  "underage sex",
  "non-consensual",
  "revenge porn",
];

export function validateNftAiPrompt(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new NftAiError(400, "INVALID_PROMPT", "prompt is required");
  }
  const prompt = raw.trim().replace(/\s+/g, " ");
  if (prompt.length < NFT_AI_MIN_PROMPT) {
    throw new NftAiError(400, "INVALID_PROMPT", `prompt must be at least ${NFT_AI_MIN_PROMPT} characters`);
  }
  if (prompt.length > NFT_AI_MAX_PROMPT) {
    throw new NftAiError(400, "INVALID_PROMPT", `prompt must be ≤ ${NFT_AI_MAX_PROMPT} characters`);
  }
  // Reject control characters (incl. NUL/newlines after whitespace folding).
  if (/[\u0000-\u001f\u007f]/.test(prompt)) {
    throw new NftAiError(400, "INVALID_PROMPT", "prompt contains invalid characters");
  }
  const lower = prompt.toLowerCase();
  if (BLOCKED_PROMPT_TERMS.some((term) => lower.includes(term))) {
    throw new NftAiError(400, "INVALID_PROMPT", "prompt contains disallowed content");
  }
  return prompt;
}

export function validateNftAiStyle(raw: unknown): NftAiStyle {
  if (typeof raw === "string" && (NFT_AI_STYLES as readonly string[]).includes(raw)) {
    return raw as NftAiStyle;
  }
  throw new NftAiError(400, "INVALID_STYLE", `style must be one of: ${NFT_AI_STYLES.join(", ")}`);
}

/* ── Metadata schema validation + deterministic fallback ──────────────────── */

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned || cleaned.length > max) return null;
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Strictly validate Ollama-returned metadata. Returns null on any schema
 * violation so the caller falls back to deterministic metadata; never
 * partially trusts model output.
 */
export function parseNftAiMetadata(raw: unknown): NftAiMetadata | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = cleanString(obj.title, 80);
  const description = cleanString(obj.description, 500);
  const enhancedPrompt = cleanString(obj.enhancedPrompt, 1000);
  if (!title || !description || !enhancedPrompt) return null;
  if (!Array.isArray(obj.traits) || obj.traits.length > 8) return null;
  const traits: NftAiTrait[] = [];
  for (const entry of obj.traits) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const traitType = cleanString((entry as Record<string, unknown>).trait_type, 40);
    const value = cleanString((entry as Record<string, unknown>).value, 60);
    if (!traitType || !value) return null;
    traits.push({ trait_type: traitType, value });
  }
  return { title, description, enhancedPrompt, traits };
}

export function fallbackNftAiMetadata(prompt: string, style: string): NftAiMetadata {
  const words = prompt.replace(/[^\p{L}\p{N} ]/gu, "").split(" ").filter(Boolean);
  const titleWords = words.slice(0, 5);
  const title =
    titleWords.length > 0
      ? titleWords.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ").slice(0, 80)
      : "Untitled AI Creation";
  return {
    title,
    description: `AI-generated ${style} artwork: ${prompt}`.slice(0, 500),
    enhancedPrompt: `${prompt}, ${style} style, highly detailed, digital artwork`,
    traits: [
      { trait_type: "Style", value: style },
      { trait_type: "Source", value: "OrahDEX AI (local)" },
    ],
  };
}

/* ── Generator ────────────────────────────────────────────────────────────── */

interface InternalJob {
  id: string;
  owner: string;
  prompt: string;
  style: NftAiStyle;
  seed: number;
  status: NftAiJobStatus;
  createdAtMs: number;
  expiresAtMs: number;
  metadataSource?: "ollama" | "fallback";
  result?: { imageDataUri: string; metadata: NftAiMetadata };
  error?: string;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function nftAiConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NftAiGeneratorConfig {
  const int = (value: string | undefined, fallback: number) => {
    const n = Number.parseInt(value ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    // Default OFF: production (Replit) has no local engine, so the feature
    // must be explicitly enabled where an engine actually exists.
    enabled: env.NFT_AI_GENERATOR_ENABLED === "true",
    ollamaUrl: (env.OLLAMA_URL ?? "http://127.0.0.1:11434").replace(/\/$/, ""),
    ollamaModel: env.OLLAMA_MODEL ?? "llama3.1:8b",
    ollamaTimeoutMs: int(env.OLLAMA_TIMEOUT_MS, 30_000),
    imageCmd: expandHome(env.NFT_IMAGE_CMD ?? "~/orahdex-preview/nft-gen/generate.sh"),
    imageTimeoutMs: int(env.NFT_IMAGE_TIMEOUT_MS, 300_000),
    jobTtlMs: int(env.NFT_AI_JOB_TTL_MS, 15 * 60_000),
    maxQueue: int(env.NFT_AI_MAX_QUEUE, 8),
    rateLimitWindowMs: int(env.NFT_AI_RATE_WINDOW_MS, 10 * 60_000),
    rateLimitPerAddress: int(env.NFT_AI_RATE_PER_ADDRESS, 3),
    rateLimitPerIp: int(env.NFT_AI_RATE_PER_IP, 6),
  };
}

export function createNftAiGenerator(
  config: NftAiGeneratorConfig,
  deps: NftAiGeneratorDeps = {},
) {
  const fetchFn = deps.fetchFn ?? fetch;
  const execFileFn =
    deps.execFileFn ??
    ((file: string, args: string[], options: { timeout: number; shell: false }) =>
      new Promise<void>((resolve, reject) => {
        execFile(file, args, { timeout: options.timeout, shell: false }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      }));
  const readFileFn = deps.readFileFn ?? ((p: string) => readFileSync(p));
  const unlinkFn =
    deps.unlinkFn ??
    ((p: string) => {
      try {
        unlinkSync(p);
      } catch {
        /* already gone */
      }
    });
  const accessFn =
    deps.accessFn ??
    ((p: string) => {
      try {
        accessSync(p, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  const tmpDir = deps.tmpDir ?? os.tmpdir();
  const now = deps.now ?? (() => Date.now());
  const randomUUID = deps.randomUUID ?? (() => crypto.randomUUID());
  const randomSeed = deps.randomSeed ?? (() => crypto.randomInt(0, 2 ** 31));
  const log = deps.log ?? (() => {});

  const jobs = new Map<string, InternalJob>();
  const queue: string[] = [];
  let running = false;
  const rateHits = new Map<string, number[]>();

  function availability(): { available: boolean; reason?: string } {
    if (!config.enabled) {
      return { available: false, reason: "AI generation is not enabled on this server." };
    }
    if (!accessFn(config.imageCmd)) {
      return { available: false, reason: "Local image engine is unavailable on this server." };
    }
    return { available: true };
  }

  function pruneExpired(): void {
    const t = now();
    for (const [id, job] of jobs) {
      if (job.expiresAtMs <= t && job.status !== "enhancing" && job.status !== "generating") {
        jobs.delete(id);
        const idx = queue.indexOf(id);
        if (idx >= 0) queue.splice(idx, 1);
      }
    }
  }

  function checkRateLimit(key: string, max: number): void {
    const t = now();
    const hits = (rateHits.get(key) ?? []).filter((ts) => t - ts < config.rateLimitWindowMs);
    if (hits.length >= max) {
      rateHits.set(key, hits);
      throw new NftAiError(
        429,
        "RATE_LIMITED",
        "Too many AI generation requests — please wait a few minutes and try again.",
      );
    }
    hits.push(t);
    rateHits.set(key, hits);
  }

  async function enhanceWithOllama(prompt: string, style: NftAiStyle): Promise<NftAiMetadata | null> {
    const instruction = [
      "You are an NFT metadata assistant. Given a user prompt and art style,",
      "respond with ONLY a JSON object with exactly these keys:",
      '"title" (string, max 80 chars), "description" (string, max 500 chars),',
      '"enhancedPrompt" (string, max 1000 chars, a detailed image-generation prompt),',
      '"traits" (array of up to 8 objects {"trait_type": string, "value": string}).',
      `Style: ${style}`,
      `User prompt: ${prompt}`,
    ].join("\n");
    const res = await fetchFn(`${config.ollamaUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.ollamaModel,
        prompt: instruction,
        stream: false,
        format: "json",
      }),
      signal: AbortSignal.timeout(config.ollamaTimeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const body = (await res.json()) as { response?: unknown };
    if (typeof body.response !== "string") return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.response);
    } catch {
      return null;
    }
    return parseNftAiMetadata(parsed);
  }

  async function runJob(job: InternalJob): Promise<void> {
    job.status = "enhancing";
    let metadata: NftAiMetadata;
    try {
      const enhanced = await enhanceWithOllama(job.prompt, job.style);
      if (enhanced) {
        metadata = enhanced;
        job.metadataSource = "ollama";
      } else {
        metadata = fallbackNftAiMetadata(job.prompt, job.style);
        job.metadataSource = "fallback";
        log("nft-ai: Ollama returned invalid metadata, using fallback", { jobId: job.id });
      }
    } catch (err: any) {
      metadata = fallbackNftAiMetadata(job.prompt, job.style);
      job.metadataSource = "fallback";
      log("nft-ai: Ollama unavailable, using fallback metadata", {
        jobId: job.id,
        err: err?.message,
      });
    }

    job.status = "generating";
    const outPath = path.join(tmpDir, `nft-ai-${job.id}.png`);
    try {
      // Argument array + shell:false — prompt text is data, never shell syntax.
      await execFileFn(config.imageCmd, [metadata.enhancedPrompt, outPath, String(job.seed)], {
        timeout: config.imageTimeoutMs,
        shell: false,
      });
      const png = readFileFn(outPath);
      if (png.length === 0 || png.length > MAX_IMAGE_BYTES || !png.subarray(0, 8).equals(PNG_MAGIC)) {
        throw new Error("Image engine did not produce a valid PNG");
      }
      job.result = {
        imageDataUri: `data:image/png;base64,${png.toString("base64")}`,
        metadata,
      };
      job.status = "done";
    } catch (err: any) {
      job.status = "error";
      job.error = "Image generation failed. Please try again.";
      log("nft-ai: image engine failed", { jobId: job.id, err: err?.message });
    } finally {
      unlinkFn(outPath);
    }
  }

  function pump(): void {
    if (running) return;
    const nextId = queue.shift();
    if (!nextId) return;
    const job = jobs.get(nextId);
    if (!job) {
      pump();
      return;
    }
    running = true;
    runJob(job)
      .catch((err) => {
        job.status = "error";
        job.error = "Image generation failed. Please try again.";
        log("nft-ai: unexpected job failure", { jobId: job.id, err: err?.message });
      })
      .finally(() => {
        running = false;
        pruneExpired();
        pump();
      });
  }

  function view(job: InternalJob): NftAiJobView {
    const queueIndex = queue.indexOf(job.id);
    return {
      jobId: job.id,
      status: job.status,
      queuePosition: job.status === "queued" ? queueIndex + 1 : 0,
      prompt: job.prompt,
      style: job.style,
      seed: job.seed,
      createdAt: new Date(job.createdAtMs).toISOString(),
      expiresAt: new Date(job.expiresAtMs).toISOString(),
      ...(job.metadataSource ? { metadataSource: job.metadataSource } : {}),
      ...(job.status === "done" && job.result ? { result: job.result } : {}),
      ...(job.status === "error" && job.error ? { error: job.error } : {}),
    };
  }

  return {
    availability,

    submit(params: { address: string; ip: string; prompt: string; style: NftAiStyle }): NftAiJobView {
      const avail = availability();
      if (!avail.available) {
        throw new NftAiError(503, "AI_GENERATOR_UNAVAILABLE", avail.reason ?? "AI generation unavailable.");
      }
      pruneExpired();
      if (queue.length >= config.maxQueue) {
        throw new NftAiError(
          503,
          "AI_QUEUE_FULL",
          "AI generation queue is full — please try again in a few minutes.",
        );
      }
      checkRateLimit(`addr:${params.address.toLowerCase()}`, config.rateLimitPerAddress);
      checkRateLimit(`ip:${params.ip}`, config.rateLimitPerIp);

      const t = now();
      const job: InternalJob = {
        id: randomUUID(),
        owner: params.address.toLowerCase(),
        prompt: params.prompt,
        style: params.style,
        seed: randomSeed(),
        status: "queued",
        createdAtMs: t,
        expiresAtMs: t + config.jobTtlMs,
      };
      jobs.set(job.id, job);
      queue.push(job.id);
      const result = view(job);
      pump();
      return result;
    },

    /** Owner-scoped lookup. Job ids are unguessable UUIDs (capability
     *  token) and the caller must also present the owning address. */
    getJob(jobId: string, address: string): NftAiJobView | null {
      pruneExpired();
      const job = jobs.get(jobId);
      if (!job || job.owner !== address.toLowerCase()) return null;
      return view(job);
    },

    /** Test/ops introspection. */
    _internals: { jobs, queue, isRunning: () => running },
  };
}

export type NftAiGenerator = ReturnType<typeof createNftAiGenerator>;
