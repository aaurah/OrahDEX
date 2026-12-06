import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../../bsv-dex/functions/api/[[path]].ts";

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("Pages proxy forwards signed-order POST bodies to the Worker", async () => {
  let capturedMethod = "";
  let capturedBody = "";
  let capturedOrigin = "";
  globalThis.fetch = async (input, init) => {
    capturedMethod = String(init?.method);
    capturedOrigin = new URL(String(input)).origin;
    capturedBody = await new Response(init?.body).text();
    return new Response('{"id":"staging-order"}', {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };
  const response = await onRequest({
    request: new Request("https://orahdex.example/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol: "A8/ETH", side: "sell" }),
    }),
  });
  assert.equal(response.status, 201);
  assert.equal(capturedMethod, "POST");
  assert.equal(capturedOrigin, "https://orahdex-cloud-api.orahdex.workers.dev");
  assert.deepEqual(JSON.parse(capturedBody), { symbol: "A8/ETH", side: "sell" });
});

test("Pages proxy loads current market data from the active API", async () => {
  let capturedUrl = "";
  const marketRows = [{
    symbol: "BTC/USDT",
    baseAsset: "BTC",
    lastPrice: 59964.25,
    priceChangePercent24h: -0.725,
    status: "active",
  }];
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return Response.json(marketRows);
  };

  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/markets?type=spot&quoteAssets=USDT&limit=5",
    ),
  });

  assert.equal(response.status, 200);
  const upstream = new URL(capturedUrl);
  assert.equal(upstream.origin, "https://orah-dex.replit.app");
  assert.equal(upstream.pathname, "/api/markets");
  assert.equal(upstream.searchParams.get("type"), "spot");
  assert.equal(upstream.searchParams.get("quoteAssets"), "USDT");
  assert.deepEqual(await response.json(), marketRows);
});

test("Pages proxy loads main API service health from the active API", async () => {
  let capturedUrl = "";
  const health = {
    status: "ok",
    uptime: 120,
    services: [{ name: "price-updater", status: "healthy" }],
  };
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return Response.json(health);
  };

  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/health",
    ),
  });

  assert.equal(response.status, 200);
  const upstream = new URL(capturedUrl);
  assert.equal(upstream.origin, "https://orah-dex.replit.app");
  assert.equal(upstream.pathname, "/api/health");
  assert.deepEqual(await response.json(), health);
});

test("Pages proxy keeps Worker health available on its dedicated route", async () => {
  let capturedOrigin = "";
  let capturedPath = "";
  globalThis.fetch = async (input) => {
    const upstream = new URL(String(input));
    capturedOrigin = upstream.origin;
    capturedPath = upstream.pathname;
    return Response.json({ service: "orahdex-cloud-api", apiReady: true });
  };

  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/cloudflare/health",
    ),
  });

  assert.equal(response.status, 200);
  assert.equal(capturedOrigin, "https://orahdex-cloud-api.orahdex.workers.dev");
  assert.equal(capturedPath, "/api/health");
});

test("Pages proxy reads orderbook config from the Worker and tags its backend", async () => {
  let upstreamUrl = "";
  globalThis.fetch = async input => {
    upstreamUrl = String(input);
    return Response.json({ chainId: 1, available: false, supportedPairs: [], reason: "Escrow is not configured" });
  };
  const response = await onRequest({ request: new Request("https://orahdex-preview.pages.dev/api/orders/evm-settlement/config") });
  assert.equal(response.status, 200);
  assert.equal(new URL(upstreamUrl).origin, "https://orahdex-cloud-api.orahdex.workers.dev");
  assert.deepEqual(await response.json(), {
    backend: "cloudflare-orderbook", chainId: 1, available: false,
    supportedPairs: [], reason: "Escrow is not configured",
  });
});

test("Pages proxy preserves a verified Worker escrow address for client checks", async () => {
  const address = "0x1111111111111111111111111111111111111111";
  globalThis.fetch = async () => Response.json({ chainId: 1, available: true, address, feeBps: 25, supportedPairs: ["A8/ETH"] });
  const response = await onRequest({ request: new Request("https://orahdex-preview.pages.dev/api/orders/evm-settlement/config") });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { backend: "cloudflare-orderbook", chainId: 1, available: true, address, feeBps: 25, supportedPairs: ["A8/ETH"] });
});

test("Pages proxy allows only GET readiness and preserves its query", async () => {
  let upstreamUrl = "";
  globalThis.fetch = async input => {
    upstreamUrl = String(input);
    return Response.json({ activation: { relayerGasReady: false } });
  };
  const endpoint = "https://orahdex-preview.pages.dev/api/trading/readiness?symbol=A8%2FETH&walletChainId=1";
  const response = await onRequest({ request: new Request(endpoint) });
  assert.equal(response.status, 200);
  assert.equal(new URL(upstreamUrl).origin, "https://orah-dex.replit.app");
  assert.equal(new URL(upstreamUrl).searchParams.get("symbol"), "A8/ETH");
  const denied = await onRequest({ request: new Request(endpoint, { method: "POST" }) });
  assert.equal(denied.status, 405);
});

test("Pages proxy loads exchange pair counts from the active API", async () => {
  let capturedUrl = "";
  const counts = {
    count: 3788,
    activeExchangePairs: 3788,
    totalExchangePairs: 3788,
  };
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return Response.json(counts);
  };

  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/letsexchange/pairs/count?all=true",
    ),
  });

  assert.equal(response.status, 200);
  const upstream = new URL(capturedUrl);
  assert.equal(upstream.origin, "https://orah-dex.replit.app");
  assert.equal(upstream.pathname, "/api/letsexchange/pairs/count");
  assert.equal(upstream.searchParams.get("all"), "true");
  assert.deepEqual(await response.json(), counts);
});

test("Pages proxy loads swap currencies from the active API", async () => {
  let capturedUrl = "";
  const currencies = [{ symbol: "BTC", network: "bitcoin" }];
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return Response.json(currencies);
  };

  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/letsexchange/currencies",
    ),
  });

  assert.equal(response.status, 200);
  assert.equal(new URL(capturedUrl).origin, "https://orah-dex.replit.app");
  assert.equal(new URL(capturedUrl).pathname, "/api/letsexchange/currencies");
  assert.deepEqual(await response.json(), currencies);
});

test("Pages proxy forwards read-only swap quotes to the active API", async () => {
  let capturedUrl = "";
  let capturedBody = "";
  const quote = { amount: "1.25", best_venue: "changenow" };
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedBody = await new Response(init?.body).text();
    return Response.json(quote);
  };

  const requestBody = {
    from: "BTC",
    to: "ETH",
    network_from: "BTC",
    network_to: "ETH",
    amount: 0.01,
    float: true,
  };
  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/letsexchange/estimate",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody),
      },
    ),
  });

  assert.equal(response.status, 200);
  assert.equal(new URL(capturedUrl).origin, "https://orah-dex.replit.app");
  assert.equal(new URL(capturedUrl).pathname, "/api/letsexchange/estimate");
  assert.deepEqual(JSON.parse(capturedBody), requestBody);
  assert.deepEqual(await response.json(), quote);
});

test("Pages proxy forwards swap route checks to the active API", async () => {
  let capturedPath = "";
  let capturedOrigin = "";
  globalThis.fetch = async (input) => {
    const upstream = new URL(String(input));
    capturedPath = upstream.pathname;
    capturedOrigin = upstream.origin;
    return Response.json({ source: "letsexchange" });
  };

  const response = await onRequest({
    request: new Request("https://orahdex-preview.pages.dev/api/swap/route", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assetIn: "BTC", assetOut: "ETH", amountIn: 0.01 }),
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(capturedOrigin, "https://orah-dex.replit.app");
  assert.equal(capturedPath, "/api/swap/route");
  assert.deepEqual(await response.json(), { source: "letsexchange" });
});

test("Pages proxy forwards explicit swap creation requests to the active API", async () => {
  let capturedPath = "";
  let capturedBody = "";
  let capturedOrigin = "";
  globalThis.fetch = async (input, init) => {
    const upstream = new URL(String(input));
    capturedPath = upstream.pathname;
    capturedOrigin = upstream.origin;
    capturedBody = await new Response(init?.body).text();
    return new Response('{"transaction_id":"swap-123"}', {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };

  const body = {
    coin_from: "BTC",
    coin_to: "ETH",
    network_from: "BTC",
    network_to: "ETH",
    deposit_amount: 0.01,
    withdrawal: "0x1111111111111111111111111111111111111111",
    best_venue: "changenow",
  };
  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/letsexchange/exchange",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
  });

  assert.equal(response.status, 201);
  assert.equal(capturedOrigin, "https://orah-dex.replit.app");
  assert.equal(capturedPath, "/api/letsexchange/exchange");
  assert.deepEqual(JSON.parse(capturedBody), body);
});

test("Pages proxy loads swap status from the active API", async () => {
  let capturedUrl = "";
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return Response.json({ transaction_id: "swap-123", status: "waiting" });
  };

  const response = await onRequest({
    request: new Request(
      "https://orahdex-preview.pages.dev/api/letsexchange/status/swap-123?venue=changenow",
    ),
  });

  assert.equal(response.status, 200);
  const upstream = new URL(capturedUrl);
  assert.equal(upstream.origin, "https://orah-dex.replit.app");
  assert.equal(upstream.pathname, "/api/letsexchange/status/swap-123");
  assert.equal(upstream.searchParams.get("venue"), "changenow");
});

test("Pages proxy exposes the live BSV status route", async () => {
  let capturedOrigin = "";
  globalThis.fetch = async (input) => {
    capturedOrigin = new URL(String(input)).origin;
    return Response.json({ online: true, blockHeight: 1 });
  };

  const response = await onRequest({
    request: new Request("https://orahdex-preview.pages.dev/api/bsv-status"),
  });

  assert.equal(response.status, 200);
  assert.equal(capturedOrigin, "https://orah-dex.replit.app");
});

test("Pages proxy forwards on-chain recovery requests to the Worker", async () => {
  let capturedPath = "";
  let capturedBody = "";
  globalThis.fetch = async (input, init) => {
    capturedPath = new URL(String(input)).pathname;
    capturedBody = await new Response(init?.body).text();
    return Response.json({ count: 0 });
  };
  const response = await onRequest({
    request: new Request("https://orahdex.example/api/orders/recover-evm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ walletAddress: "0x1111111111111111111111111111111111111111" }),
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(capturedPath, "/api/orders/recover-evm");
  assert.equal(
    JSON.parse(capturedBody).walletAddress,
    "0x1111111111111111111111111111111111111111",
  );
});

test("Pages proxy rejects writes to the read-only market API", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };
  const response = await onRequest({
    request: new Request("https://orahdex.example/api/markets", { method: "POST" }),
  });
  assert.equal(response.status, 405);
  assert.equal(upstreamCalled, false);
});

test("Pages proxy rejects writes to live exchange pair counts", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };
  const response = await onRequest({
    request: new Request(
      "https://orahdex.example/api/letsexchange/pairs/count",
      { method: "POST" },
    ),
  });
  assert.equal(response.status, 405);
  assert.equal(upstreamCalled, false);
});

test("Pages proxy rejects incorrect methods for swap endpoints", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };

  const currencyResponse = await onRequest({
    request: new Request(
      "https://orahdex.example/api/letsexchange/currencies",
      { method: "POST" },
    ),
  });
  const estimateResponse = await onRequest({
    request: new Request(
      "https://orahdex.example/api/letsexchange/estimate",
    ),
  });
  const exchangeResponse = await onRequest({
    request: new Request(
      "https://orahdex.example/api/letsexchange/exchange",
    ),
  });

  assert.equal(currencyResponse.status, 405);
  assert.equal(estimateResponse.status, 405);
  assert.equal(exchangeResponse.status, 405);
  assert.equal(upstreamCalled, false);
});

test("Pages proxy rejects unlisted API routes", async () => {
  const response = await onRequest({
    request: new Request("https://orahdex.example/api/admin/users"),
  });
  assert.equal(response.status, 403);
});

test("Pages proxy enforces the request-body size limit", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };
  const response = await onRequest({
    request: new Request("https://orahdex.example/api/orders", {
      method: "POST",
      body: "x".repeat(64 * 1024 + 1),
    }),
  });
  assert.equal(response.status, 413);
  assert.equal(upstreamCalled, false);
});

test("Pages proxy forwards HandCash wallet reads to the active API", async () => {
  const forwarded: string[] = [];
  globalThis.fetch = async (input) => {
    forwarded.push(String(input));
    return Response.json({ url: "https://app.handcash.io/#/authorizeApp?appId=abc" });
  };

  const routes = [
    "/api/handcash/auth-url",
    "/api/handcash/profile?authToken=user-token",
    "/api/handcash/balance?authToken=user-token",
    "/api/handcash/resolve-handle?handle=satoshi",
  ];

  for (const route of routes) {
    const response = await onRequest({
      request: new Request(`https://orahdex-preview.pages.dev${route}`),
    });
    assert.equal(response.status, 200, route);
  }

  assert.equal(forwarded.length, routes.length);
  routes.forEach((route, index) => {
    const upstream = new URL(forwarded[index]);
    assert.equal(upstream.origin, "https://orah-dex.replit.app", route);
    assert.equal(upstream.pathname + upstream.search, route, route);
  });
});

test("Pages proxy forwards a HandCash payment with its body", async () => {
  let capturedMethod = "";
  let capturedPath = "";
  let capturedOrigin = "";
  let capturedBody = "";
  globalThis.fetch = async (input, init) => {
    capturedMethod = String(init?.method);
    capturedOrigin = new URL(String(input)).origin;
    capturedPath = new URL(String(input)).pathname;
    capturedBody = await new Response(init?.body).text();
    return Response.json({ txid: "abc", status: "success" });
  };

  const response = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/pay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authToken: "user-token", destination: "satoshi", amount: 0.001 }),
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(capturedMethod, "POST");
  assert.equal(capturedOrigin, "https://orah-dex.replit.app");
  assert.equal(capturedPath, "/api/handcash/pay");
  assert.deepEqual(JSON.parse(capturedBody), {
    authToken: "user-token",
    destination: "satoshi",
    amount: 0.001,
  });
});

test("Pages proxy accepts a HandCash token in a POST body instead of the URL", async () => {
  const captured: Array<{ url: string; method: string; body: string }> = [];
  globalThis.fetch = async (input, init) => {
    captured.push({
      url: String(input),
      method: String(init?.method),
      body: await new Response(init?.body).text(),
    });
    return Response.json({ handle: "satoshi" });
  };

  const routes = ["/api/handcash/profile", "/api/handcash/balance"];
  for (const route of routes) {
    const response = await onRequest({
      request: new Request(`https://orahdex.example${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ authToken: "user-token" }),
      }),
    });
    assert.equal(response.status, 200, route);
  }

  assert.equal(captured.length, routes.length);
  captured.forEach((call, index) => {
    const route = routes[index];
    assert.equal(call.method, "POST", route);
    const upstream = new URL(call.url);
    assert.equal(upstream.origin, "https://orah-dex.replit.app", route);
    // The token travels in the body only; the forwarded URL must stay clean.
    assert.equal(upstream.pathname, route, route);
    assert.equal(upstream.search, "", route);
    assert.deepEqual(JSON.parse(call.body), { authToken: "user-token" });
  });
});

test("Pages proxy keeps HandCash payment POST-only", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };

  const getPayment = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/pay"),
  });
  const deletePayment = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/pay", { method: "DELETE" }),
  });
  const postAuthUrl = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/auth-url", {
      method: "POST",
      body: "{}",
    }),
  });
  const postResolveHandle = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/resolve-handle", {
      method: "POST",
      body: "{}",
    }),
  });

  assert.equal(getPayment.status, 405);
  assert.equal(deletePayment.status, 405);
  assert.equal(postAuthUrl.status, 405);
  assert.equal(postResolveHandle.status, 405);
  assert.equal(upstreamCalled, false);
});

test("Pages proxy rejects unlisted HandCash routes", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };

  for (const route of ["/api/handcash/payout", "/api/handcash/pay/confirm"]) {
    const response = await onRequest({
      request: new Request(`https://orahdex.example${route}`),
    });
    assert.equal(response.status, 403, route);
  }
  assert.equal(upstreamCalled, false);
});

test("Pages proxy enforces the body limit on HandCash payments", async () => {
  let upstreamCalled = false;
  globalThis.fetch = async () => {
    upstreamCalled = true;
    return new Response("unexpected");
  };
  const response = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/pay", {
      method: "POST",
      body: "x".repeat(64 * 1024 + 1),
    }),
  });
  assert.equal(response.status, 413);
  assert.equal(upstreamCalled, false);
});

test("Pages proxy passes the unconfigured HandCash 503 through unchanged", async () => {
  const body = {
    error:
      "HandCash is not configured: the HandCash App ID and the HandCash App Secret are missing. " +
      "Set them in Admin → Integrations, which applies immediately, or in the server environment (HANDCASH_APP_ID / HANDCASH_APP_SECRET), which needs an API restart.",
  };
  globalThis.fetch = async () =>
    new Response(JSON.stringify(body), {
      status: 503,
      headers: { "content-type": "application/json" },
    });

  const response = await onRequest({
    request: new Request("https://orahdex.example/api/handcash/auth-url"),
  });

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), body);
});
