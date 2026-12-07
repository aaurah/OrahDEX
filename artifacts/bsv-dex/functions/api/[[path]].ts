interface PagesContext {
  request: Request;
}

const READ_ONLY_MARKET_API_ORIGIN =
  "https://orahdex-preview-market-data.orahdex.workers.dev";
const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/healthz",
  "/api/ping",
  "/api/markets",
]);
const MARKET_CATALOG_PATH =
  /^\/api\/markets\/(?:count|search|catalog)$/;
const MARKET_PATH =
  /^\/api\/markets\/[^/]+(?:\/(?:ticker|history|candles|trades))?$/;
const BLOCKED_BOOK_PATH = /^\/api\/markets\/[^/]+\/orderbook$/;

export const onRequest = async (
  context: PagesContext
): Promise<Response> => {
  const incoming = new URL(context.request.url);
  const method = context.request.method.toUpperCase();
  const isAllowed = PUBLIC_PATHS.has(incoming.pathname) ||
    MARKET_CATALOG_PATH.test(incoming.pathname) ||
    MARKET_PATH.test(incoming.pathname) || BLOCKED_BOOK_PATH.test(incoming.pathname);
  if (!isAllowed || BLOCKED_BOOK_PATH.test(incoming.pathname)) {
    return Response.json({ error: "Preview exposes public market reads only", readOnly: true }, { status: 403 });
  }
  if (method !== "GET") {
    return Response.json({ error: "Read-only preview does not accept mutations", readOnly: true }, { status: 405 });
  }
  if (["authorization", "cookie", "x-api-key", "x-admin-token", "x-wallet-auth-signature"]
    .some(header => context.request.headers.has(header))) {
    return Response.json({ error: "Credentials are not accepted by the public preview API" }, { status: 403 });
  }
  const upstream = new URL(incoming.pathname + incoming.search, READ_ONLY_MARKET_API_ORIGIN);

  try {
    const response = await fetch(upstream.toString(), {
      method,
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    const headers = new Headers({
      "Content-Type": response.headers.get("Content-Type") ?? "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    for (const name of ["X-Candle-Source", "X-Market-Source", "X-Data-As-Of"]) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(response.body, {
      status: response.status,
      headers,
    });
  } catch {
    return Response.json({ error: "Independent read-only market provider unavailable", readOnly: true }, { status: 502 });
  }
};
