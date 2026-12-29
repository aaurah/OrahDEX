import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

async function loadModule(file, stubs = {}, extra = "") {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled + extra, {
    exports, console, setTimeout, clearTimeout,
    require(name) {
      if (!(name in stubs)) throw new Error(`Unexpected dependency: ${name}`);
      return stubs[name];
    },
  });
  return exports;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("concurrent market loads share one allocation and rejected loads can retry", async () => {
  const { SingleFlight } = await loadModule("../src/lib/singleFlight.ts");
  const loads = new SingleFlight();
  const gate = deferred();
  let calls = 0;
  const run = () => loads.run("all", () => { calls++; return gate.promise; });
  const requests = Array.from({ length: 30 }, run);
  await Promise.resolve();
  assert.equal(calls, 1);
  const rows = [{ symbol: "A8/ETH" }];
  gate.resolve(rows);
  const results = await Promise.all(requests);
  assert.ok(results.every(result => result === rows));
  await assert.rejects(loads.run("all", async () => { throw new Error("database unavailable"); }));
  assert.equal(await loads.run("all", async () => "recovered"), "recovered");
  assert.equal(await loads.run("spot", async () => "separate filter"), "separate filter");
});

async function botHarness({ marketCount = 3987, blockFirstRead, failInsert = false } = {}) {
  const marketsTable = { symbol: "symbol", type: "type" };
  const settingsTable = { key: "key" };
  const markets = Array.from({ length: marketCount }, (_, i) => ({
    symbol: `ASSET${i}/USDT`, baseAsset: `ASSET${i}`, quoteAsset: "USDT",
    lastPrice: "2", volume24h: "100", type: "spot", status: "active",
  }));
  const stats = { generated: 0, inserted: 0, maxBatch: 0, marketReads: 0, deletes: [], errors: [], yields: 0 };
  const state = { botCycles: 0, botLastCycleAt: 0 };
  const db = {
    select() {
      return {
        from(table) {
          return {
            async where() {
              if (table !== marketsTable) return [];
              stats.marketReads++;
              if (blockFirstRead && stats.marketReads === 1) await blockFirstRead.promise;
              return markets;
            },
          };
        },
      };
    },
    insert() { return { values() { return { onConflictDoUpdate: async () => {} }; } }; },
  };
  const api = await loadModule("../src/lib/liquidityBot.ts", {
    "@workspace/db": {
      db,
      withDbRetry: fn => fn(),
      pool: {
        async query(sql, params) {
          if (sql.includes("DELETE FROM orders")) {
            stats.deletes.push(params);
            assert.match(sql, /wallet_address = \$1 AND status = \$2/);
          } else if (sql.includes("INSERT INTO orders")) {
            assert.equal(params[7], "BOT_LIQUIDITY_ENGINE");
            assert.ok(params.slice(0, 7).every(column => column.length === params[0].length));
            stats.maxBatch = Math.max(stats.maxBatch, params[0].length);
            assert.ok(stats.generated - stats.inserted <= 1000, "must insert before generating the next batch");
            if (failInsert) { failInsert = false; throw new Error("insert failed"); }
            stats.inserted += params[0].length;
          }
          return { rowCount: 0 };
        },
      },
    },
    "@workspace/db/schema": { ordersTable: {}, marketsTable, platformSettingsTable: settingsTable },
    "drizzle-orm": { eq: () => ({}), and: () => ({}), inArray: () => ({}) },
    "node:crypto": { randomUUID() { stats.generated++; return randomUUID(); } },
    "node:timers/promises": { async setImmediate() { stats.yields++; await setImmediate(); } },
    "./logger.js": { logger: { info() {}, warn() {}, error(error) { stats.errors.push(error); } } },
    "./selfHealing.js": { guardedInterval() {} },
    "./priceUpdater.js": { FALLBACK_PRICES: {}, seedMarketsIfNeeded: async () => {} },
    "./serviceState.js": { serviceState: state },
    "./dbErrors.js": { isDbConnError: () => false },
  }, "\nexports.runCycleForTest = runCycle;");
  return { run: api.runCycleForTest, stats, state };
}

test("a full production-sized bot cycle uses bounded batches and yields to API requests", async () => {
  const h = await botHarness();
  await h.run();
  assert.equal(h.stats.inserted, 3987 * 20);
  assert.equal(h.stats.maxBatch, 1000);
  assert.ok(h.stats.yields >= 80);
  assert.equal(h.state.botCycles, 1);
  assert.equal(h.stats.errors.length, 0);
  assert.deepEqual(Array.from(h.stats.deletes[0]), ["BOT_LIQUIDITY_ENGINE", "open", 1000]);
});

test("a timed-out scheduler cannot overlap a still-running bot cycle", async () => {
  const gate = deferred();
  const h = await botHarness({ marketCount: 1, blockFirstRead: gate });
  const first = h.run();
  await h.run();
  assert.equal(h.stats.marketReads, 1);
  gate.resolve();
  await first;
  await h.run();
  assert.equal(h.stats.marketReads, 2);
  assert.equal(h.state.botCycles, 2);
});

test("a failed batch releases the bot lock without reporting a successful cycle", async () => {
  const h = await botHarness({ marketCount: 1, failInsert: true });
  await h.run();
  assert.equal(h.state.botCycles, 0);
  assert.equal(h.stats.errors.length, 1);
  await h.run();
  assert.equal(h.state.botCycles, 1);
});

test("market list builds are shared without sharing per-request pagination or ETags", async () => {
  const { SingleFlight } = await loadModule("../src/lib/singleFlight.ts");
  const source = await readFile(new URL("../src/routes/markets.ts", import.meta.url), "utf8");
  const start = source.indexOf('router.get("/markets",');
  const end = source.indexOf('/** GET /markets/count', start);
  let handler, reads = 0;
  const cache = new Map(), gate = deferred();
  const baseRow = {
    baseAsset: "A8", quoteAsset: "ETH", type: "spot", status: "active", enabled: true,
    lastPrice: "2", priceChange24h: "0", priceChangePercent24h: "0", volume24h: "10",
    high24h: "2", low24h: "2", minOrderSize: "1", maxOrderSize: "100", tickSize: "0.01",
    makerFee: "0", takerFee: "0",
  };
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const truth = await import("../src/lib/marketCatalogTruth.mjs");
  const { toCompactMarket } = await import("../src/lib/compactMarket.mjs");
  vm.runInNewContext(compiled, {
    router: { get(_path, fn) { handler = fn; } },
    marketsCache: {
      get: (k) => cache.get(k) ?? null,
      set: (k, v) => cache.set(k, v),
    },
    marketLoads: new SingleFlight(),
    parseMarketPagination: truth.parseMarketPagination,
    paginateWithTotal: truth.paginateWithTotal,
    marketsETagFor: truth.marketsETagFor,
    marketPriceProvenance: truth.marketPriceProvenance,
    marketReadiness: truth.marketReadiness,
    toCompactMarket,
    marketsTable: { type: {}, quoteAsset: {}, enabled: {} },
    eq() {}, and() {}, ne() {}, or() {}, inArray() {},
    selectMarketsWhere: async () => {
      reads++;
      await gate.promise;
      return [{ ...baseRow, symbol: "A8/ETH" }, { ...baseRow, symbol: "APE/ETH" }];
    },
    fetchMarketUsdPrices: async () => ({}),
    fetchGatePairPrices: async () => ({}),
    resolveCrossPriceWithProvenance: (_symbol, price) => ({ price, derivedSource: null }),
  });
  function response() {
    return {
      headers: {}, code: 200, body: null,
      setHeader(key, value) { this.headers[key] = value; },
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; },
      end() {},
    };
  }
  const first = response(), second = response();
  const log = { warn() {}, error(error) { throw error; } };
  const request = (query, headers = {}) => ({ query, headers, log });
  const pending = [
    handler(request({ limit: "1" }), first),
    handler(request({ limit: "1", offset: "1" }), second),
  ];
  await Promise.resolve();
  assert.equal(reads, 1);
  gate.resolve();
  await Promise.all(pending);
  assert.equal(first.body.length, 1);
  assert.notEqual(first.body[0].symbol, second.body[0].symbol);
  assert.notEqual(first.headers.ETag, second.headers.ETag);
  const unchanged = response();
  await handler(request({ limit: "1" }, { "if-none-match": first.headers.ETag }), unchanged);
  assert.equal(unchanged.code, 304);
  assert.equal(reads, 1);
});
