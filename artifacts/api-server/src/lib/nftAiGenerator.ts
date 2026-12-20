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
 * - Jobs are persisted in shared storage when a job store is wired
 *   (AI04, aiJobStore.ts): ownership, status, hashed poll token, expiry
 *   and result survive restarts and polls routed to another instance.
 *   The in-memory map is only a cache/queue for this instance. The
 *   result is a data URI the client prefills into the existing
 *   create/mint flow, which already stores data-URI image_url values.
 * - The image command is executed with execFile argument arrays only
 *   (never a shell), so prompt text cannot inject shell syntax.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, readFileSync, statSync, unlinkSync } from "node:fs";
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

export const NFT_IMAGE_PROVIDERS = ["termux", "flux", "openai", "ideogram"] as const;
export type NftImageProvider = (typeof NFT_IMAGE_PROVIDERS)[number];
export const NFT_IMAGE_QUALITIES = ["low", "medium", "high"] as const;
export type NftImageQuality = (typeof NFT_IMAGE_QUALITIES)[number];
export const NFT_IMAGE_SIZES = ["1024x1024", "1024x1536", "1536x1024"] as const;
export type NftImageSize = (typeof NFT_IMAGE_SIZES)[number];

export function validateNftImageProvider(raw: unknown): NftImageProvider {
  if (typeof raw === "string" && (NFT_IMAGE_PROVIDERS as readonly string[]).includes(raw)) return raw as NftImageProvider;
  throw new NftAiError(400, "INVALID_PROVIDER", `provider must be one of: ${NFT_IMAGE_PROVIDERS.join(", ")}`);
}
export function validateNftImageQuality(raw: unknown): NftImageQuality {
  if (typeof raw === "string" && (NFT_IMAGE_QUALITIES as readonly string[]).includes(raw)) return raw as NftImageQuality;
  throw new NftAiError(400, "INVALID_QUALITY", `quality must be one of: ${NFT_IMAGE_QUALITIES.join(", ")}`);
}
export function validateNftImageSize(raw: unknown): NftImageSize {
  if (typeof raw === "string" && (NFT_IMAGE_SIZES as readonly string[]).includes(raw)) return raw as NftImageSize;
  throw new NftAiError(400, "INVALID_SIZE", `size must be one of: ${NFT_IMAGE_SIZES.join(", ")}`);
}

/** Published list-price estimates (USD/image, checked 2026-12-19).
 *  FLUX.1 dev via fal: $0.025/megapixel rounded up. Ideogram 4.5:
 *  $0.03/$0.06/$0.10 by quality. OpenAI GPT Image: token-billed;
 *  square estimates low/medium/high, non-square scaled ~1.5x. */
export function estimateNftImageCostUsd(provider: NftImageProvider, quality: NftImageQuality, size: NftImageSize): number {
  if (provider === "termux") return 0;
  const [w, h] = size.split("x").map(Number);
  if (provider === "flux") return Math.ceil((w * h) / 1_000_000) * 0.025;
  if (provider === "ideogram") return quality === "low" ? 0.03 : quality === "medium" ? 0.06 : 0.1;
  const base = quality === "low" ? 0.011 : quality === "medium" ? 0.053 : 0.211;
  return Math.round(base * (size === "1024x1024" ? 1 : 1.5) * 1000) / 1000;
}

/** AI02 — explicitly priced cloud model allowlist. Only these exact
 *  provider models have known pricing, so only these may ever run a
 *  paid generation. A configured model outside this list (env typo,
 *  newer/pricier model, unknown vendor slug) is rejected fail-closed
 *  instead of being reserved at a guessed estimate. Adding a model
 *  requires pricing it here first. */
export const PRICED_CLOUD_MODELS: Record<Exclude<NftImageProvider, "termux">, string> = {
  flux: "fal-ai/flux/dev",
  openai: "gpt-image-2.6-sunburst",
  ideogram: "ideogram-4-5",
};

export function cloudModelFor(config: {
  fluxModel?: string; openaiImageModel?: string; ideogramModel?: string;
}, provider: Exclude<NftImageProvider, "termux">): string {
  if (provider === "flux") return config.fluxModel ?? PRICED_CLOUD_MODELS.flux;
  if (provider === "openai") return config.openaiImageModel ?? PRICED_CLOUD_MODELS.openai;
  return config.ideogramModel ?? PRICED_CLOUD_MODELS.ideogram;
}

/** True only for an allowlisted model with known pricing (AI02). */
export function isPricedCloudModel(
  config: { fluxModel?: string; openaiImageModel?: string; ideogramModel?: string },
  provider: NftImageProvider,
): boolean {
  if (provider === "termux") return true;
  return cloudModelFor(config, provider) === PRICED_CLOUD_MODELS[provider];
}

/** AI02 — conservative maximum reservation (USD) for one paid job.
 *  Provider APIs do not return authoritative per-request billing, so
 *  the global cap reserves 2x the published list-price estimate,
 *  rounded up to the cent, rather than the estimate itself: token-
 *  billed (OpenAI) and megapixel-rounded (FLUX) charges above the
 *  estimate are absorbed by the margin instead of silently exceeding
 *  the operator's daily budget. The reservation is never refunded on
 *  failure (conservative: never under-counts spend). Operators should
 *  also set independent provider-account spending limits. */
export function conservativeReserveUsd(
  provider: NftImageProvider, quality: NftImageQuality, size: NftImageSize,
): number {
  const estimate = estimateNftImageCostUsd(provider, quality, size);
  if (estimate <= 0) return 0;
  return Math.ceil(estimate * 2 * 100) / 100;
}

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
  provider: NftImageProvider;
  quality: NftImageQuality;
  size: NftImageSize;
  estimatedCostUsd: number;
  /** Conservative amount reserved against the global cap (AI02). */
  reservedCostUsd?: number;
  /** Returned once at submit; required to poll (F-5). */
  pollToken?: string;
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
  defaultProvider?: NftImageProvider;
  falApiKey?: string;
  openaiApiKey?: string;
  ideogramApiKey?: string;
  fluxModel?: string;
  openaiImageModel?: string;
  ideogramModel?: string;
  cloudTimeoutMs?: number;
  cloudRateLimitPerAddress?: number;
  cloudDailyCapPerAddress?: number;
  cloudDailyCapPerIp?: number;
  /** Global persisted daily cloud spend cap, USD (C2). 0/unset in a
   *  manually built config = cloud fails closed unless set. */
  cloudGlobalDailyCapUsd?: number;
}

/** Persisted global spend reservation (see aiCloudSpendCap.ts). */
export interface CloudSpendStore {
  reserve: (input: { day: string; costUsd: number; capUsd: number }) => Promise<boolean>;
}

/** AI04 — persisted generation job (shared storage). The raw poll
 *  token is never stored, only its SHA-256 hash. No IP is persisted. */
export interface PersistedAiJob {
  id: string;
  owner: string;
  prompt: string;
  style: NftAiStyle;
  provider: NftImageProvider;
  quality: NftImageQuality;
  size: NftImageSize;
  seed: number;
  status: NftAiJobStatus;
  pollTokenHash: string;
  estimatedCostUsd: number;
  reservedCostUsd: number;
  /** UTC day the submit-time reservation was charged to (AI03). */
  reservedDay: string | null;
  metadataSource?: "ollama" | "fallback";
  result?: { imageDataUri: string; metadata: NftAiMetadata };
  error?: string;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface AiJobStore {
  /** Insert only; false = a row with this id already exists. */
  create: (job: PersistedAiJob) => Promise<boolean | void>;
  /**
   * Conditional transition (AI04): apply only when the stored status is
   * in expectedStatuses (when given) and never overwrite a terminal
   * state with a different state. False = a newer/terminal writer won;
   * the stale update was discarded, not applied.
   */
  update: (job: PersistedAiJob, expectedStatuses?: readonly NftAiJobStatus[]) => Promise<boolean | void>;
  /**
   * Atomically reserve global cloud spend AND insert the job in one
   * DB transaction (AI04): either both commit or neither does, so a
   * failed job insert cannot leave an orphaned reservation and a
   * refused reservation cannot leave an unreserved paid job.
   * False = cap reached (nothing written).
   */
  createWithReservation?: (
    job: PersistedAiJob,
    reservation: { day: string; costUsd: number; capUsd: number },
  ) => Promise<boolean>;
  get: (jobId: string) => Promise<PersistedAiJob | null>;
  /** Atomically claim a queued job for execution (queued -> generating).
   *  False = another instance already owns it; never run it twice. */
  claim: (jobId: string) => Promise<boolean>;
  /** Queued jobs not yet executed (restart recovery), oldest first. */
  listQueued: (limit: number) => Promise<PersistedAiJob[]>;
  /** Delete expired finished jobs; returns rows removed. */
  pruneExpired: (nowMs: number) => Promise<number>;
  /** Mark long-stale queued/running jobs error (crashed instance).
   *  Running jobs are never re-executed: the paid request may already
   *  have happened, so re-running could double-charge. */
  failStale: (cutoffMs: number) => Promise<number>;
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
  /** Required for cloud providers; without it cloud fails closed (C2). */
  cloudSpendStore?: CloudSpendStore;
  /** Shared job persistence (AI04). Wired in production routes; when
   *  present, submitAsync persists before queueing and polls can be
   *  served by any instance. */
  jobStore?: AiJobStore;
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
  // Model output becomes argv[0] of the image engine: it must pass the
  // same denylist as user prompts and must not look like a CLI option.
  const lowerEnhanced = enhancedPrompt.toLowerCase();
  if (BLOCKED_PROMPT_TERMS.some((term) => lowerEnhanced.includes(term))) return null;
  if (enhancedPrompt.startsWith("-")) return null;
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
  provider: NftImageProvider;
  quality: NftImageQuality;
  size: NftImageSize;
  estimatedCostUsd: number;
  reservedCostUsd: number;
  reservedDay: string | null;
  metadataSource?: "ollama" | "fallback";
  result?: { imageDataUri: string; metadata: NftAiMetadata };
  error?: string;
  pollTokenHash: string;
  /** AI04: terminal state is durably stored (or no store is wired).
   *  Until true the job is retained in memory and persistence is
   *  retried — a paid result must not be pruned while its only copy
   *  is in this process. */
  terminalPersisted?: boolean;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function safeModelSlug(raw: string | undefined, fallback: string): string {
  return raw && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(raw) && !raw.includes("..") && !raw.includes("//")
    ? raw
    : fallback;
}

/**
 * Global cloud spend cap (USD/day, all users/instances). Default $5/day.
 * An explicit value that is unparsable or negative fails closed (0 =
 * cloud disabled) rather than silently reverting to the default.
 */
export function globalDailyCapUsd(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 5;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 10_000);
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
    defaultProvider: (NFT_IMAGE_PROVIDERS as readonly string[]).includes(env.NFT_IMAGE_PROVIDER ?? "")
      ? (env.NFT_IMAGE_PROVIDER as NftImageProvider)
      : "termux",
    // Server-env only, provider-specific names only. A shared fallback key
    // would be sent to whichever vendor the user selects (cross-provider
    // key leakage), so NFT_CLOUD_API_KEY is deliberately not honoured.
    falApiKey: env.NFT_FAL_API_KEY || env.FAL_KEY || undefined,
    openaiApiKey: env.NFT_OPENAI_API_KEY || env.OPENAI_API_KEY || undefined,
    ideogramApiKey: env.NFT_IDEOGRAM_API_KEY || env.IDEOGRAM_API_KEY || undefined,
    // Model slugs are interpolated into provider URL paths; restrict them
    // to slug characters so env values cannot traverse to other endpoints
    // with the API key attached.
    fluxModel: safeModelSlug(env.NFT_FLUX_MODEL, "fal-ai/flux/dev"),
    openaiImageModel: safeModelSlug(env.NFT_OPENAI_IMAGE_MODEL, "gpt-image-2.6-sunburst"),
    ideogramModel: safeModelSlug(env.NFT_IDEOGRAM_MODEL, "ideogram-4-5"),
    cloudTimeoutMs: int(env.NFT_CLOUD_TIMEOUT_MS, 120_000),
    cloudRateLimitPerAddress: int(env.NFT_CLOUD_RATE_PER_ADDRESS, 2),
    cloudDailyCapPerAddress: int(env.NFT_CLOUD_DAILY_CAP_PER_ADDRESS, 5),
    cloudDailyCapPerIp: int(env.NFT_CLOUD_DAILY_CAP_PER_IP, 10),
    cloudGlobalDailyCapUsd: globalDailyCapUsd(env.NFT_CLOUD_GLOBAL_DAILY_CAP_USD),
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

  const configuredDefaultProvider: NftImageProvider = config.defaultProvider ?? "termux";

  type ProviderState = { available: boolean; reason?: string; reasonCode?: string };
  function providerState(provider: NftImageProvider): ProviderState {
    if (!config.enabled) {
      return { available: false, reasonCode: "AI_GENERATOR_UNAVAILABLE", reason: "AI generation is not enabled on this server." };
    }
    if (provider === "termux") {
      return accessFn(config.imageCmd)
        ? { available: true }
        : { available: false, reasonCode: "AI_GENERATOR_UNAVAILABLE", reason: "Local image engine is unavailable on this server." };
    }
    const key = provider === "flux" ? config.falApiKey
      : provider === "openai" ? config.openaiApiKey : config.ideogramApiKey;
    if (!key) {
      return { available: false, reasonCode: "CLOUD_PROVIDER_UNCONFIGURED", reason: `Cloud provider "${provider}" is not configured on this server.` };
    }
    // AI02: unknown-pricing models never run paid generation.
    if (!isPricedCloudModel(config, provider)) {
      return { available: false, reasonCode: "CLOUD_MODEL_UNPRICED", reason: `Cloud provider "${provider}" is configured with a model that has no approved pricing.` };
    }
    // AI05: a zero/disabled global budget means cloud is unavailable,
    // not "available until submit rejects it".
    if (!((config.cloudGlobalDailyCapUsd ?? 0) > 0)) {
      return { available: false, reasonCode: "CLOUD_BUDGET_DISABLED", reason: "Cloud generation budget is disabled on this server. Use the free local engine." };
    }
    if (!deps.cloudSpendStore) {
      return { available: false, reasonCode: "CLOUD_SPEND_CAP_UNAVAILABLE", reason: "Cloud generation is unavailable right now. Use the free local engine or try again later." };
    }
    return { available: true };
  }
  function providerAvailable(provider: NftImageProvider): boolean {
    return providerState(provider).available;
  }
  function providersStatus(): Record<NftImageProvider, boolean> {
    return {
      termux: providerAvailable("termux"),
      flux: providerAvailable("flux"),
      openai: providerAvailable("openai"),
      ideogram: providerAvailable("ideogram"),
    };
  }
  function availability(provider?: NftImageProvider): {
    available: boolean;
    reason?: string;
    reasonCode?: string;
    providers: Record<NftImageProvider, boolean>;
    providerReasonCodes: Partial<Record<NftImageProvider, string>>;
    defaultProvider: NftImageProvider;
  } {
    const providers = providersStatus();
    const providerReasonCodes: Partial<Record<NftImageProvider, string>> = {};
    for (const id of NFT_IMAGE_PROVIDERS) {
      const st = providerState(id);
      if (!st.available && st.reasonCode) providerReasonCodes[id] = st.reasonCode;
    }
    // Never preselect a provider that cannot actually run (AI05).
    const effectiveDefault = providers[configuredDefaultProvider]
      ? configuredDefaultProvider
      : (NFT_IMAGE_PROVIDERS.find((id) => providers[id]) ?? configuredDefaultProvider);
    const base = { providers, providerReasonCodes, defaultProvider: effectiveDefault };
    if (provider) {
      const st = providerState(provider);
      return st.available
        ? { ...base, available: true }
        : { ...base, available: false, reason: st.reason, reasonCode: st.reasonCode };
    }
    if (Object.values(providers).some(Boolean)) return { ...base, available: true };
    const st = providerState(configuredDefaultProvider);
    return { ...base, available: false, reason: st.reason, reasonCode: st.reasonCode };
  }

  const MAX_RETAINED_RESULT_BYTES = 64 * 1024 * 1024;
  const MAX_RETAINED_JOBS = 200;

  function pruneExpired(): void {
    const t = now();
    for (const [id, job] of jobs) {
      // Only finished jobs expire: a queued job behind slow local jobs
      // must not be pruned before it ever runs.
      if (job.expiresAtMs <= t && (job.status === "done" || job.status === "error") &&
          job.terminalPersisted !== false) {
        jobs.delete(id);
        const idx = queue.indexOf(id);
        if (idx >= 0) queue.splice(idx, 1);
      }
    }
    // rateHits was never pruned: many addresses/IPs grew it without bound.
    for (const [key, hits] of rateHits) {
      const alive = hits.filter((ts) => t - ts < Math.max(config.rateLimitWindowMs, 24 * 60 * 60_000));
      if (alive.length === 0) rateHits.delete(key);
      else if (alive.length !== hits.length) rateHits.set(key, alive);
    }
    // Aggregate cap on retained results (each up to ~11 MB base64): evict
    // oldest finished jobs first.
    let retainedBytes = 0;
    for (const job of jobs.values()) retainedBytes += job.result?.imageDataUri.length ?? 0;
    if (retainedBytes > MAX_RETAINED_RESULT_BYTES || jobs.size > MAX_RETAINED_JOBS) {
      for (const [id, job] of jobs) {
        if (retainedBytes <= MAX_RETAINED_RESULT_BYTES && jobs.size <= MAX_RETAINED_JOBS) break;
        if ((job.status === "done" || job.status === "error") && job.terminalPersisted !== false) {
          retainedBytes -= job.result?.imageDataUri.length ?? 0;
          jobs.delete(id);
        }
      }
    }
  }

  function rateLimitExceeded(key: string, max: number): boolean {
    const t = now();
    const hits = (rateHits.get(key) ?? []).filter((ts) => t - ts < config.rateLimitWindowMs);
    rateHits.set(key, hits);
    return hits.length >= max;
  }
  function recordRateHit(key: string): void {
    rateHits.set(key, [...(rateHits.get(key) ?? []), now()]);
  }
  function checkRateLimit(key: string, max: number): void {
    if (rateLimitExceeded(key, max)) {
      throw new NftAiError(
        429,
        "RATE_LIMITED",
        "Too many AI generation requests — please wait a few minutes and try again.",
      );
    }
    recordRateHit(key);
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

  /* ── Cloud providers (keys from server env only, never logged) ── */
  function imageDataUriFromBuffer(buf: Buffer): string {
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) throw new Error("Cloud provider returned an invalid image");
    if (buf.subarray(0, 8).equals(PNG_MAGIC)) return `data:image/png;base64,${buf.toString("base64")}`;
    if (buf[0] === 0xff && buf[1] === 0xd8) return `data:image/jpeg;base64,${buf.toString("base64")}`;
    if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP")
      return `data:image/webp;base64,${buf.toString("base64")}`;
    throw new Error("Cloud provider returned an unsupported image format");
  }

  async function cloudFetch(provider: string, url: string, init: RequestInit): Promise<any> {
    // Single attempt only: retrying a paid generation POST after a 5xx /
    // network error can double-charge when the provider actually ran it,
    // bypassing the daily cost cap.
    let res: Response;
    try {
      res = await fetchFn(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(config.cloudTimeoutMs ?? 120_000),
      });
    } catch (err: any) {
      throw new Error(`${provider} request failed: ${err?.message ?? "network error"}`);
    }
    const declared = Number(res.headers?.get?.("content-length") ?? "0");
    if (declared > 24 * 1024 * 1024) throw new Error(`${provider} response too large`);
    if (res.ok) return await res.json();
    let detail = "";
    try {
      const body: any = await res.json();
      detail = String(body?.error?.message ?? body?.error ?? body?.detail ?? "").slice(0, 200);
    } catch { /* non-JSON error body */ }
    const policy = /policy|safety|moderation|content/i.test(detail);
    throw new NftAiError(
      policy ? 422 : res.status === 429 ? 429 : 502,
      policy ? "CONTENT_POLICY" : "CLOUD_PROVIDER_ERROR",
      policy
        ? `${provider} rejected this prompt under its content policy. Please reword and try again.`
        : `${provider} image generation failed (HTTP ${res.status}). Please try again.`,
    );
  }

  const MAX_B64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4;
  function bufferFromBase64(b64: string): Buffer {
    // Cap before decoding: an unbounded provider string is a memory DoS.
    if (b64.length > MAX_B64_CHARS) throw new Error("Cloud provider returned an oversized image");
    return Buffer.from(b64, "base64");
  }

  async function generateCloudImage(job: InternalJob, prompt: string): Promise<string> {
    const headers = { "Content-Type": "application/json" };
    if (job.provider === "flux") {
      const imageSize = job.size === "1024x1024" ? "square_hd" : job.size === "1024x1536" ? "portrait_4_3" : "landscape_4_3";
      const body = await cloudFetch("FLUX", `https://fal.run/${config.fluxModel ?? "fal-ai/flux/dev"}`, {
        method: "POST",
        headers: { ...headers, Authorization: `Key ${config.falApiKey}` },
        body: JSON.stringify({
          prompt, image_size: imageSize, num_images: 1, output_format: "png",
          enable_safety_checker: true, sync_mode: true, seed: job.seed,
          num_inference_steps: job.quality === "low" ? 20 : job.quality === "medium" ? 28 : 40,
        }),
      });
      if (Array.isArray(body?.has_nsfw_concepts) && body.has_nsfw_concepts[0])
        throw new NftAiError(422, "CONTENT_POLICY", "FLUX safety checker flagged this prompt. Please reword and try again.");
      const url = body?.images?.[0]?.url;
      if (typeof url !== "string" || !url.startsWith("data:image/")) throw new Error("FLUX returned no image");
      return imageDataUriFromBuffer(bufferFromBase64(url.split(",")[1] ?? ""));
    }
    if (job.provider === "openai") {
      const body = await cloudFetch("OpenAI", "https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: { ...headers, Authorization: `Bearer ${config.openaiApiKey}` },
        body: JSON.stringify({
          model: config.openaiImageModel ?? "gpt-image-2.6-sunburst",
          prompt, n: 1, size: job.size, quality: job.quality, output_format: "png",
        }),
      });
      const b64 = body?.data?.[0]?.b64_json;
      if (typeof b64 !== "string" || !b64) throw new Error("OpenAI returned no image");
      return imageDataUriFromBuffer(bufferFromBase64(b64));
    }
    // Ideogram returns a short-lived image URL; fetch it server-side with
    // SSRF guards (https only, no private/loopback literal hosts).
    const body = await cloudFetch("Ideogram", `https://api.ideogram.ai/v2/image/generate/${config.ideogramModel ?? "ideogram-4-5"}`, {
      method: "POST",
      headers: { ...headers, "Api-Key": config.ideogramApiKey ?? "" },
      body: JSON.stringify({ prompt, size: job.size, quality: job.quality, seed: job.seed, num_images: 1 }),
    });
    const item = body?.data?.[0];
    if (item?.is_image_safe === false)
      throw new NftAiError(422, "CONTENT_POLICY", "Ideogram safety review flagged this prompt. Please reword and try again.");
    const url = item?.url;
    if (typeof url !== "string") throw new Error("Ideogram returned no image");
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "https:" || parsed.username || parsed.password ||
      host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":") || !host.includes(".")
    )
      throw new Error("Ideogram returned an unsafe image URL");
    const imgRes = await fetchFn(url, {
      redirect: "error",
      signal: AbortSignal.timeout(config.cloudTimeoutMs ?? 120_000),
    });
    if (!imgRes.ok) throw new Error("Could not download Ideogram image");
    const declaredImg = Number(imgRes.headers?.get?.("content-length") ?? "0");
    if (declaredImg > MAX_IMAGE_BYTES) throw new Error("Ideogram image too large");
    let buf: Buffer;
    const reader = (imgRes as any).body?.getReader?.();
    if (reader) {
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error("Ideogram image too large");
        }
        chunks.push(Buffer.from(value));
      }
      buf = Buffer.concat(chunks);
    } else {
      buf = Buffer.from(await imgRes.arrayBuffer());
    }
    return imageDataUriFromBuffer(buf);
  }

  function utcDay(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }
  function toPersisted(job: InternalJob): PersistedAiJob {
    return {
      id: job.id, owner: job.owner, prompt: job.prompt, style: job.style,
      provider: job.provider, quality: job.quality, size: job.size, seed: job.seed,
      status: job.status, pollTokenHash: job.pollTokenHash,
      estimatedCostUsd: job.estimatedCostUsd, reservedCostUsd: job.reservedCostUsd,
      reservedDay: job.reservedDay,
      ...(job.metadataSource ? { metadataSource: job.metadataSource } : {}),
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
      createdAtMs: job.createdAtMs, expiresAtMs: job.expiresAtMs,
    };
  }
  function fromPersisted(job: PersistedAiJob): InternalJob {
    return { ...job };
  }
  const TERMINAL: readonly NftAiJobStatus[] = ["done", "error"];
  const NON_TERMINAL: readonly NftAiJobStatus[] = ["queued", "enhancing", "generating"];
  // Jobs whose terminal state is not yet durably stored; retried in
  // the background and on recovery until the store accepts them.
  const pendingTerminalPersist = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleTerminalPersistRetry(job: InternalJob): void {
    if (pendingTerminalPersist.has(job.id)) return;
    const timer = setTimeout(() => {
      pendingTerminalPersist.delete(job.id);
      void persistJob(job);
    }, 5_000);
    // Never keep the process alive just to retry persistence.
    (timer as any)?.unref?.();
    pendingTerminalPersist.set(job.id, timer);
  }

  /**
   * Conditional status/result persistence (AI04). Returns true when
   * the stored row now reflects this state (or a terminal writer
   * already won — the stale write is discarded by the store).
   * Terminal states are retried with backoff and then in the
   * background; until one succeeds the job stays in memory
   * (terminalPersisted=false) so polls on this instance still serve
   * the result and pruneExpired cannot evict the only copy.
   * Residual risk, documented: if this process dies while the DB is
   * unreachable after a paid provider call succeeded, that result
   * cannot be recovered — providers here offer no result retrieval
   * by job id, and re-running could double-charge.
   */
  async function persistJob(job: InternalJob): Promise<boolean> {
    if (!deps.jobStore) {
      if (TERMINAL.includes(job.status)) job.terminalPersisted = true;
      return true;
    }
    const terminal = TERMINAL.includes(job.status);
    // A writer may only move a job forward: non-terminal writes apply
    // over non-terminal rows; terminal writes apply over non-terminal
    // rows or the same terminal state (expiry extension).
    const expected: readonly NftAiJobStatus[] = terminal
      ? [...NON_TERMINAL, job.status]
      : NON_TERMINAL;
    const attempts = terminal ? 4 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const applied = await deps.jobStore.update(toPersisted(job), expected);
        if (applied === false) {
          log("nft-ai: job persistence superseded by newer state", { jobId: job.id, status: job.status });
        }
        if (terminal) {
          job.terminalPersisted = true;
          const timer = pendingTerminalPersist.get(job.id);
          if (timer) { clearTimeout(timer); pendingTerminalPersist.delete(job.id); }
        }
        return true;
      } catch (err: any) {
        log("nft-ai: job persistence update failed", { jobId: job.id, attempt, err: err?.message });
        if (attempt + 1 < attempts) {
          await new Promise((r) => setTimeout(r, 100 * 3 ** attempt));
        }
      }
    }
    if (terminal) {
      job.terminalPersisted = false;
      scheduleTerminalPersistRetry(job);
    }
    return false;
  }

  async function runJob(job: InternalJob): Promise<void> {
    if (job.provider !== "termux") {
      const metadata = fallbackNftAiMetadata(job.prompt, job.style);
      metadata.traits = [
        { trait_type: "Style", value: job.style },
        { trait_type: "Source", value: `OrahDEX AI (${job.provider})` },
      ];
      job.metadataSource = "fallback";
      job.status = "generating";
      try {
        // Execution-time revalidation (AI02/AI03/AI05): a queued or
        // recovered job must not call a paid provider if the model is
        // no longer priced, the budget was disabled, or its reservation
        // was charged to a previous UTC day. In the last case reserve
        // the execution day as well (the submit day stays counted —
        // conservative, never under-counts) immediately before the
        // paid request, so actual spend on the execution day cannot
        // exceed that day's cap.
        const state = providerState(job.provider);
        if (!state.available) {
          throw new NftAiError(503, state.reasonCode ?? "CLOUD_PROVIDER_UNCONFIGURED",
            state.reason ?? "Cloud generation is unavailable right now.");
        }
        const executionDay = utcDay(now());
        if (job.reservedDay !== executionDay) {
          if (!deps.cloudSpendStore || !(job.reservedCostUsd > 0)) {
            throw new NftAiError(503, "CLOUD_SPEND_CAP_UNAVAILABLE",
              "Cloud generation is unavailable right now. Use the free local engine or try again later.");
          }
          let reserved: boolean;
          try {
            reserved = await deps.cloudSpendStore.reserve({
              day: executionDay,
              costUsd: job.reservedCostUsd,
              capUsd: config.cloudGlobalDailyCapUsd ?? 0,
            });
          } catch (err: any) {
            log("nft-ai: execution-day spend cap check failed, refusing cloud job", { jobId: job.id, err: err?.message });
            throw new NftAiError(503, "CLOUD_SPEND_CAP_UNAVAILABLE",
              "Cloud generation is unavailable right now. Use the free local engine or try again later.");
          }
          if (!reserved) {
            throw new NftAiError(429, "CLOUD_GLOBAL_DAILY_CAP",
              "Daily cloud generation budget reached. Use the free local engine or try tomorrow.");
          }
          job.reservedDay = executionDay;
        }
        // AI04: the pre-provider state (generating + reservation day)
        // must be durable before any paid call. If the store is
        // unreachable, abort now — paying first and persisting later
        // is exactly how a result becomes irrecoverable.
        if (deps.jobStore && !(await persistJob(job))) {
          throw new NftAiError(503, "JOB_PERSISTENCE_UNAVAILABLE",
            "AI generation is unavailable right now. Please try again later.");
        }
        const imageDataUri = await generateCloudImage(job, metadata.enhancedPrompt);
        job.result = { imageDataUri, metadata };
        job.status = "done";
      } catch (err: any) {
        job.status = "error";
        job.error = err instanceof NftAiError ? err.message : "Cloud image generation failed. Please try again.";
        log("nft-ai: cloud provider failed", { jobId: job.id, provider: job.provider, err: err?.message });
      }
      await persistJob(job);
      return;
    }
    job.status = "enhancing";
    await persistJob(job);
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
    await persistJob(job);
    const outPath = path.join(tmpDir, `nft-ai-${job.id}.png`);
    try {
      // Argument array + shell:false — prompt text is data, never shell syntax.
      await execFileFn(config.imageCmd, [metadata.enhancedPrompt, outPath, String(job.seed)], {
        timeout: config.imageTimeoutMs,
        shell: false,
      });
      try {
        if (statSync(outPath).size > MAX_IMAGE_BYTES) {
          throw new Error("Image engine output too large");
        }
      } catch (err: any) {
        if (err?.message === "Image engine output too large") throw err;
        /* stat unavailable (e.g. injected reader) — read path still caps */
      }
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
    await persistJob(job);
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
    let claimed = true;
    (async () => {
      if (deps.jobStore) {
        // AI04: exactly one instance may execute a persisted job.
        // Claim failure (another instance owns it, or the store is
        // unreachable) means this instance must not run it — a paid
        // job is never executed twice, and an unclaimable job is
        // left queued in shared storage for recovery.
        try {
          claimed = await deps.jobStore.claim(job.id);
        } catch (err: any) {
          claimed = false;
          log("nft-ai: job claim failed, leaving job queued", { jobId: job.id, err: err?.message });
        }
        if (!claimed) {
          jobs.delete(job.id);
          return;
        }
      }
      await runJob(job);
    })()
      .catch((err) => {
        job.status = "error";
        job.error = "Image generation failed. Please try again.";
        log("nft-ai: unexpected job failure", { jobId: job.id, err: err?.message });
      })
      .finally(async () => {
        if (claimed && jobs.has(job.id)) {
          // TTL runs from completion, not creation: a queued+slow job
          // must not expire before its result can be polled.
          job.expiresAtMs = now() + config.jobTtlMs;
          await persistJob(job);
        }
        running = false;
        pruneExpired();
        pump();
      });
  }

  /** AI04 restart recovery: re-queue persisted queued jobs this
   *  instance does not know about. The atomic claim in pump() stops
   *  two instances executing the same (possibly paid) job. */
  async function recoverPersistedJobs(): Promise<number> {
    if (!deps.jobStore) return 0;
    // Flush any terminal states this instance could not persist
    // earlier (DB outage) before recovering queued work.
    for (const job of jobs.values()) {
      if (job.terminalPersisted === false) await persistJob(job);
    }
    await deps.jobStore.pruneExpired(now()).catch(() => 0);
    // Jobs stale beyond a full TTL past expiry belong to a crashed
    // instance; terminal-error them instead of polling forever.
    await deps.jobStore.failStale(now() - config.jobTtlMs).catch(() => 0);
    const queued = await deps.jobStore.listQueued(config.maxQueue);
    let added = 0;
    for (const persisted of queued) {
      if (jobs.has(persisted.id) || queue.includes(persisted.id)) continue;
      if (queue.length >= config.maxQueue) break;
      jobs.set(persisted.id, fromPersisted(persisted));
      queue.push(persisted.id);
      added++;
    }
    if (added > 0) pump();
    return added;
  }

  function view(job: InternalJob): NftAiJobView {
    const queueIndex = queue.indexOf(job.id);
    return {
      jobId: job.id,
      status: job.status,
      queuePosition: job.status === "queued" ? queueIndex + 1 : 0,
      prompt: job.prompt,
      style: job.style,
      provider: job.provider,
      quality: job.quality,
      size: job.size,
      estimatedCostUsd: job.estimatedCostUsd,
      reservedCostUsd: job.reservedCostUsd,
      seed: job.seed,
      createdAt: new Date(job.createdAtMs).toISOString(),
      expiresAt: new Date(job.expiresAtMs).toISOString(),
      ...(job.metadataSource ? { metadataSource: job.metadataSource } : {}),
      ...(job.status === "done" && job.result ? { result: job.result } : {}),
      ...(job.status === "error" && job.error ? { error: job.error } : {}),
    };
  }

  type SubmitParams = {
    address: string; ip: string; prompt: string; style: NftAiStyle;
    provider?: NftImageProvider; quality?: NftImageQuality; size?: NftImageSize;
  };
  interface PreparedSubmit {
    provider: NftImageProvider; quality: NftImageQuality; size: NftImageSize;
    day: string; capKey: string; ipCapKey: string; estimatedCostUsd: number;
    reservedCostUsd: number;
  }

  // Availability + queue + every in-memory limit, checked before any hit
  // is recorded or any global spend is reserved, so a refused submit
  // burns neither the per-address cap nor the global cap.
  function prepareSubmit(params: SubmitParams): PreparedSubmit {
    const provider = params.provider ?? availability().defaultProvider;
    const quality = params.quality ?? "high";
    const size = params.size ?? "1024x1024";
    const avail = availability(provider);
    if (!avail.available) {
      throw new NftAiError(
        503,
        avail.reasonCode ?? (provider === "termux" ? "AI_GENERATOR_UNAVAILABLE" : "CLOUD_PROVIDER_UNCONFIGURED"),
        avail.reason ?? "AI generation unavailable.",
      );
    }
    pruneExpired();
    if (queue.length >= config.maxQueue) {
      throw new NftAiError(
        503,
        "AI_QUEUE_FULL",
        "AI generation queue is full — please try again in a few minutes.",
      );
    }
    const day = new Date(now()).toISOString().slice(0, 10);
    const capKey = `cloud-day:${day}:${params.address.toLowerCase()}`;
    const ipCapKey = `cloud-day-ip:${day}:${params.ip}`;
    if (provider !== "termux") {
      // Cloud jobs cost real money: stricter window limit + daily caps
      // per address AND per IP (addresses are free to mint — Sybil).
      // These are retained alongside the persisted global cap (C2).
      const cap = config.cloudDailyCapPerAddress ?? 5;
      if ((rateHits.get(capKey) ?? []).length >= cap) {
        throw new NftAiError(429, "CLOUD_DAILY_CAP", `Daily cloud generation limit reached (${cap}/day). Use the free local engine or try tomorrow.`);
      }
      const ipCap = config.cloudDailyCapPerIp ?? 10;
      if ((rateHits.get(ipCapKey) ?? []).length >= ipCap) {
        throw new NftAiError(429, "CLOUD_DAILY_CAP", "Daily cloud generation limit reached for this network. Use the free local engine or try tomorrow.");
      }
      if (rateLimitExceeded(`cloud-addr:${params.address.toLowerCase()}`, config.cloudRateLimitPerAddress ?? 2)) {
        throw new NftAiError(429, "RATE_LIMITED", "Too many AI generation requests — please wait a few minutes and try again.");
      }
    }
    if (rateLimitExceeded(`addr:${params.address.toLowerCase()}`, config.rateLimitPerAddress) ||
        rateLimitExceeded(`ip:${params.ip}`, config.rateLimitPerIp)) {
      throw new NftAiError(429, "RATE_LIMITED", "Too many AI generation requests — please wait a few minutes and try again.");
    }
    return {
      provider, quality, size, day, capKey, ipCapKey,
      estimatedCostUsd: estimateNftImageCostUsd(provider, quality, size),
      // AI02: reserve the conservative maximum, not the estimate.
      reservedCostUsd: conservativeReserveUsd(provider, quality, size),
    };
  }

  function buildJob(
    params: SubmitParams, prep: PreparedSubmit, reservedDay: string | null,
  ): { job: InternalJob; pollToken: string } {
    const t = now();
    const pollToken = crypto.randomBytes(24).toString("hex");
    const job: InternalJob = {
      pollTokenHash: crypto.createHash("sha256").update(pollToken).digest("hex"),
      id: randomUUID(),
      owner: params.address.toLowerCase(),
      prompt: params.prompt,
      style: params.style,
      provider: prep.provider,
      quality: prep.quality,
      size: prep.size,
      estimatedCostUsd: prep.estimatedCostUsd,
      reservedCostUsd: prep.reservedCostUsd,
      reservedDay,
      seed: randomSeed(),
      status: "queued",
      createdAtMs: t,
      expiresAtMs: t + config.jobTtlMs,
    };
    return { job, pollToken };
  }

  function activateJob(params: SubmitParams, prep: PreparedSubmit, job: InternalJob, pollToken: string): NftAiJobView {
    if (prep.provider !== "termux") {
      recordRateHit(`cloud-addr:${params.address.toLowerCase()}`);
      rateHits.set(prep.capKey, [...(rateHits.get(prep.capKey) ?? []), now()]);
      rateHits.set(prep.ipCapKey, [...(rateHits.get(prep.ipCapKey) ?? []), now()]);
    }
    recordRateHit(`addr:${params.address.toLowerCase()}`);
    recordRateHit(`ip:${params.ip}`);
    jobs.set(job.id, job);
    queue.push(job.id);
    const result = { ...view(job), pollToken };
    pump();
    return result;
  }

  function enqueueSubmit(params: SubmitParams, prep: PreparedSubmit): NftAiJobView {
    const { job, pollToken } = buildJob(params, prep, null);
    return activateJob(params, prep, job, pollToken);
  }

  function submit(params: SubmitParams): NftAiJobView {
    const prep = prepareSubmit(params);
    if (deps.jobStore) {
      // AI04: the sync path cannot persist the job before queueing, so
      // it must not create an instance-local job when shared storage
      // is wired. Production routes use submitAsync().
      throw new NftAiError(
        503,
        "JOB_PERSISTENCE_UNAVAILABLE",
        "AI generation is unavailable right now. Please try again later.",
      );
    }
    if (prep.provider !== "termux") {
      // Cloud spend must be reserved against the persisted global cap
      // first (C2); the sync path cannot do that, so it fails closed
      // instead of bypassing the cap.
      throw new NftAiError(
        503,
        "CLOUD_SPEND_CAP_UNAVAILABLE",
        "Cloud generation is unavailable right now. Use the free local engine or try again later.",
      );
    }
    return enqueueSubmit(params, prep);
  }

  // Serialise async submits within this instance so check -> reserve ->
  // persist -> record cannot interleave; across instances the DB
  // reservation is the atomic guard for the global cap.
  let submitChain: Promise<unknown> = Promise.resolve();
  function submitAsync(params: SubmitParams): Promise<NftAiJobView> {
    const run = async (): Promise<NftAiJobView> => {
      const prep = prepareSubmit(params);
      // AI04: when the store can do it, reserve spend and insert the
      // job in ONE transaction — no orphaned reservation if the
      // insert fails, no unreserved job if the cap refuses.
      if (prep.provider !== "termux" && deps.jobStore?.createWithReservation) {
        const { job, pollToken } = buildJob(params, prep, prep.day);
        let created: boolean;
        try {
          created = await deps.jobStore.createWithReservation(toPersisted(job), {
            day: prep.day,
            costUsd: prep.reservedCostUsd,
            capUsd: config.cloudGlobalDailyCapUsd ?? 0,
          });
        } catch (err: any) {
          log("nft-ai: transactional reserve+create failed, refusing cloud job", { err: err?.message });
          throw new NftAiError(
            503,
            "JOB_PERSISTENCE_UNAVAILABLE",
            "AI generation is unavailable right now. Please try again later.",
          );
        }
        if (!created) {
          throw new NftAiError(
            429,
            "CLOUD_GLOBAL_DAILY_CAP",
            "Daily cloud generation budget reached. Use the free local engine or try tomorrow.",
          );
        }
        return activateJob(params, prep, job, pollToken);
      }
      let reservedDay: string | null = null;
      if (prep.provider !== "termux") {
        // availability() in prepareSubmit already refused unpriced
        // models (AI02), a disabled budget (AI05) and a missing spend
        // store; reserve the conservative maximum (AI02) against the
        // submit day. Execution on a later UTC day re-reserves that
        // day in runJob (AI03).
        const capUsd = config.cloudGlobalDailyCapUsd ?? 0;
        let reserved: boolean;
        try {
          reserved = await deps.cloudSpendStore!.reserve({
            day: prep.day,
            costUsd: prep.reservedCostUsd,
            capUsd,
          });
        } catch (err: any) {
          // Fail closed: cap state unknown => no paid generation.
          // Counts only in the log — no address/prompt/key material.
          log("nft-ai: global spend cap check failed, refusing cloud job", { err: err?.message });
          throw new NftAiError(
            503,
            "CLOUD_SPEND_CAP_UNAVAILABLE",
            "Cloud generation is unavailable right now. Use the free local engine or try again later.",
          );
        }
        if (!reserved) {
          throw new NftAiError(
            429,
            "CLOUD_GLOBAL_DAILY_CAP",
            "Daily cloud generation budget reached. Use the free local engine or try tomorrow.",
          );
        }
        reservedDay = prep.day;
        // A concurrent local submit may have filled the queue / limits
        // while the reservation was in flight. Re-checking here can
        // only refuse (the reservation stays counted — conservative,
        // never under-counts spend).
        prepareSubmit(params);
      }
      const { job, pollToken } = buildJob(params, prep, reservedDay);
      if (deps.jobStore) {
        // AI04: persist (owner, status, hashed poll token, expiry,
        // reservation) before queueing, so a restart or a poll routed
        // to another instance can still find the job and its result.
        // Failure fails closed: no instance-local paid job.
        try {
          const inserted = await deps.jobStore.create(toPersisted(job));
          if (inserted === false) throw new Error("job id already exists");
        } catch (err: any) {
          log("nft-ai: job persistence failed, refusing job", { err: err?.message });
          throw new NftAiError(
            503,
            "JOB_PERSISTENCE_UNAVAILABLE",
            "AI generation is unavailable right now. Please try again later.",
          );
        }
      }
      return activateJob(params, prep, job, pollToken);
    };
    const result = submitChain.then(run, run);
    submitChain = result.then(() => undefined, () => undefined);
    return result;
  }

  function tokenMatches(storedHash: string, token: string): boolean {
    if (!token) return false;
    const presented = crypto.createHash("sha256").update(token).digest();
    const stored = Buffer.from(storedHash, "hex");
    return presented.length === stored.length && crypto.timingSafeEqual(presented, stored);
  }

  /** AI04: load a job this instance does not hold from shared storage. */
  async function loadPersisted(jobId: string): Promise<InternalJob | null> {
    if (!deps.jobStore) return null;
    let persisted: PersistedAiJob | null;
    try {
      persisted = await deps.jobStore.get(jobId);
    } catch (err: any) {
      log("nft-ai: persisted job lookup failed", { jobId, err: err?.message });
      return null;
    }
    if (!persisted) return null;
    if (persisted.expiresAtMs <= now() &&
        (persisted.status === "done" || persisted.status === "error")) {
      return null;
    }
    return fromPersisted(persisted);
  }

  return {
    availability,
    submit,
    submitAsync,
    recoverPersistedJobs,

    /** Owner-scoped lookup. Job ids are unguessable UUIDs (capability
     *  token) and the caller must also present the owning address. */
    getJob(jobId: string, address: string): NftAiJobView | null {
      pruneExpired();
      const job = jobs.get(jobId);
      if (!job || job.owner !== address.toLowerCase()) return null;
      return view(job);
    },

    /** AI04: owner-scoped lookup across instances/restarts. */
    async getJobAsync(jobId: string, address: string): Promise<NftAiJobView | null> {
      pruneExpired();
      const local = jobs.get(jobId);
      const job = local ?? (await loadPersisted(jobId));
      if (!job || job.owner !== address.toLowerCase()) return null;
      return view(job);
    },

    /** Poll authorisation: job UUID + owner address + submit-time token. */
    verifyPollToken(jobId: string, address: string, token: string): boolean {
      const job = jobs.get(jobId);
      if (!job || job.owner !== address.toLowerCase()) return false;
      return tokenMatches(job.pollTokenHash, token);
    },

    /** AI04: poll authorisation against the persisted token hash. */
    async verifyPollTokenAsync(jobId: string, address: string, token: string): Promise<boolean> {
      const local = jobs.get(jobId);
      const job = local ?? (await loadPersisted(jobId));
      if (!job || job.owner !== address.toLowerCase()) return false;
      return tokenMatches(job.pollTokenHash, token);
    },

    /** Test/ops introspection. */
    _internals: { jobs, queue, isRunning: () => running },
  };
}

export type NftAiGenerator = ReturnType<typeof createNftAiGenerator>;
