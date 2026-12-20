/**
 * aiImageGenerate.ts — shared request shaping for AI image generation.
 *
 * Create Post's AI tab (MediaCapture) and the NFT "Generate with AI" panel
 * both talk to the same signed-challenge job API:
 *   GET  /api/nft/ai/status            provider availability probe
 *   POST /api/social/challenge         action "nft-ai-generate"
 *   POST /api/nft/ai/generate          create job (202)
 *   GET  /api/nft/ai/generate/:jobId   poll until done/error, sending the
 *                                      submit-time pollToken as the
 *                                      x-nft-ai-poll-token header (C1)
 *
 * The challenge context is recomputed server-side from the generate body,
 * so the context and body built here MUST carry identical field values.
 * These helpers are pure (no fetch, no React) so they can be unit-tested
 * directly with `node --test`.
 */

export type AiImageProvider = "termux" | "flux" | "openai" | "ideogram";
export type AiImageSize = "1024x1024" | "1024x1536" | "1536x1024";
export type AiImageQuality = "low" | "medium" | "high";
export type AiAspect = "square" | "portrait" | "landscape";
export type AiProviderAvailability = Partial<Record<AiImageProvider, boolean>>;
export type AiJobPhase =
  | "idle" | "signing" | "queued" | "enhancing" | "generating" | "done" | "error";

export interface AiProviderOption {
  id: AiImageProvider;
  label: string;
  /** Shown when the provider is configured. */
  hint: string;
  /** Shown (and the option disabled) when it is not. */
  unconfiguredHint: string;
  cloud: boolean;
}

export const AI_PROVIDER_OPTIONS: AiProviderOption[] = [
  {
    id: "termux",
    label: "Termux SDXL — free, ~3 min",
    hint: "Free on-device SDXL Turbo. Lower quality, a few minutes per image, square only.",
    unconfiguredHint: "Termux SDXL is unavailable on this server.",
    cloud: false,
  },
  {
    id: "flux",
    label: "FLUX cloud — best value, seconds",
    hint: "Cloud generation in seconds (~$0.025–0.05 per image, charged to the server's provider account).",
    unconfiguredHint: "FLUX is not configured on this server yet.",
    cloud: true,
  },
  {
    id: "openai",
    label: "OpenAI GPT Image — best prompt/text",
    hint: "Cloud generation in seconds (charged to the server's provider account).",
    unconfiguredHint: "OpenAI image generation is not configured on this server yet.",
    cloud: true,
  },
  {
    id: "ideogram",
    label: "Ideogram — best text/logo",
    hint: "Cloud generation in seconds (charged to the server's provider account).",
    unconfiguredHint: "Ideogram is not configured on this server yet.",
    cloud: true,
  },
];

export const AI_ASPECT_OPTIONS: { id: AiAspect; label: string; size: AiImageSize }[] = [
  { id: "square", label: "Square", size: "1024x1024" },
  { id: "portrait", label: "Portrait", size: "1024x1536" },
  { id: "landscape", label: "Landscape", size: "1536x1024" },
];

export function aspectToSize(aspect: AiAspect): AiImageSize {
  return AI_ASPECT_OPTIONS.find(o => o.id === aspect)?.size ?? "1024x1024";
}

/**
 * The local Termux engine always renders square and ignores size, so for
 * that provider the request is pinned to square — the signed context then
 * honestly matches what will be produced. Cloud providers honour aspect.
 */
export function effectiveSize(provider: AiImageProvider, aspect: AiAspect): AiImageSize {
  return provider === "termux" ? "1024x1024" : aspectToSize(aspect);
}

export function isEvmAddress(address: string | null | undefined): address is string {
  return !!address && /^0x[0-9a-fA-F]{40}$/.test(address);
}

/** Server accepts 3–500 chars; collapse whitespace like the NFT panel. */
export function normalizeAiPrompt(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

export function validateAiPrompt(raw: string): string | null {
  const prompt = normalizeAiPrompt(raw);
  if (prompt.length < 3) return "Describe the image in at least 3 characters.";
  if (prompt.length > 500) return "Prompt must be 500 characters or less.";
  return null;
}

export interface AiGenerateParams {
  address: string;
  prompt: string;
  provider: AiImageProvider;
  aspect: AiAspect;
  quality?: AiImageQuality;
  style?: string;
}

/** Context bound into the signed challenge — must mirror the generate body. */
export function buildAiGenerateContext(params: AiGenerateParams) {
  return {
    address: params.address.toLowerCase(),
    prompt: normalizeAiPrompt(params.prompt),
    style: params.style ?? "digital-art",
    provider: params.provider,
    quality: params.quality ?? "high",
    size: effectiveSize(params.provider, params.aspect),
  };
}

export function buildAiGenerateBody(
  params: AiGenerateParams,
  nonce: string,
  signature: string,
) {
  const context = buildAiGenerateContext(params);
  return {
    address: params.address,
    prompt: context.prompt,
    style: context.style,
    provider: context.provider,
    quality: context.quality,
    size: context.size,
    nonce,
    signature,
  };
}

/** Read per-provider availability when the status endpoint includes it. */
export function readAiProviderAvailability(response: unknown): AiProviderAvailability | null {
  if (!response || typeof response !== "object") return null;
  const raw = (response as { providers?: unknown }).providers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const source = raw as Record<string, unknown>;
  const providers: AiProviderAvailability = {};
  for (const { id } of AI_PROVIDER_OPTIONS) {
    if (typeof source[id] === "boolean") providers[id] = source[id] as boolean;
  }
  return Object.keys(providers).length > 0 ? providers : null;
}

/** The job poll token is sent only in this header, never in the poll URL. */
export function buildAiPollHeaders(pollToken: string): Record<string, string> {
  const token = pollToken.trim();
  if (!token) throw new Error("NFT AI poll token is required.");
  return { "x-nft-ai-poll-token": token };
}

/** Pick the server default if configured, else the first configured provider. */
export function pickDefaultProvider(
  providers: AiProviderAvailability | null | undefined,
  defaultProvider?: string | null,
): AiImageProvider {
  const known = AI_PROVIDER_OPTIONS.map(o => o.id);
  if (defaultProvider && known.includes(defaultProvider as AiImageProvider)) {
    const preferred = defaultProvider as AiImageProvider;
    if (!providers || providers[preferred] !== false) return preferred;
  }
  if (providers) {
    const configured = known.find(id => providers[id] === true);
    if (configured) return configured;
  }
  return "termux";
}

export function providerOption(id: AiImageProvider): AiProviderOption {
  return AI_PROVIDER_OPTIONS.find(o => o.id === id) ?? AI_PROVIDER_OPTIONS[0];
}

/** Honest button/status copy per phase, including queue position. */
export function aiPhaseLabel(phase: AiJobPhase, queuePosition = 0): string {
  switch (phase) {
    case "signing": return "Sign in your wallet…";
    case "queued": return queuePosition > 0 ? `Queued (#${queuePosition})…` : "Queued…";
    case "enhancing": return "Enhancing prompt…";
    case "generating": return "Generating image…";
    case "done": return "Done";
    case "error": return "Try again";
    default: return "Generate";
  }
}

/** Honest wait-time copy: local jobs run one at a time and take minutes. */
export function aiWaitHint(provider: AiImageProvider, queuePosition = 0): string {
  const base = provider === "termux"
    ? "Jobs run one at a time on a local device — this can take a few minutes"
    : "Cloud generation usually takes seconds";
  const queue = queuePosition > 0 ? ` (${queuePosition} ahead of you)` : "";
  return `${base}${queue}. Keep this open.`;
}

export interface AiGenerateResult {
  imageDataUri: string;
  metadata: {
    title: string;
    description: string;
    enhancedPrompt: string;
    traits: { trait_type: string; value: string }[];
  };
}

/* ── Status + poll contract (re-audit 15 C1) ───────────────────────────────
 * GET /nft/ai/status returns { available, providers: { termux, flux,
 * openai, ideogram } booleans, defaultProvider, reason? }. Both panels
 * must parse it through parseAiStatus and poll through aiPollHeaders —
 * the dead contract was status without providers (every option disabled)
 * plus polls without the token the backend requires (404 on every poll).
 */

export interface AiStatus {
  available: boolean;
  providers: Record<AiImageProvider, boolean>;
  defaultProvider: AiImageProvider;
  reason: string;
  /** Machine-readable unavailability per provider (AI05), e.g.
   *  CLOUD_BUDGET_DISABLED / CLOUD_MODEL_UNPRICED. */
  providerReasons: Partial<Record<AiImageProvider, string>>;
  reasonCode: string;
}

export function parseAiStatus(raw: unknown): AiStatus {
  const d = (raw ?? {}) as Record<string, unknown>;
  const p = (d.providers ?? {}) as Record<string, unknown>;
  const providers: Record<AiImageProvider, boolean> = {
    termux: p.termux === true,
    flux: p.flux === true,
    openai: p.openai === true,
    ideogram: p.ideogram === true,
  };
  const rawReasons = (d.providerReasons ?? {}) as Record<string, unknown>;
  const providerReasons: Partial<Record<AiImageProvider, string>> = {};
  for (const { id } of AI_PROVIDER_OPTIONS) {
    if (typeof rawReasons[id] === "string") providerReasons[id] = rawReasons[id] as string;
  }
  return {
    // Available only if the server says so AND at least one provider is
    // actually configured — never enable a dead Generate button. A
    // budget-disabled cloud provider arrives as providers[x] === false
    // with providerReasons[x] === "CLOUD_BUDGET_DISABLED" (AI05).
    available: d.available === true && Object.values(providers).some(Boolean),
    providers,
    defaultProvider: pickDefaultProvider(providers, typeof d.defaultProvider === "string" ? d.defaultProvider : null),
    reason: typeof d.reason === "string" ? d.reason : "",
    providerReasons,
    reasonCode: typeof d.reasonCode === "string" ? d.reasonCode : "",
  };
}

/** Poll token returned once by POST /nft/ai/generate; null if absent. */
export function extractPollToken(job: unknown): string | null {
  const token = (job as Record<string, unknown> | null)?.pollToken;
  return typeof token === "string" && token.length > 0 ? token : null;
}

/** Header the poll endpoint requires alongside the owner address. */
export function aiPollHeaders(pollToken: string): Record<string, string> {
  return buildAiPollHeaders(pollToken);
}
