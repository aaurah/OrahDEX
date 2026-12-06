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
function load() {
  const routes = new Map();
  const exports = {};
  const ticker = { lastPrice: fill.close, priceSource: "orahdex-confirmed-fills" };
  const market = { symbol: "A8/ETH", type: "simpleswap", lastPrice: "0.00000167" };
  const fail = () => { throw Error("Reference provider must not overwrite a confirmed fill"); };
  const other = new Proxy({}, { get: () => () => undefined });
  vm.runInNewContext(compiled, {
    exports, setTimeout, clearTimeout, Buffer,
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
        fetchExecutedCandleRanges: async () => [fill], mergeExecutedCandleRanges: fail,
      };
      if (path.includes("candleFetcher")) return { fetchRealCandles: fail, fetchFullHistoryCandles: fail };
      if (path.includes("mockData")) return { generateTicker: fail };
      return other;
    },
  });
  return routes;
}
for (const suffix of ["ticker", "candles", "history"]) {
  test(`${suffix} returns confirmed execution data without a provider or online close`, async () => {
    const routes = load();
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
    if (suffix === "ticker") {
      assert.equal(data.lastPrice, 0.0000005);
      assert.equal(data.priceSource, "orahdex-confirmed-fills");
      assert.equal(data.isBridgePair, false);
    } else {
      assert.equal(data[0].close, 0.0000005);
      assert.equal(data.length, 1);
      assert.equal(headers["X-Candle-Source"], "orahdex-confirmed-fills");
    }
    assert.equal(headers["Cache-Control"], "no-store");
  });
}
