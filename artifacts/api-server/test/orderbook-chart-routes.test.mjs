import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/routes/markets.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const fill = { time: 1796508000, open: 0.0000005, high: 0.0000005,
  low: 0.0000005, close: 0.0000005, volume: 375 };
const reference = { time: Math.floor(Date.now() / 1000), open: 0.0000016, high: 0.0000018,
  low: 0.0000014, close: 0.0000017, volume: 0 };
function load() {
  const routes = new Map();
  const exports = {};
  const ticker = {
    lastPrice: fill.close,
    priceChangePercent: null,
    priceSource: "orahdex-confirmed-fills",
  };
  const market = { symbol: "A8/ETH", type: "simpleswap", lastPrice: "0.00000167" };
  const calls = { referenceOnly: [], merges: [] };
  const fail = () => { throw Error("Ticker must not fetch online history"); };
  const other = new Proxy({}, { get: () => () => undefined });
  vm.runInNewContext(compiled, {
    exports, setTimeout, clearTimeout, Buffer, calls,
    require: path => {
      if (path === "express") return { Router: () => ({ get: (path, handler) => routes.set(path, handler) }) };
      if (path === "@workspace/db") return {
        db: { select: () => ({ from: () => ({ where: async () => [market] }) }) },
        withDbRetry: work => work(),
      };
      if (path.includes("boundedMap")) return { BoundedMap: class extends Map { constructor() { super(); } } };
      if (path.includes("singleFlight")) return { SingleFlight: class {} };
      if (path.includes("orderbookChartSource")) return { getOrderbookChartTicker: async () => ticker };
      if (path.includes("executedCandleRanges")) return {
        fetchExecutedCandleRanges: async () => [fill],
        mergeExecutedCandleRanges: (referenceCandles, fills, interval, livePrice, limit) => {
          calls.merges.push({ referenceCandles, fills, interval, livePrice, limit });
          return [...referenceCandles, ...fills];
        },
      };
      if (path.includes("candleFetcher")) return {
        fetchRealCandles: async (symbol, lastPrice, interval, limit, onSource, ownCandles, referenceOnly) => {
          calls.referenceOnly.push({ symbol, lastPrice, interval, limit, ownCandles, referenceOnly });
          if (!referenceOnly) throw Error("Orderbook chart must request reference-only provider candles");
          onSource("cross-reference");
          return [reference];
        },
        fetchFullHistoryCandles: fail,
      };
      if (path.includes("mockData")) return { generateTicker: fail };
      return other;
    },
  });
  return { routes, calls };
}
for (const suffix of ["candles", "history"]) {
  test(`${suffix} combines real reference history with confirmed fills without pinning a stale fill`, async () => {
    const { routes, calls } = load();
    const headers = {};
    let data, status = 200;
    const response = {
      setHeader: (name, value) => { headers[name] = value; },
      status: value => { status = value; return response; },
      json: value => { data = value; return response; },
    };
    const errors = [];
    await routes.get(`/markets/:symbol/${suffix}`)({
      params: { symbol: "A8/ETH" }, query: { interval: "1h", limit: "200" },
      log: { error: error => errors.push(error) },
    }, response);
    assert.deepEqual(errors, []);
    assert.equal(status, 200);
    assert.equal(data.length, 2);
    assert.equal(data[0].close, 0.0000017);
    assert.equal(data[1].close, 0.0000005);
    assert.equal(headers["X-Candle-Source"], "online-reference:cross-reference+orahdex-confirmed-fills");
    assert.equal(calls.referenceOnly[0].referenceOnly, true);
    assert.equal(calls.referenceOnly[0].lastPrice, 0);
    assert.equal(calls.merges[0].livePrice, 0);
    assert.equal(headers["Cache-Control"], "no-store");
  });
}

test("orderbook ticker stays on the latest confirmed fill", async () => {
  const { routes, calls } = load();
  const headers = {};
  let data;
  const response = {
    setHeader: (name, value) => { headers[name] = value; },
    status: () => response,
    json: value => { data = value; return response; },
  };
  await routes.get("/markets/:symbol/ticker")({
    params: { symbol: "A8/ETH" }, query: {},
    log: { error: () => assert.fail("ticker request should succeed") },
  }, response);
  assert.equal(data.lastPrice, 0.0000005);
  assert.equal(data.priceSource, "orahdex-confirmed-fills");
  assert.equal(data.priceChangePercent, null);
  assert.equal(data.referenceTicker.lastPrice, 0.0000017);
  assert.ok(Math.abs(data.referenceTicker.priceChangePercent24h - 6.25) < 1e-9);
  assert.equal(data.referenceTicker.source, "cross-reference");
  assert.equal(data.isBridgePair, false);
  assert.equal(calls.referenceOnly.length, 1);
  assert.equal(headers["Cache-Control"], "no-store");
});
