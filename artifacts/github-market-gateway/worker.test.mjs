import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest, isPublicRead } from "./worker.mjs";

const ORIGIN = "https://aaurah.github.io";
const BASE = "https://orahdex-github-markets.orahdex.workers.dev";
const request = (path, init = {}) => new Request(BASE + path, {
  ...init,
  headers: { Origin: ORIGIN, ...init.headers },
});

test("only public market and status reads pass the gateway", async () => {
  for (const path of ["/api/health", "/api/markets?limit=1", "/api/markets/BSV%2FUSDT/candles?limit=2", "/api/prices", "/api/dex/prices", "/api/coins/all-sources"]) {
    const parsed = new URL(BASE + path);
    assert.equal(isPublicRead(parsed.pathname), true);
    let target;
    const response = await handleRequest(request(path), (url, init) => {
      target = { url: url.toString(), init };
      return Response.json([{ symbol: "BSV/USDT" }]);
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
    assert.ok(target.url.startsWith("https://orah-dex.replit.app/api/"));
    assert.equal(target.init.headers.Authorization, undefined);
  }
});

test("private paths, writes, foreign origins and credential headers do not reach upstream", async () => {
  let calls = 0;
  const upstream = () => { calls++; return Response.json({}); };
  for (const req of [
    request("/api/orders"),
    request("/api/markets/BSV%2FUSDT/cancel"),
    request("/api/markets", { method: "POST" }),
    request("/api/markets", { headers: { Authorization: "Bearer example" } }),
    request("/api/markets", { headers: { Origin: "https://other.example" } }),
  ]) {
    const result = await handleRequest(req, upstream);
    assert.ok(result.status >= 400);
  }
  assert.equal(calls, 0);
});

test("preflight permits reads and refuses writes", async () => {
  const get = await handleRequest(request("/api/markets", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET" } }));
  assert.equal(get.status, 204);
  const post = await handleRequest(request("/api/markets", { method: "OPTIONS", headers: { "Access-Control-Request-Method": "POST" } }));
  assert.equal(post.status, 405);
});

test("order engine status uses the equivalent readiness route on older Replit deployments", async () => {
  let target;
  const response = await handleRequest(request("/api/order-engine/status?symbol=A8%2FETH&walletChainId=1"), url => {
    target = url.toString();
    return Response.json({ symbol: "A8/ETH" });
  });
  assert.equal(response.status, 200);
  assert.equal(target, "https://orah-dex.replit.app/api/trading/readiness?symbol=A8%2FETH&walletChainId=1");
});

test("confirmed candle provenance survives the public read-only gateway", async () => {
  const response = await handleRequest(request("/api/markets/A8%2FETH/candles"), () =>
    Response.json([], { headers: { "X-Candle-Source": "orahdex-confirmed-fills" } }));
  assert.equal(response.headers.get("X-Candle-Source"), "orahdex-confirmed-fills");
  assert.equal(response.headers.get("Access-Control-Expose-Headers"), "X-Candle-Source");
  assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
});
