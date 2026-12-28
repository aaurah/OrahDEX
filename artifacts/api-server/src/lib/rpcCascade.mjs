/**
 * Cascading JSON-RPC provider fetch for the read-only RPC proxy.
 *
 * Public browser reads use an isolated provider pool (never the
 * settlement <CHAIN>_RPC_URL), each provider's chain identity is
 * attested upstream before use, circuits fail fast during cooldown, and
 * total deadline/response size/attempts/concurrency are bounded.
 * Provider URLs are never logged (they may embed API keys).
 *
 * Residual RPC-08: response bodies are streamed and counted byte by
 * byte as they arrive (fetch transparently decompresses, so the count
 * is of decompressed bytes — a gzip bomb cannot hide behind a small
 * Content-Length, and chunked bodies with no length are counted the
 * same way). The stream is cancelled and the fetch aborted as soon as
 * the limit is exceeded; the body is never buffered whole and only
 * then checked.
 *
 * Residual RPC-10: chain attestation is endpoint-specific (keyed by an
 * opaque in-memory ID for the exact endpoint URL, not just provider name), expires
 * after a bounded TTL and is re-probed, parses the identity result
 * strictly (canonical quantity / exact genesis hash, matching JSON-RPC
 * id, no error object, HTTP 200), and distinguishes transient failure
 * (network, timeout, 429/5xx, malformed body — provider skipped, short
 * circuit cooldown, never quarantined) from a proven wrong chain
 * (well-formed identity for a different chain — quarantined for a
 * bounded period, then re-probed in case the endpoint was fixed).
 * Solana providers are attested by mainnet genesis hash the same way.
 */


export const RPC_PROVIDER_TIMEOUT_MS = 3_000;
export const RPC_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const RPC_TOTAL_DEADLINE_MS = 8_000;
export const RPC_MAX_RESPONSE_BYTES = 1_000_000;
export const RPC_MAX_ATTEMPTS = 4;
export const RPC_MAX_CONCURRENT = 20;
export const RPC_ATTESTATION_TTL_MS = 5 * 60_000;
export const RPC_QUARANTINE_TTL_MS = 15 * 60_000;
export const RPC_TRANSIENT_COOLDOWN_MS = 5_000;
/** Solana mainnet-beta genesis hash — the chain identity attestation. */
export const SOLANA_MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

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

/**
 * Normalised endpoint identity for isolation comparisons: scheme, host,
 * port and path/query with trailing slashes folded, so the same
 * endpoint written two ways still counts as the same endpoint. The
 * value itself is only ever compared/hashed, never logged or returned.
 */
export function endpointIdentity(raw) {
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    return String(raw ?? "").replace(/\/+$/, "");
  }
}

export function withPublicProvider(chainId, providers, env = process.env) {
  const configured = publicRpcProvider(chainId, env);
  const settlement = configuredRpcProvider(chainId, env);
  // Even if a public provider duplicates the settlement URL, drop it:
  // pool isolation is by endpoint identity, not by env var name.
  const settlementId = settlement ? endpointIdentity(settlement.url) : null;
  const pool = providers.filter((p) => !settlementId || endpointIdentity(p.url) !== settlementId);
  if (!configured || (settlementId && endpointIdentity(configured.url) === settlementId)) return pool;
  return [configured, ...pool.filter((p) => endpointIdentity(p.url) !== endpointIdentity(configured.url))];
}
/** @deprecated Settlement pool must not serve public proxy traffic. */
export function withConfiguredProvider(chainId, providers, env = process.env) {
  return withPublicProvider(chainId, providers, env);
}

/**
 * Solana public pool isolation (RPC-09 sibling): the settlement Solana
 * endpoint (SOLANA_RPC_URL, and the QuickNode endpoint the settlement
 * wallet prefers) must not serve public proxy traffic by identity.
 * Operators may provision PUBLIC_SOLANA_RPC_URL for this pool.
 */
export function withPublicSolanaProvider(providers, env = process.env) {
  const settlementIds = new Set(
    [env.SOLANA_RPC_URL, env.QN_SOL_ENDPOINT]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => endpointIdentity(v.trim())),
  );
  // The QuickNode provider is the settlement wallet's preferred endpoint
  // only when it is exactly QN_SOL_ENDPOINT; that entry is dropped by
  // identity above. Other providers sharing the settlement identity go too.
  const pool = providers.filter((p) => !settlementIds.has(endpointIdentity(p.url)));
  const raw = env.PUBLIC_SOLANA_RPC_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" && !url.username && !url.password
        && !settlementIds.has(endpointIdentity(raw))) {
        return [{ name: "public-configured", url: raw },
          ...pool.filter((p) => endpointIdentity(p.url) !== endpointIdentity(raw))];
      }
    } catch { /* invalid public endpoint: fall through to the pool */ }
  }
  return pool;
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
 * Stream a response body, counting decompressed bytes as they arrive,
 * and abort/cancel the moment the limit is exceeded (RPC-08). At most
 * `maxBytes` plus one in-flight chunk is ever held. `abort` (optional)
 * tears down the underlying fetch so a hostile/slow body cannot keep
 * the connection — or this process — busy after the limit trips.
 */
export async function readBoundedBody(response, maxBytes, abort = () => {}) {
  const declared = Number(response?.headers?.get?.("content-length"));
  const encoding = response?.headers?.get?.("content-encoding");
  // A declared length over the limit can be refused before reading —
  // but only when it describes the bytes we will actually count. With
  // a content-encoding, fetch decompresses transparently and the wire
  // length understates the decoded size, so streaming count decides.
  if (Number.isSafeInteger(declared) && declared > maxBytes && !encoding) {
    abort();
    try { await response.body?.cancel?.(); } catch { /* already gone */ }
    throw Object.assign(new Error("RPC response too large"), { code: "RPC_RESPONSE_TOO_LARGE" });
  }
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value ?? []);
        total += chunk.byteLength;
        if (total > maxBytes) {
          abort();
          try { await reader.cancel(); } catch { /* already gone */ }
          throw Object.assign(new Error("RPC response too large"), { code: "RPC_RESPONSE_TOO_LARGE" });
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* lock already released */ }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(merged);
  }
  // Non-streaming response objects (test doubles): still byte-counted
  // (UTF-8 bytes, not UTF-16 code units) before parsing.
  if (typeof response?.text === "function") {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      abort();
      throw Object.assign(new Error("RPC response too large"), { code: "RPC_RESPONSE_TOO_LARGE" });
    }
    return text;
  }
  if (typeof response?.json === "function") {
    const data = await response.json();
    const text = JSON.stringify(data) ?? "";
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      abort();
      throw Object.assign(new Error("RPC response too large"), { code: "RPC_RESPONSE_TOO_LARGE" });
    }
    return text;
  }
  throw new Error("RPC response has no readable body");
}

export async function readBoundedJson(response, maxBytes, abort) {
  return JSON.parse(await readBoundedBody(response, maxBytes, abort));
}

/**
 * Strict chain-identity parse (RPC-10). Returns:
 *   { verdict: "match" }       — proven expected chain
 *   { verdict: "wrong" }       — well-formed identity, different chain
 *   { verdict: "transient" }   — anything else: HTTP error, JSON-RPC
 *                                error, malformed/non-canonical result,
 *                                mismatched id. Never quarantines.
 */
export function parseChainAttestation({ status, data, expectedChainId, expectedGenesisHash, requestId }) {
  if (status !== 200) return { verdict: "transient", reason: `http_${status}` };
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { verdict: "transient", reason: "malformed" };
  }
  if (data.jsonrpc !== "2.0" || data.id !== requestId || data.error !== undefined
    || !("result" in data)) {
    return { verdict: "transient", reason: "malformed" };
  }
  if (expectedGenesisHash) {
    if (typeof data.result !== "string"
      || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(data.result)) {
      return { verdict: "transient", reason: "malformed" };
    }
    return data.result === expectedGenesisHash
      ? { verdict: "match" } : { verdict: "wrong", reason: "genesis_mismatch" };
  }
  // Canonical quantity only: "0x1" matches chain 1; "1", "0x01",
  // "0x1junk", 1 and "0x" are malformed, not a different chain.
  if (typeof data.result !== "string" || !/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(data.result)) {
    return { verdict: "transient", reason: "malformed" };
  }
  return BigInt(data.result) === BigInt(expectedChainId)
    ? { verdict: "match" } : { verdict: "wrong", reason: "chain_mismatch" };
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
  attestationTtlMs = RPC_ATTESTATION_TTL_MS,
  quarantineTtlMs = RPC_QUARANTINE_TTL_MS,
  transientCooldownMs = RPC_TRANSIENT_COOLDOWN_MS,
  onEvent = () => {},
} = {}) {
  const cooldownUntil = new Map(); // scope:name -> ts (rate-limit / transient)
  const attestedUntil = new Map(); // endpoint key -> ts (RPC-10 expiry)
  const quarantinedUntil = new Map(); // endpoint key -> ts
  const attestationInFlight = new Map(); // endpoint key -> Promise<verdict>
  // Back-compat views for existing tests/callers.
  const quarantined = new Set();
  let inFlight = 0;

  // Endpoint-specific attestation key: scope + provider name + an opaque
  // sequential ID assigned per exact endpoint identity. The endpoint URL
  // may embed an API key, so it is never hashed (CodeQL
  // js/insufficient-password-hash flags any fast hash/HMAC of it), logged
  // or returned — the identity string lives only as an in-process Map
  // key, alongside the provider config that already holds it. Rotating
  // the URL (or pointing the same provider name at a different endpoint)
  // gets a fresh ID, invalidating prior attestation and quarantine. The
  // ID table is bounded: provider URLs come from operator config and the
  // hardcoded pool, and if it ever grows past the bound all attestation
  // state resets fail-safe (everything re-probes) rather than retaining
  // unbounded endpoint identities.
  const endpointIds = new Map(); // endpoint identity -> opaque id
  let nextEndpointId = 1;
  function endpointKey(scope, provider) {
    const identity = endpointIdentity(provider.url);
    let id = endpointIds.get(identity);
    if (id === undefined) {
      if (endpointIds.size >= 512) {
        endpointIds.clear();
        attestedUntil.clear();
        quarantinedUntil.clear();
        quarantined.clear();
        attestationInFlight.clear();
      }
      id = nextEndpointId++;
      endpointIds.set(identity, id);
    }
    return `${scope}:${provider.name}:${id}`;
  }

  function timedFetch(url, init, budgetMs) {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(1, budgetMs)),
    ]);
    return {
      promise: fetchImpl(url, { ...init, signal }),
      abort: () => controller.abort(),
    };
  }

  async function probeChain(scope, provider, expected, deadline) {
    const key = endpointKey(scope, provider);
    const remaining = deadline - now();
    if (remaining <= 0) return "transient";
    const requestId = "orahdex-chain-verify";
    const method = expected.expectedGenesisHash ? "getGenesisHash" : "eth_chainId";
    try {
      const { promise, abort } = timedFetch(provider.url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params: [] }),
      }, Math.min(timeoutMs, remaining));
      const r = await promise;
      if (r.status === 429) {
        cooldownUntil.set(`${scope}:${provider.name}`, now() + cooldownMs);
        onEvent({ type: "rate_limited", provider: provider.name, status: 429 });
        // Drain/cancel so the connection is not held by an unread body.
        try { await r.body?.cancel?.(); } catch { /* ignore */ }
        return "transient";
      }
      const data = await readBoundedJson(r, maxResponseBytes, abort);
      const { verdict, reason } = parseChainAttestation({
        status: r.status, data, requestId, ...expected,
      });
      if (verdict === "match") {
        attestedUntil.set(key, now() + attestationTtlMs);
        quarantinedUntil.delete(key);
        quarantined.delete(key);
        return "match";
      }
      if (verdict === "wrong") {
        quarantinedUntil.set(key, now() + quarantineTtlMs);
        quarantined.add(key);
        attestedUntil.delete(key);
        onEvent({ type: "wrong_chain_quarantined", provider: provider.name, status: r.status });
        return "wrong";
      }
      // Transient identity failure: short cooldown so a flapping
      // endpoint is not re-probed on every request, but no quarantine —
      // the next probe after cooldown may well succeed.
      cooldownUntil.set(`${scope}:${provider.name}`,
        Math.max(cooldownUntil.get(`${scope}:${provider.name}`) ?? 0, now() + transientCooldownMs));
      onEvent({ type: "chain_attestation_transient", provider: provider.name, status: r.status, reason });
      return "transient";
    } catch (err) {
      cooldownUntil.set(`${scope}:${provider.name}`,
        Math.max(cooldownUntil.get(`${scope}:${provider.name}`) ?? 0, now() + transientCooldownMs));
      onEvent({
        type: "chain_attestation_transient", provider: provider.name,
        errorName: err instanceof Error ? err.name : "UnknownError",
      });
      return "transient";
    }
  }

  async function verifyChain(scope, provider, expected, deadline) {
    if (!expected.expectedChainId && !expected.expectedGenesisHash) return true;
    const key = endpointKey(scope, provider);
    const t = now();
    if ((attestedUntil.get(key) ?? 0) > t) return true;
    if ((quarantinedUntil.get(key) ?? 0) > t) return false;
    // Expired attestation/quarantine entries are dropped and re-probed.
    attestedUntil.delete(key);
    if (quarantinedUntil.delete(key)) quarantined.delete(key);
    // Dedupe concurrent probes of the same endpoint (stampede control).
    let probe = attestationInFlight.get(key);
    if (!probe) {
      probe = probeChain(scope, provider, expected, deadline)
        .finally(() => attestationInFlight.delete(key));
      attestationInFlight.set(key, probe);
    }
    return (await probe) === "match";
  }

  /**
   * Shared cascade core for JSON-RPC bodies and plain HTTP GETs (the
   * QuickNode price add-on, RPC-09): same pool, attestation, circuits,
   * concurrency, deadline, attempts and streamed size bound.
   * `buildRequest(provider)` returns { url, init }.
   */
  async function cascade(scope, providers, buildRequest, expected) {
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
        const { name } = provider;
        if (now() >= deadline) break;
        if (!(await verifyChain(scope, provider, expected, deadline))) {
          skipped.push(name);
          lastErr = new Error(`RPC provider chain identity unverified: ${name}`);
          continue;
        }
        attempts.push(name);
        try {
          const { url, init } = buildRequest(provider);
          const { promise, abort } = timedFetch(url, init,
            Math.min(timeoutMs, deadline - now()));
          const r = await promise;

          if (r.status === 429) {
            cooldownUntil.set(`${scope}:${name}`, now() + cooldownMs);
            onEvent({ type: "rate_limited", provider: name, status: 429 });
            try { await r.body?.cancel?.(); } catch { /* ignore */ }
            lastErr = new Error(`HTTP 429 from ${name}`);
            continue;
          }
          if (RETRYABLE_STATUS.has(r.status)) {
            onEvent({ type: "retryable_status", provider: name, status: r.status });
            try { await r.body?.cancel?.(); } catch { /* ignore */ }
            lastErr = new Error(`HTTP ${r.status} from ${name}`);
            continue;
          }

          const data = await readBoundedJson(r, maxResponseBytes, abort);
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

  async function cascadeRpc(scope, providers, body, { expectedChainId = null, expectedGenesisHash = null } = {}) {
    return cascade(scope, providers, (provider) => ({
      url: provider.url,
      init: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    }), { expectedChainId, expectedGenesisHash });
  }

  /**
   * Cascade a plain HTTP request (e.g. GET price add-on) through the
   * same controls. `pathAndQuery` is appended to the provider endpoint;
   * callers must build it from validated params only.
   */
  async function cascadeHttp(scope, providers, pathAndQuery, { expectedChainId = null, expectedGenesisHash = null } = {}) {
    return cascade(scope, providers, (provider) => ({
      url: `${provider.url.replace(/\/$/, "")}${pathAndQuery}`,
      init: { method: "GET", headers: { Accept: "application/json" } },
    }), { expectedChainId, expectedGenesisHash });
  }

  return { cascadeRpc, cascadeHttp, cooldownUntil, quarantined, attestedUntil, quarantinedUntil };
}
