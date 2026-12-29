import type { BridgeQuoteParams, BridgeQuote, BridgeQuoteWithScore } from "../bridges/IBridgeProvider.js";
import type { IBridgeProvider } from "../bridges/IBridgeProvider.js";
import { SocketBridgeProvider } from "../bridges/SocketBridgeProvider.js";
import { scoreQuotes, DEFAULT_SCORING_CONFIG, type ScoringConfig } from "./routeScoring.js";
import { logger } from "../lib/logger.js";
import { BoundedMap } from "../lib/boundedMap.js";

const PROVIDERS: IBridgeProvider[] = [
  new SocketBridgeProvider(),
];

interface CacheEntry { quotes: BridgeQuoteWithScore[]; ts: number }
const CACHE     = new BoundedMap<string, CacheEntry>(500);
const CACHE_TTL = 30_000;

function cacheKey(p: BridgeQuoteParams): string {
  return `${p.fromChainId}:${p.toChainId}:${p.fromTokenAddress.toLowerCase()}:${p.toTokenAddress.toLowerCase()}:${p.amountIn}:${p.userAddress?.toLowerCase() ?? "no-wallet"}`;
}

export async function getQuotesAcrossProviders(
  params: BridgeQuoteParams,
  config: ScoringConfig = DEFAULT_SCORING_CONFIG,
): Promise<{ quotes: BridgeQuoteWithScore[]; bestQuote: BridgeQuoteWithScore | null; providerError: string | null }> {
  const key = cacheKey(params);
  const cached = CACHE.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    logger.info({ key }, "bridge-agg: cache hit");
    return { quotes: cached.quotes, bestQuote: cached.quotes[0] ?? null, providerError: null };
  }
  if (cached) CACHE.delete(key);

  const results = await Promise.allSettled(
    PROVIDERS.map(p => p.getQuotes(params)),
  );

  const valid: BridgeQuote[] = [];
  let providerError: string | null = null;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === "fulfilled") {
      valid.push(...r.value);
    } else {
      logger.warn({ provider: PROVIDERS[i].id, err: r.reason }, "bridge-agg: provider failed");
      // Surface a truthful provider-unavailable state instead of a
      // silent empty list. Never echo upstream bodies/keys.
      providerError = r.reason instanceof Error && r.reason.message.includes("SOCKET_API_KEY")
        ? "Bridge quotes unavailable: SOCKET_API_KEY is not configured on the server."
        : "Bridge quote provider unavailable right now. Try again shortly.";
    }
  }

  const scored = scoreQuotes(valid, config);
  if (scored.length > 0) CACHE.set(key, { quotes: scored, ts: Date.now() });

  return { quotes: scored, bestQuote: scored[0] ?? null, providerError: scored.length ? null : providerError };
}

export function getProvider(id: string): IBridgeProvider | undefined {
  const exact = PROVIDERS.find(p => p.id === id);
  if (exact) return exact;
  const prefix = id.split(":")[0];
  return PROVIDERS.find(p => p.id === prefix);
}
