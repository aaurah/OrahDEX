import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const source = await readFile(new URL("../src/lib/candleFetcher.ts", import.meta.url), "utf8");
const executionSource = await readFile(new URL("../src/lib/executedCandleRanges.ts", import.meta.url), "utf8");
const execution = {};
const database = { pool: { query: async () => ({ rows: [] }) } };
vm.runInNewContext(compile(executionSource), { exports: execution, require: () => database });
const start = Math.floor(Date.now() / 1000 / 7200) * 7200 - 12 * 3600;
function gateRows(price, { time = start, step = 3600, count = 6, flat = false, increment = 1, spread = price < 3 ? 0.01 : 1 } = {}) {
  return Array.from({ length: count }, (_, index) => {
    const value = flat ? price : price + index * increment;
    const wiggle = spread;
    return [String(time + index * step), "100", String(value),
      String(value + wiggle), String(value - wiggle), String(value), String(index + 1), "true"];
  });
}
function load(gate = pair => {
  if (pair === "TUSD_USDT") return gateRows(0.5, { flat: true });
  if (pair === "USDD_USDT") return gateRows(2, { flat: true });
  if (pair === "BSV_USDT") return gateRows(10);
  if (pair === "BTC_USDT") return gateRows(100);
  return [];
}, okxRows = () => [], alternative = {}) {
  const calls = [];
  const exports = {};
  const logger = { debug() {}, warn() {}, info() {}, error() {} };
  vm.runInNewContext(compile(source) + "\nexports.fetchGate = fetchGateCandles; exports.valid = isValidCandleSet;", {
    exports, AbortSignal, URL,
    require(name) {
      if (name === "@workspace/db") return database;
      if (name.endsWith("executedCandleRanges.js")) return execution;
      if (name.endsWith("logger.js")) return { logger };
      if (name.endsWith("priceUpdater.js")) return {
        getCoinGeckoApiKey: () => null, resolveCoinGeckoId: async asset => asset.toLowerCase(),
      };
      if (name.endsWith("boundedMap.js")) return { BoundedMap: class extends Map { constructor() { super(); } } };
      throw new Error(`Unexpected import: ${name}`);
    },
    fetch: async url => {
      const parsed = new URL(url);
      calls.push(parsed);
      if (parsed.hostname === "www.okx.com") {
        return {
          ok: true, status: 200,
          json: async () => ({ code: "0", msg: "", data: okxRows(parsed) }),
        };
      }
      if (parsed.hostname === "api.gateio.ws") {
        return { ok: true, status: 200, json: async () => gate(parsed.searchParams.get("currency_pair"), parsed) };
      }
      if (parsed.hostname === "api.kraken.com" && alternative.kraken) {
        return alternative.kraken(parsed);
      }
      if (parsed.hostname === "api.exchange.coinbase.com" && alternative.coinbase) {
        return alternative.coinbase(parsed);
      }
      if (parsed.hostname.includes("coingecko")) throw new Error("A stablecoin quote must not be silently replaced with USD");
      return { ok: false, status: 404, json: async () => ({ code: "51001", data: [] }) };
    },
  });
  return { ...exports, calls };
}
async function read(api, symbol) {
  let source;
  const candles = await api.fetchRealCandles(symbol, 0, "1h", 6, value => { source = value; }, []);
  return { candles, source };
}

test("Kraken USD legs derive USDT candles without assuming a one-dollar peg", async () => {
  const api = load(undefined, undefined, {
    kraken: parsed => {
      if (parsed.pathname.endsWith("/AssetPairs")) {
        return {
          ok: true, status: 200,
          json: async () => ({
            error: [],
            result: {
              TOKUSD: { altname: "TOKUSD", wsname: "TOK/USD", status: "online" },
              USDTZUSD: { altname: "USDTUSD", wsname: "USDT/USD", status: "online" },
            },
          }),
        };
      }
      const pair = parsed.searchParams.get("pair");
      const rows = Array.from({ length: 3 }, (_, index) => {
        const time = start + index * 3600;
        if (pair === "TOKUSD") return [time, 10 + index, 12 + index, 9 + index, 11 + index, 10, 5, 1];
        return [time, 0.9, 1.1, 0.8, 0.95 + index * 0.01, 0.9, 100, 1];
      });
      return { ok: true, status: 200, json: async () => ({ error: [], result: { [pair]: rows, last: String(start + 2 * 3600) } }) };
    },
  });
  const { candles, source } = await read(api, "TOK/USDT");
  assert.equal(source, "kraken-cross-reference");
  assert.equal(candles.length, 3);
  assert.equal(candles[0].close, 11 / 0.95);
  assert.ok(candles.every(candle => candle.volume === 0));
});

test("Coinbase minute candles resample to the selected three-minute cross", async () => {
  const api = load(undefined, undefined, {
    kraken: parsed => parsed.pathname.endsWith("/AssetPairs")
      ? { ok: true, status: 200, json: async () => ({ error: [], result: {} }) }
      : { ok: true, status: 200, json: async () => ({ error: [], result: {} }) },
    coinbase: parsed => {
      if (parsed.pathname === "/products") {
        return {
          ok: true, status: 200,
          json: async () => [
            { base_currency: "GODS", quote_currency: "USD", status: "online" },
            { base_currency: "USDT", quote_currency: "USD", status: "online" },
          ],
        };
      }
      const product = decodeURIComponent(parsed.pathname.split("/").at(-2) ?? "");
      const rows = Array.from({ length: 18 }, (_, index) => {
        const time = start - (start % 180) + index * 60;
        const value = product === "GODS-USD" ? 0.02 + index * 0.001 : 0.99 + index * 0.0001;
        return [time, value * 0.99, value * 1.01, value, value, 100];
      }).reverse();
      return { ok: true, status: 200, json: async () => rows };
    },
  });
  const result = await api.fetchRealCandles("GODS/USDT", 0, "3m", 6);
  assert.equal(result.length, 6);
  assert.ok(result.every(candle => candle.close > 0));
  assert.equal(result[1].time - result[0].time, 180);
  assert.ok(api.calls.some(url => url.hostname === "api.exchange.coinbase.com" && url.searchParams.get("granularity") === "60"));
});

test("TUSD pairs use two real USDT legs rather than treating TUSD as one dollar", async () => {
  const api = load();
  const { candles, source } = await read(api, "BSV/TUSD");
  assert.equal(source, "cross-reference");
  assert.equal(candles.length, 6);
  assert.equal(candles[0].close, 20);
  assert.equal(candles[5].close, 30);
  assert.ok(candles.every(candle => candle.volume === 0));
});
test("USDD reference candles retain actual stablecoin exchange-rate deviations", async () => {
  const { candles, source } = await read(load(), "BTC/USDD");
  assert.equal(source, "cross-reference");
  assert.equal(candles.length, 6);
  assert.equal(candles[0].close, 50);
  assert.equal(candles[5].close, 52.5);
  assert.ok(candles[0].high >= 101 / 1.99);
  assert.ok(candles[0].low <= 99 / 2.01);
});
test("USDT/TUSD and USDT/USDD invert genuine quote history without fetching a fictitious USDT/USDT market", async () => {
  for (const [quote, expected] of [["TUSD", 2], ["USDD", 0.5]]) {
    const api = load();
    const { candles } = await read(api, `USDT/${quote}`);
    assert.equal(candles.length, 6);
    assert.equal(candles[0].close, expected);
    assert.ok(!api.calls.some(url => url.searchParams.get("currency_pair") === "USDT_USDT"));
  }
});
test("stablecoin reference legs are cached and reused across different base assets", async () => {
  const api = load();
  await read(api, "BSV/TUSD");
  await read(api, "BTC/TUSD");
  assert.equal(api.calls.filter(url => url.searchParams.get("currency_pair") === "TUSD_USDT").length, 1);
});
test("legacy MATIC charts follow the existing POL live-price reference rather than its delisted ticker", async () => {
  const api = load(pair => {
    if (pair === "POL_USDT") return gateRows(10);
    if (pair === "USDD_USDT") return gateRows(2, { flat: true });
    return [];
  });
  const { candles, source } = await read(api, "MATIC/USDD");
  assert.equal(source, "cross-reference");
  assert.equal(candles.length, 6);
  assert.equal(candles[0].close, 5);
  assert.ok(api.calls.some(url => url.searchParams.get("currency_pair") === "POL_USDT"));
  assert.ok(!api.calls.some(url => url.searchParams.get("currency_pair") === "MATIC_USDT"));
});
test("FTM/USDT candles use Sonic's active S provider ticker while preserving the FTM market symbol", async () => {
  const api = load(undefined, url => {
    if (url.searchParams.get("instId") !== "S-USDT") return [];
    const end = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    return [0, 1, 2].map(offset => {
      const price = 0.03 + offset * 0.001;
      return [String(end - offset * 3_600_000), String(price), String(price + 0.001),
        String(price - 0.001), String(price), "100"];
    });
  });
  const { candles, source } = await read(api, "FTM/USDT");
  assert.equal(source, "okx");
  assert.equal(candles.length, 3);
  assert.ok(api.calls.some(url => url.searchParams.get("instId") === "S-USDT"));
  assert.ok(!api.calls.some(url => url.searchParams.get("instId") === "FTM-USDT"));
});
test("FTM-quoted markets derive aligned candles from the S successor reference", async () => {
  const api = load(pair => {
    if (pair === "BTC_USDT") return gateRows(100);
    if (pair === "S_USDT") return gateRows(0.5, { increment: 0.05, spread: 0.005 });
    return [];
  });
  const { candles, source } = await read(api, "BTC/FTM");
  assert.equal(source, "cross-reference");
  assert.equal(candles.length, 6);
  assert.equal(candles[0].close, 200);
  assert.equal(candles[5].close, 140);
  assert.ok(api.calls.some(url => url.searchParams.get("currency_pair") === "S_USDT"));
  assert.ok(!api.calls.some(url => url.searchParams.get("currency_pair") === "FTM_USDT"));
  assert.ok(candles.every(candle => candle.volume === 0));
});
test("absent or timestamp-misaligned quote history stays unavailable instead of falling back to USD", async () => {
  for (const offset of [null, 1800]) {
    const api = load(pair => {
      if (pair === "BSV_USDT") return gateRows(10);
      if (pair === "TUSD_USDT" && offset !== null) return gateRows(0.5, { time: start + offset, flat: true });
      return [];
    });
    const result = await read(api, "BSV/TUSD");
    assert.equal(result.candles.length, 0);
    assert.equal(result.source, "none");
    assert.ok(!api.calls.some(url => url.hostname.includes("coingecko")));
  }
});
test("local order prices are not used as a stablecoin reference leg", async () => {
  const api = load();
  const local = gateRows(1000).map(row => ({
    time: Number(row[0]), open: 1000, high: 1000, low: 1000, close: 1000, volume: 9,
  }));
  await api.fetchRealCandles("TUSD/USDT", 0, "1h", 6, undefined, local);
  const { candles } = await read(api, "BSV/TUSD");
  assert.equal(candles[0].close, 20);
});
test("flat authentic OHLC is valid, while zero, non-finite and inconsistent prices are rejected", () => {
  const api = load();
  const bar = { time: start, open: 1, high: 1, low: 1, close: 1, volume: 0 };
  assert.equal(api.valid([bar, bar, bar], 3), true);
  for (const bad of [{ close: 0 }, { close: NaN }, { high: 0.9 }, { low: 1.1 }, { time: Infinity }]) {
    assert.equal(api.valid([{ ...bar, ...bad }], 1), false);
  }
});
test("three-minute Gate candles aggregate real one-minute bars rather than silently using five-minute candles", async () => {
  const api = load(() => gateRows(10, { step: 60 }));
  const candles = await api.fetchGate("BSV_USDT", "3m", 2);
  assert.equal(api.calls[0].searchParams.get("interval"), "1m");
  assert.equal(candles.length, 2);
  assert.equal(candles[1].time - candles[0].time, 180);
  assert.equal(candles[0].open, 10);
  assert.equal(candles[0].close, 12);
  assert.equal(candles[0].high, 13);
  assert.equal(candles[0].low, 9);
  assert.equal(candles[0].volume, 6);
});
test("two-hour and six-hour reference legs keep the selected candle duration", async () => {
  for (const [interval, count, seconds] of [["2h", 3, 7200], ["6h", 1, 21600]]) {
    const api = load(() => gateRows(10));
    const candles = await api.fetchGate("BSV_USDT", interval, count);
    assert.equal(api.calls[0].searchParams.get("interval"), "1h");
    assert.equal(candles.length, count);
    assert.equal(candles[0].time % seconds, 0);
  }
});
test("monthly and weekly reference legs use matching UTC calendar buckets", async () => {
  const october = Date.parse("2026-10-01T00:00:00Z") / 1000;
  const api = load(() => gateRows(10, { time: october, step: 86400, count: 35 }));
  const monthly = await api.fetchGate("BSV_USDT", "1M", 2);
  assert.equal(api.calls[0].searchParams.get("interval"), "1d");
  assert.equal(monthly.length, 2);
  assert.equal(monthly[0].time, october);
  assert.equal(monthly[1].time, Date.parse("2026-11-01T00:00:00Z") / 1000);
  const weekly = await api.fetchGate("BSV_USDT", "1w", 3);
  assert.ok(weekly.length > 0);
  assert.ok(weekly.every(bar => new Date(bar.time * 1000).getUTCDay() === 1));
});

function cryptoReferenceRows(pair, url) {
  const step = { "1m": 60, "1h": 3600, "4h": 14400, "1d": 86400 }[url.searchParams.get("interval")] ?? 3600;
  const count = Number(url.searchParams.get("limit"));
  const end = Math.floor(Date.parse("2026-11-28T21:00:00Z") / 1000 / step) * step;
  const options = { time: end - (count - 1) * step, step, count };
  if (pair === "0G_USDT") return gateRows(0.1, { ...options, increment: 0.001, spread: 0.0001 });
  if (pair === "SATS_USDT") return gateRows(1e-9, { ...options, increment: 1e-11, spread: 1e-12 });
  if (pair === "ETH_USDT") return gateRows(2000, options);
  return [];
}
test("0G/ETH candles preserve the leading zero and align hourly, daily and calendar-month reference legs", async () => {
  for (const interval of ["1h", "1d", "1M"]) {
    const api = load(cryptoReferenceRows);
    let source;
    const candles = await api.fetchRealCandles("0G/ETH", 0, interval, 6, value => { source = value; }, []);
    assert.equal(source, "cross-reference");
    assert.equal(candles.length, 6);
    assert.ok(candles.every(candle => candle.close > 0 && candle.volume === 0));
    assert.ok(api.calls.some(url => url.searchParams.get("currency_pair") === "0G_USDT"));
    assert.ok(!api.calls.some(url => url.searchParams.get("currency_pair") === "G_USDT"));
    if (interval === "1d") assert.ok(candles.every(candle => candle.time % 86400 === 0));
    if (interval === "1M") assert.ok(candles.every(candle => new Date(candle.time * 1000).getUTCDate() === 1));
  }
});
test("1000SATS/ETH scales the genuine SATS reference by exactly one thousand", async () => {
  const api = load(cryptoReferenceRows);
  const sat = await api.fetchRealCandles("SATS/ETH", 0, "1h", 6, undefined, []);
  const bundle = await api.fetchRealCandles("1000SATS/ETH", 0, "1h", 6, undefined, []);
  assert.equal(sat.length, 6); assert.equal(bundle.length, 6);
  for (let i = 0; i < sat.length; i++) {
    for (const field of ["open", "high", "low", "close"]) {
      assert.ok(Math.abs(bundle[i][field] / sat[i][field] - 1000) < 1e-9);
    }
    assert.equal(bundle[i].time, sat[i].time);
    assert.equal(bundle[i].volume, 0);
  }
  const satAgain = await api.fetchRealCandles("SATS/ETH", 0, "1h", 6, undefined, []);
  assert.equal(satAgain[0].close, sat[0].close);
});
test("loading bundled SATS first cannot poison per-token reference caches", async () => {
  const api = load(cryptoReferenceRows);
  const bundle = await api.fetchRealCandles("1000SATS/ETH", 0, "1h", 6, undefined, []);
  const sat = await api.fetchRealCandles("SATS/ETH", 0, "1h", 6, undefined, []);
  assert.ok(Math.abs(bundle[0].close / sat[0].close - 1000) < 1e-9);
});
test("1000SATS/ETH daily and monthly candles retain their chosen interval", async () => {
  for (const interval of ["1d", "1M"]) {
    const api = load(cryptoReferenceRows);
    const candles = await api.fetchRealCandles("1000SATS/ETH", 0, interval, 6, undefined, []);
    assert.equal(candles.length, 6);
    assert.ok(candles.every(candle => interval === "1d" ? candle.time % 86400 === 0 : new Date(candle.time * 1000).getUTCDate() === 1));
  }
});
test("missing bundled SATS history never falls through to an unverified per-token CoinGecko price", async () => {
  const api = load();
  const candles = await api.fetchRealCandles("1000SATS/ETH", 0, "1h", 6, undefined, []);
  assert.equal(candles.length, 0);
  assert.ok(!api.calls.some(url => url.hostname.includes("coingecko")));
});
