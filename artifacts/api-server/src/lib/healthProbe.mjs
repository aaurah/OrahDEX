// Bare service roots that Replit's deployment healthcheck probes on every
// publish (/, /api, /v1, /docs, /rpc). Once the API has loaded, every one of
// these already returns HTTP 200 (SPA index, bare-root JSON, docs and RPC
// landing pages), so answering them during boot with an explicit
// "starting / ready:false" body is liveness only — it never claims the API,
// readiness, or trading is available. Readiness paths (/api/healthz,
// /api/ping, /ready) and every real API route stay 503 until the fully
// loaded app answers, so no trading gate is masked.
export const PROBE_ROOT_PATHS = new Set([
  "/",
  "/api",
  "/api/",
  "/v1",
  "/v1/",
  "/docs",
  "/docs/",
  "/rpc",
  "/rpc/",
]);

export function probePathname(url) {
  return String(url ?? "/").split("?")[0] || "/";
}

export function isProbeRoot(method, url) {
  return (method === "GET" || method === "HEAD") && PROBE_ROOT_PATHS.has(probePathname(url));
}

export function isReadinessPath(url) {
  const pathname = probePathname(url);
  return pathname === "/ready" ||
    pathname === "/api/ping" ||
    pathname === "/api/health" ||
    pathname === "/api/healthz" ||
    pathname === "/v1/health" ||
    pathname === "/v1/healthz" ||
    pathname === "/health" ||
    pathname === "/healthz";
}

export function startingBody() {
  return JSON.stringify({ ok: false, status: "starting", ready: false });
}
