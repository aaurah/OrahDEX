import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

// Offline proxy tests: every upstream response below is a labeled fixture.
// No RPC, provider, order, wallet or production network requests are made.
const source = await readFile(new URL("../functions/api/[[path]].ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function proxy(fetch) {
  const exports = {};
  vm.runInNewContext(compiled, { exports, URL, Response, Headers, fetch });
  return exports.onRequest;
}
const request = (path, options) => ({
  request: new Request(`https://fixture.pages.invalid${path}`, options),
});
const live = "https://orah-dex.replit.app";
const worker = "https://orahdex-cloud-api.orahdex.workers.dev";
const unexpectedFetch = () => { throw Error("Unexpected upstream request"); };

test("public wallet price fixtures come from the live-read API without caching or alteration", async () => {
  const fixture = { ETH: { usd: 1234.56, change24h: -1 }, A8: { usd: 0.01, change24h: 2 } };
  const run = proxy(async (url, options) => {
    assert.equal(url, `${live}/api/prices-full`);
    assert.equal(options.method, "GET");
    return Response.json(fixture);
  });
  const response = await run(request("/api/prices-full"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), fixture);
});

test("price endpoint cannot be used for writes", async () => {
  let calls = 0;
  const run = proxy(async () => { calls++; throw Error("Unexpected fetch"); });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal((await run(request("/api/prices-full", { method }))).status, 405);
  }
  assert.equal(calls, 0);
});

test("ledger, admin, arbitrary paths and near-matching price paths stay blocked", async () => {
  const run = proxy(unexpectedFetch);
  for (const path of [
    "/api/balances/ETH?walletAddress=fixture",
    "/api/admin",
    "/api/wallet/private",
    "/api/prices-full/other",
    "/api/prices-full-extra",
  ]) {
    assert.equal((await run(request(path))).status, 403, path);
  }
});

test("unavailable escrow fixture stays unavailable on the separate Cloudflare order API", async () => {
  const unavailable = { chainId: 1, available: false, supportedPairs: [] };
  const run = proxy(async (url) => {
    assert.equal(url, `${worker}/api/orders/evm-settlement/config`);
    return Response.json(unavailable);
  });
  const response = await run(request("/api/orders/evm-settlement/config"));
  assert.deepEqual(await response.json(), { ...unavailable, backend: "cloudflare-orderbook" });
});

test("public market reads and Cloudflare health retain their existing upstreams", async () => {
  const calls = [];
  const run = proxy(async url => { calls.push(url); return Response.json({ fixture: true }); });
  await run(request("/api/markets?limit=1"));
  await run(request("/api/cloudflare/health"));
  assert.deepEqual(calls, [`${live}/api/markets?limit=1`, `${worker}/api/health`]);
});

test("upstream price errors remain errors and never become fabricated zero balances", async () => {
  const run = proxy(async () => Response.json({ error: "Fixture: pricing unavailable" }, { status: 503 }));
  const response = await run(request("/api/prices-full"));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Fixture: pricing unavailable" });
  const disconnected = await proxy(async () => { throw Error("Fixture: upstream disconnected"); })(request("/api/prices-full"));
  assert.equal(disconnected.status, 502);
  assert.deepEqual(await disconnected.json(), { error: "Backend unavailable" });
});

test("wallet pricing does not forward browser cookies or authorization credentials", async () => {
  const run = proxy(async (_url, options) => {
    const headers = new Headers(options.headers);
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("authorization"), null);
    assert.equal(options.redirect, "manual");
    return Response.json({});
  });
  await run(request("/api/prices-full", { headers: {
    cookie: "fixture=not-a-real-session",
    authorization: "Bearer offline-fixture-not-a-credential",
  } }));
});

test("Order Engine status uses only the order-owning Worker and preserves its disabled state", async () => {
  const run = proxy(async (url, options) => {
    assert.equal(url, `${worker}/api/orders/evm-settlement/config`);
    assert.equal(options.method, "GET");
    return Response.json({ chainId: 1, available: false, supportedPairs: [],
      privateFixture: "must-not-forward" });
  });
  const response = await run(request("/api/order-engine/status?symbol=A8%2FETH&walletChainId=1"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    backend: "cloudflare-orderbook", chainId: 1, available: false, supportedPairs: [],
  });
});

test("Order Engine status is read-only and never falls back to a ready Replit venue", async () => {
  let count = 0;
  const run = proxy(async url => {
    count++;
    assert.equal(new URL(url).origin, worker);
    return Response.json({ error: "Worker unavailable" }, { status: 503 });
  });
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.equal((await run(request("/api/order-engine/status", { method }))).status, 405);
  }
  assert.equal(count, 0);
  assert.equal((await run(request("/api/order-engine/status"))).status, 503);
  assert.equal(count, 1);
});

test("malformed Worker status cannot become ready", async () => {
  const run = proxy(async () => Response.json({ available: true, chainId: 8453, supportedPairs: ["A8/ETH"] }));
  assert.equal((await run(request("/api/order-engine/status"))).status, 502);
});

test("Pages preserves the market candle source without changing the order venue", async () => {
  const run = proxy(async url => {
    assert.equal(url, `${live}/api/markets/A8%2FETH/candles?interval=1h`);
    return Response.json([], { headers: { "X-Candle-Source": "orahdex-confirmed-fills" } });
  });
  const response = await run(request("/api/markets/A8%2FETH/candles?interval=1h"));
  assert.equal(response.headers.get("X-Candle-Source"), "orahdex-confirmed-fills");
});

test("query strings cannot select a different upstream origin", async () => {
  const run = proxy(async url => {
    assert.equal(new URL(url).origin, live);
    return Response.json({});
  });
  await run(request("/api/prices-full?url=https://fixture.invalid"));
});

test("A8/ETH native depth and fills use the same backend as orders, not the separate Replit orderbook", async () => {
  const run = proxy(async url => {
    assert.equal(new URL(url).origin, worker);
    return Response.json({ fixture: "Cloudflare native orders only", bids: [], asks: [] });
  });
  for (const pair of ["A8%2FETH", "A8/ETH", "a8%2feth"]) {
    for (const resource of ["orderbook", "trades"]) {
      assert.equal((await run(request(`/api/markets/${pair}/${resource}`))).status, 200);
    }
  }
});

test("unrelated books and public tickers remain on the live read API", async () => {
  const run = proxy(async url => {
    assert.equal(new URL(url).origin, live);
    return Response.json({ fixture: true });
  });
  for (const path of ["/api/markets/A8%2FETH", "/api/markets/BTC%2FUSDT/orderbook", "/api/markets/A8%2FBNB/trades"]) {
    await run(request(path));
  }
});
