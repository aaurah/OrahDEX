/**
 * Cascading JSON-RPC provider fetch for the read-only RPC proxy.
 *
 * Public browser reads use an isolated provider pool (never the
 * settlement <CHAIN>_RPC_URL), each EVM provider's chain identity is
 * verified upstream before first use, circuits fail fast during
 * cooldown, and total deadline/response size/attempts/concurrency are
 * bounded. Provider URLs are never logged (they may embed API keys).
 */

export const RPC_PROVIDER_TIMEOUT_MS = 3_000;
export const RPC_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const RPC_TOTAL_DEADLINE_MS = 8_000;
export const RPC_MAX_RESPONSE_BYTES = 1_000_000;
export const RPC_MAX_ATTEMPTS = 4;
export const RPC_MAX_CONCURRENT = 20;

const CONFIGURED_RPC_ENV = {
  1: "ETH_RPC_URL",
  56: "BSC_RPC_URL",
  137: "POLYGON_RPC_URL",
  8453: "BASE_RPC_URL",
  42161: "ARB_RPC_URL",
  10: "OP_RPC_URL",
  43114: "AVAX_RPC_URL",
};

/**
 * Operator-configured RPC provider for a chain, or null. Only https URLs
 * are accepted (the value comes from production secrets and may embed a
 * key in the path/query, so it is never logged or returned to callers).
 */
export function configuredRpcProvider(chainId, env = process.env) {
  const envName = CONFIGURED_RPC_ENV[chainId];
  if (!envName) return null;
  const raw = env[envName]?.trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return { name: "configured", url: raw };
}

const PUBLIC_RPC_ENV = {
  1: "PUBLIC_ETH_RPC_URL", 56: "PUBLIC_BSC_RPC_URL", 137: "PUBLIC_POLYGON_RPC_URL",
  8453: "PUBLIC_BASE_RPC_URL", 42161: "PUBLIC_ARB_RPC_URL", 10: "PUBLIC_OP_RPC_URL",
  43114: "PUBLIC_AVAX_RPC_URL",
};
/**
 * Public-proxy provider pool. Settlement/verification endpoints
 * (<CHAIN>_RPC_URL) are deliberately NOT used for browser traffic, so
 * public reads cannot exhaust financial infrastructure quota. Operators
 * may provision a separate PUBLIC_<CHAIN>_RPC_URL for this pool.
 */
export function publicRpcProvider(chainId, env = process.env) {
  const envName = PUBLIC_RPC_ENV[chainId];
  if (!envName) return null;
  const raw = env[envName]?.trim();
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return { name: "public-configured", url: raw };
}
export function withPublicProvider(chainId, providers, env = process.env) {
  const configured = publicRpcProvider(chainId, env);
  const settlement = configuredRpcProvider(chainId, env);
  // Even if a public provider duplicates the settlement URL, drop it:
  // pool isolation is by endpoint identity, not by env var name.
  const pool = providers.filter((p) => !settlement || p.url !== settlement.url);
  if (!configured || (settlement && configured.url === settlement.url)) return pool;
  return [configured, ...pool.filter((p) => p.url !== configured.url)];
}
/** @deprecated Settlement pool must not serve public proxy traffic. */
export function withConfiguredProvider(chainId, providers, env = process.env) {
  return withPublicProvider(chainId, providers, env);
}

/**
 * @deprecated Synthetic chain identity is never attestation. The proxy
 * forwards eth_chainId/net_version upstream and verifies provider chain
 * identity in the cascade; this helper now always returns null.
 */
export function chainIdentityResponse() { return null; }

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RATE_LIMIT_MESSAGE = /rate.?limit|too many requests|compute units|quota|capacity/i;

function isRateLimitBody(data) {
  const err = data && typeof data === "object" && !Array.isArray(data) ? data.error : null;
  if (!err || typeof err !== "object") return false;
  if (err.code === 429 || err.code === -32005) return true;
  return typeof err.message === "string" && RATE_LIMIT_MESSAGE.test(err.message);
}

/**
 * Create a cascading fetcher with its own circuit-breaker state.
 * `onEvent({type, provider, status})` receives log-safe events only —
 * provider names and statuses, never URLs or error objects.
 */
export function createRpcCascade({
  fetchImpl = fetch,
  now = () => Date.now(),
  timeoutMs = RPC_PROVIDER_TIMEOUT_MS,
  cooldownMs = RPC_RATE_LIMIT_COOLDOWN_MS,
  deadlineMs = RPC_TOTAL_DEADLINE_MS,
  maxResponseBytes = RPC_MAX_RESPONSE_BYTES,
  maxAttempts = RPC_MAX_ATTEMPTS,
  maxConcurrent = RPC_MAX_CONCURRENT,
  onEvent = () => {},
} = {}) {
  const cooldownUntil = new Map();
  const verifiedChain = new Set(); // scope:provider with proven chainId
  const quarantined = new Set();   // scope:provider wrong-chain
  let inFlight = 0;

  async function readBody(r) {
    if (typeof r.text === "function") {
      const text = await r.text();
      if (text.length > maxResponseBytes) throw new Error("RPC response too large");
      return JSON.parse(text);
    }
    const data = await r.json();
    if (JSON.stringify(data)?.length > maxResponseBytes) throw new Error("RPC response too large");
    return data;
  }

  async function verifyChain(scope, provider, expectedChainId, deadline) {
    const key = `${scope}:${provider.name}`;
    if (!expectedChainId || verifiedChain.has(key)) return true;
    if (quarantined.has(key)) return false;
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    try {
      const r = await fetchImpl(provider.url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "orahdex-chain-verify", method: "eth_chainId", params: [] }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, remaining)),
      });
      const data = await readBody(r);
      const actual = typeof data?.result === "string" ? Number.parseInt(data.result, 16) : NaN;
      if (actual === expectedChainId) { verifiedChain.add(key); return true; }
      quarantined.add(key);
      onEvent({ type: "wrong_chain_quarantined", provider: provider.name, status: r.status });
      return false;
    } catch {
      return false;
    }
  }

  async function cascadeRpc(scope, providers, body, { expectedChainId = null } = {}) {
    if (inFlight >= maxConcurrent) {
      throw Object.assign(new Error("RPC proxy concurrency limit"), { attempts: [], skipped: [], code: "RPC_CONCURRENCY_LIMIT" });
    }
    inFlight++;
    try {
    const deadline = now() + deadlineMs;
    const attempts = [];
    const skipped = [];
    let lastErr = new Error("No providers configured");

    const open = providers.filter(
      (p) => (cooldownUntil.get(`${scope}:${p.name}`) ?? 0) > now(),
    );
    // Fail fast while every circuit is open; hammering a throttled
    // provider only prolongs degradation. Recovery probe happens after
    // cooldown expiry on a later request.
    const queue = providers.filter((p) => !open.includes(p)).slice(0, maxAttempts);
    for (const p of providers) if (!queue.includes(p)) skipped.push(p.name);
    if (queue.length === 0) {
      throw Object.assign(new Error("All RPC provider circuits open"),
        { attempts, skipped, code: "RPC_CIRCUIT_OPEN" });
    }

    for (const provider of queue) {
      const { name, url } = provider;
      if (now() >= deadline) break;
      if (!(await verifyChain(scope, provider, expectedChainId, deadline))) {
        skipped.push(name);
        lastErr = new Error(`RPC provider chain identity unverified: ${name}`);
        continue;
      }
      attempts.push(name);
      try {
        const r = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - now()))),
        });

        if (r.status === 429) {
          cooldownUntil.set(`${scope}:${name}`, now() + cooldownMs);
          onEvent({ type: "rate_limited", provider: name, status: 429 });
          lastErr = new Error(`HTTP 429 from ${name}`);
          continue;
        }
        if (RETRYABLE_STATUS.has(r.status)) {
          onEvent({ type: "retryable_status", provider: name, status: r.status });
          lastErr = new Error(`HTTP ${r.status} from ${name}`);
          continue;
        }

        const data = await readBody(r);
        if (isRateLimitBody(data)) {
          cooldownUntil.set(`${scope}:${name}`, now() + cooldownMs);
          onEvent({ type: "rate_limited", provider: name, status: r.status });
          lastErr = new Error(`Rate limited by ${name}`);
          continue;
        }
        cooldownUntil.delete(`${scope}:${name}`);
        return { status: r.status, body: data, provider: name, attempts, skipped };
      } catch (err) {
        // Log-safe: error name only. Fetch errors can carry the URL.
        onEvent({
          type: "provider_failed",
          provider: name,
          errorName: err instanceof Error ? err.name : "UnknownError",
        });
        lastErr = err;
      }
    }

    throw Object.assign(
      lastErr instanceof Error ? lastErr : new Error(String(lastErr)),
      { attempts, skipped },
    );
    } finally {
      inFlight--;
    }
  }

  return { cascadeRpc, cooldownUntil, quarantined };
}
