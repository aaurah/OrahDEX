/**
 * Cascading JSON-RPC provider fetch for the read-only RPC proxy.
 *
 * Popup-delay fix (2026-12-28): the proxy used to try a rate-limited
 * Alchemy key first on every browser read (8s timeout per provider),
 * ignoring the operator-configured ETH_RPC_URL that already restored
 * server readiness. This module:
 *   - puts the operator-configured <CHAIN>_RPC_URL first,
 *   - circuit-breaks a provider after HTTP/JSON-RPC 429 for a bounded
 *     cooldown instead of retrying it on every call,
 *   - uses a short per-provider timeout so fallback engages fast,
 *   - never logs provider URLs (they may embed API keys).
 */

export const RPC_PROVIDER_TIMEOUT_MS = 3_000;
export const RPC_RATE_LIMIT_COOLDOWN_MS = 60_000;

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

/** Prepend the configured provider, de-duplicating exact URL repeats. */
export function withConfiguredProvider(chainId, providers, env = process.env) {
  const configured = configuredRpcProvider(chainId, env);
  if (!configured) return providers;
  return [configured, ...providers.filter((p) => p.url !== configured.url)];
}

/**
 * Synthetic answer for eth_chainId / net_version: the proxy endpoint is
 * chain-scoped, so the answer is known without a provider round trip.
 * Returns null for anything else (including batches).
 */
export function chainIdentityResponse(chainId, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (body.method === "eth_chainId") {
    return { jsonrpc: "2.0", id: body.id ?? null, result: `0x${chainId.toString(16)}` };
  }
  if (body.method === "net_version") {
    return { jsonrpc: "2.0", id: body.id ?? null, result: String(chainId) };
  }
  return null;
}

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
  onEvent = () => {},
} = {}) {
  // scope:provider -> cooldown expiry timestamp (names only, no URLs)
  const cooldownUntil = new Map();

  async function cascadeRpc(scope, providers, body) {
    const attempts = [];
    const skipped = [];
    let lastErr = new Error("No providers configured");

    const open = providers.filter(
      (p) => (cooldownUntil.get(`${scope}:${p.name}`) ?? 0) > now(),
    );
    // Skip circuit-open providers, unless every provider is open — then
    // try the one whose cooldown expires first rather than failing fast.
    let queue = providers.filter((p) => !open.includes(p));
    if (queue.length === 0 && open.length > 0) {
      queue = [
        open.reduce((a, b) =>
          (cooldownUntil.get(`${scope}:${a.name}`) ?? 0) <=
          (cooldownUntil.get(`${scope}:${b.name}`) ?? 0)
            ? a
            : b,
        ),
      ];
    }
    for (const p of open) if (!queue.includes(p)) skipped.push(p.name);

    for (const { name, url } of queue) {
      attempts.push(name);
      try {
        const r = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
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

        const data = await r.json();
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
  }

  return { cascadeRpc, cooldownUntil };
}
