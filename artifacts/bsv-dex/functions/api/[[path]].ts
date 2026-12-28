interface PagesContext {
  request: Request;
}

const LIVE_READ_API_ORIGIN = "https://orah-dex.replit.app";
const CLOUDFLARE_ORDER_API_ORIGIN =
  "https://orahdex-cloud-api.orahdex.workers.dev";

export const onRequest = async (
  context: PagesContext
): Promise<Response> => {
  const incoming = new URL(context.request.url);
  const isOrderRoute =
    incoming.pathname === "/api/orders" ||
    incoming.pathname.startsWith("/api/orders/");
  const isPublicMarketRoute =
    incoming.pathname === "/api/markets" ||
    incoming.pathname.startsWith("/api/markets/");
  // Native depth and fills must come from the backend that owns the orders,
  // never from the separate PostgreSQL venue. Other market reads stay live.
  const isCloudflareNativeMarketRead =
    /^\/api\/markets\/A8(?:%2f|\/)ETH\/(?:orderbook|trades)$/i.test(incoming.pathname);
  const isCloudflareHealthRoute =
    incoming.pathname === "/api/cloudflare/health";
  const isAppHealthRoute = incoming.pathname === "/api/health";
  // Status must describe the same venue that owns this preview's orders.
  // Never substitute Replit's enabled matcher for this separate Worker.
  const isOrderEngineStatusRoute = incoming.pathname === "/api/order-engine/status";
  const isOrderbookConfigRoute = incoming.pathname === "/api/orders/evm-settlement/config";
  const isTradingReadinessRoute = incoming.pathname === "/api/trading/readiness";
  // Wallet valuations are public reads, not ledger credits or trading funds.
  // Keep the separate order API and its escrow readiness checks unchanged.
  const isWalletPricesRoute = incoming.pathname === "/api/prices-full";
  const isExchangePairCountRoute =
    incoming.pathname === "/api/letsexchange/pairs/count";
  const isBsvStatusRoute = incoming.pathname === "/api/bsv-status";
  const isSimpleSwapCatalogRoute =
    incoming.pathname === "/api/simpleswap/currencies";
  const isSwapCurrenciesRoute =
    incoming.pathname === "/api/letsexchange/currencies";
  const isSwapEstimateRoute =
    incoming.pathname === "/api/letsexchange/estimate";
  const isSwapRouteCheck =
    incoming.pathname === "/api/swap/route";
  const normalizedPathname = incoming.pathname
    .toLowerCase()
    .replace(/%2f/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  // FE-10: provider-swap execution is blocked in preview exactly like the
  // legacy LetsExchange exchange route. Only the two exact read routes
  // below are proxied; /api/provider-swap/* is never broadly allowed and
  // legacy status/exchange routes stay blocked.
  const isProviderSwapExecutionRoute =
    normalizedPathname === "/api/provider-swap/exchange" ||
    normalizedPathname === "/api/letsexchange/exchange" ||
    normalizedPathname === "/api/swap/execute" ||
    normalizedPathname === "/api/buy/execute" ||
    normalizedPathname === "/api/external-swap/execute";
  const isProviderSwapPairsRoute =
    normalizedPathname === "/api/provider-swap/pairs";
  const isProviderSwapIntentStatusRoute =
    normalizedPathname === "/api/provider-swap/intent-status";
  const isSwapPostRoute =
    isSwapEstimateRoute || isSwapRouteCheck;
  // HandCash wallet bridge. The reads resolve a public profile or the user's own
  // spendable balance; the only write is a BSV payment the user authorises with
  // their HandCash authToken. The proxy forwards these calls, it never signs
  // them, and HANDCASH_APP_ID / HANDCASH_APP_SECRET stay on the API server.
  const isHandCashReadRoute =
    incoming.pathname === "/api/handcash/auth-url" ||
    incoming.pathname === "/api/handcash/profile" ||
    incoming.pathname === "/api/handcash/balance" ||
    incoming.pathname === "/api/handcash/resolve-handle";
  // The wallet sends its HandCash auth token in a POST body so the credential
  // never sits in a URL, query string or server access log.
  const isHandCashTokenPostRoute =
    incoming.pathname === "/api/handcash/profile" ||
    incoming.pathname === "/api/handcash/balance";
  const isHandCashPayRoute = incoming.pathname === "/api/handcash/pay";

  // Serve live, read-only market data from the active app API. Keep the
  // separately staged escrow order API isolated and fail-closed. Provider
  // swap routes are proxied to the Replit API, where provider credentials stay.
  const allowed =
    isCloudflareHealthRoute ||
    isAppHealthRoute ||
    isOrderEngineStatusRoute ||
    isOrderbookConfigRoute ||
    isTradingReadinessRoute ||
    isWalletPricesRoute ||
    isBsvStatusRoute ||
    isPublicMarketRoute ||
    isExchangePairCountRoute ||
    isOrderRoute ||
    isSimpleSwapCatalogRoute ||
    isSwapCurrenciesRoute ||
    isProviderSwapPairsRoute ||
    isProviderSwapIntentStatusRoute ||
    isProviderSwapExecutionRoute ||
    isSwapPostRoute ||
    isHandCashReadRoute ||
    isHandCashPayRoute;

  if (context.request.method.toUpperCase() === "POST" && isProviderSwapExecutionRoute) {
    return new Response(
      JSON.stringify({
        code: "PROVIDER_SWAP_EXECUTION_DISABLED",
        error: "Provider swap execution is disabled until exact-route authorisation, idempotent recovery, settlement and refund paths are verified together.",
        orderCreated: false,
        retrySafe: true,
      }),
      {
        status: 503,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      }
    );
  }

  if (!allowed) {
    return new Response(
      JSON.stringify({ error: "Preview API route disabled" }),
      {
        status: 403,
        headers: { "content-type": "application/json" },
      }
    );
  }

  const method = context.request.method.toUpperCase();
  const orderIdRoute = /^\/api\/orders\/[^/]+$/.test(incoming.pathname);
  const methodAllowed =
    (method === "GET" && !isSwapPostRoute && !isHandCashPayRoute && !isProviderSwapExecutionRoute) ||
    (method === "POST" &&
      (incoming.pathname === "/api/orders" ||
        incoming.pathname === "/api/orders/recover-evm" ||
        isSwapPostRoute ||
        isHandCashTokenPostRoute ||
        isHandCashPayRoute)) ||
    (method === "DELETE" && orderIdRoute);

  if (!methodAllowed) {
    return new Response(
      JSON.stringify({ error: "Method not allowed" }),
      {
        status: 405,
        headers: { "content-type": "application/json" },
      }
    );
  }

  let body: ArrayBuffer | undefined;
  if (method !== "GET") {
    body = await context.request.arrayBuffer();
    if (body.byteLength > 64 * 1024) {
      return new Response(
        JSON.stringify({ error: "Request body is too large" }),
        {
          status: 413,
          headers: { "content-type": "application/json" },
        }
      );
    }
  }

  const usesCloudflareWorker =
    isOrderRoute || isCloudflareHealthRoute || isSimpleSwapCatalogRoute ||
    isCloudflareNativeMarketRead || isOrderEngineStatusRoute || isOrderbookConfigRoute;
  const upstreamPath = isCloudflareHealthRoute
    ? "/api/health"
    : isOrderEngineStatusRoute ? "/api/orders/evm-settlement/config" : incoming.pathname;
  const upstream = new URL(
    upstreamPath + (isOrderEngineStatusRoute ? "" : incoming.search),
    usesCloudflareWorker
      ? CLOUDFLARE_ORDER_API_ORIGIN
      : LIVE_READ_API_ORIGIN
  );

  try {
    const response = await fetch(upstream.toString(), {
      method,
      headers: {
        Accept: "application/json",
        ...(context.request.headers.get("content-type")
          ? { "Content-Type": context.request.headers.get("content-type")! }
          : {}),
        // Owner-bound status proof headers, forwarded only on the exact
        // intent-status read route; never on any other proxied route.
        ...(isProviderSwapIntentStatusRoute &&
            context.request.headers.get("x-wallet-auth-challenge")
          ? { "X-Wallet-Auth-Challenge": context.request.headers.get("x-wallet-auth-challenge")! }
          : {}),
        ...(isProviderSwapIntentStatusRoute &&
            context.request.headers.get("x-wallet-auth-signature")
          ? { "X-Wallet-Auth-Signature": context.request.headers.get("x-wallet-auth-signature")! }
          : {}),
      },
      ...(body ? { body } : {}),
      redirect: "manual",
    });

    const headers = new Headers();
    headers.set(
      "content-type",
      response.headers.get("content-type") ||
        "application/octet-stream"
    );
    headers.set("cache-control", "no-store");
    const candleSource = response.headers.get("X-Candle-Source");
    if (candleSource) headers.set("X-Candle-Source", candleSource);

    if ((isOrderEngineStatusRoute || isOrderbookConfigRoute) && response.ok) {
      const config = await response.json() as {
        chainId?: unknown; available?: unknown; supportedPairs?: unknown;
        address?: unknown; feeBps?: unknown;
        reason?: unknown; blockers?: Array<{ code?: unknown; message?: unknown }>;
      };
      if (typeof config.available !== "boolean" || config.chainId !== 1 ||
          !Array.isArray(config.supportedPairs) || config.supportedPairs.some(pair => typeof pair !== "string")) {
        return Response.json({ error: "Cloudflare orderbook status could not be verified" }, {
          status: 502, headers,
        });
      }
      return Response.json({
        backend: "cloudflare-orderbook",
        chainId: config.chainId,
        available: config.available,
        supportedPairs: config.supportedPairs,
        ...(isOrderbookConfigRoute && typeof config.address === "string"
          ? { address: config.address } : {}),
        ...(isOrderbookConfigRoute && typeof config.feeBps === "number"
          ? { feeBps: config.feeBps } : {}),
        ...(typeof config.reason === "string" ? { reason: config.reason } : {}),
        ...(Array.isArray(config.blockers) ? { blockers: config.blockers
          .filter(item => item && typeof item.code === "string" && typeof item.message === "string")
          .map(item => ({ code: item.code, message: item.message })) } : {}),
      }, { headers });
    }

    return new Response(response.body, {
      status: response.status,
      headers,
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "Backend unavailable" }),
      {
        status: 502,
        headers: { "content-type": "application/json" },
      }
    );
  }
};
