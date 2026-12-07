// Isolated staging: no forwarding to production or settlement endpoints.
export async function onRequest(context: { request: Request }): Promise<Response> {
  const { request } = context;
  const path = new URL(request.url).pathname;
  const read = request.method === "GET" || request.method === "HEAD";
  const health = path === "/api/health" || path === "/api/cloudflare/health";
  const status = !read ? 405 : health ? 200 : 403;
  return new Response(request.method === "HEAD" ? null : JSON.stringify(
    status === 200 ? { status: "ok", service: "orahdex-strict-preview", apiReady: true, databaseReady: false, tradingReady: false, blockchainReady: false } : { error: "Read-only preview: route disabled" }
  ), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
