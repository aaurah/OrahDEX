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
