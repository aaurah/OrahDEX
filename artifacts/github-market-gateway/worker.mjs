const PREVIEW_ORIGIN = "https://aaurah.github.io";
const UPSTREAM_ORIGIN = "https://orah-dex.replit.app";
const PUBLIC_PATHS = new Set([
  "/api/health", "/api/healthz", "/api/bsv-status",
  "/api/markets", "/api/markets/count", "/api/markets/search", "/api/markets/catalog",
  "/api/prices", "/api/prices-full", "/api/trading/readiness", "/api/order-engine/status",
  "/api/letsexchange/pairs/count", "/api/letsexchange/pairs",
  "/api/letsexchange/currencies", "/api/letsexchange/usd-prices",
  "/api/simpleswap/pairs", "/api/simpleswap/currencies", "/api/dex/prices",
  "/api/coins/all-sources",
]);
const MARKET_PATH = /^\/api\/markets\/[^/]+(?:\/(?:ticker|history|candles|orderbook|trades))?$/;

export function isPublicRead(path) {
  return PUBLIC_PATHS.has(path) || MARKET_PATH.test(path);
}

function responseHeaders() {
  return {
    "Access-Control-Allow-Origin": PREVIEW_ORIGIN,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "X-Candle-Source",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    Vary: "Origin",
  };
}

function error(message, status) {
  return new Response(JSON.stringify({ error: message }), { status, headers: responseHeaders() });
}

export async function handleRequest(request, fetchUpstream = fetch) {
  const incoming = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin && origin !== PREVIEW_ORIGIN) return error("Origin not allowed", 403);
  if (!isPublicRead(incoming.pathname)) return error("Public market route only", 403);

  if (request.method === "OPTIONS") {
    const requestedMethod = request.headers.get("Access-Control-Request-Method");
    if (requestedMethod !== "GET" && requestedMethod !== "HEAD") return error("Method not allowed", 405);
    return new Response(null, { status: 204, headers: responseHeaders() });
  }
  if (request.method !== "GET" && request.method !== "HEAD") return error("Method not allowed", 405);
  if (["Authorization", "X-API-Key", "X-Admin-Token", "X-Wallet-Auth-Signature"].some(name => request.headers.has(name))) {
    return error("Credentials are not accepted", 403);
  }

  // The deployed Replit API predates the /order-engine/status alias; both
  // routes share the same handler in the current server source.
  const upstreamPath = incoming.pathname === "/api/order-engine/status"
    ? "/api/trading/readiness" : incoming.pathname;
  const target = new URL(upstreamPath + incoming.search, UPSTREAM_ORIGIN);
  try {
    const upstream = await fetchUpstream(target, {
      method: request.method,
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (upstream.status >= 300 && upstream.status < 400) return error("Upstream redirect rejected", 502);
    if (!upstream.headers.get("Content-Type")?.includes("application/json")) return error("Invalid upstream response", 502);
    const headers = responseHeaders();
    const candleSource = upstream.headers.get("X-Candle-Source");
    if (candleSource) headers["X-Candle-Source"] = candleSource;
    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch {
    return error("Market API unavailable", 502);
  }
}

export default { fetch(request) { return handleRequest(request); } };
