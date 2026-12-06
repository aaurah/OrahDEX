import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const source = await readFile(new URL("../src/lib/executedCandleRanges.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function load(query = async () => ({ rows: [] })) {
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: () => ({ pool: { query } }) });
  return exports;
}
const plain = value => JSON.parse(JSON.stringify(value));
const now = Date.parse("2026-11-29T10:25:00Z") / 1000;
const current = Date.parse("2026-11-29T10:00:00Z") / 1000;
const bar = (time, price, volume = 0) => ({ time, open: price, high: price, low: price, close: price, volume });
const fill = bar(current, 0.00000105, 374.08);
const reference = { ...bar(current, 0.0000018), high: 0.00000185, low: 0.00000175 };

test("confirmed ticker retains the exact 0.0000005 execution price and real trade totals", async () => {
  let sql;
  const api = load(async (text, values) => {
    sql = { text, values };
    return { rows: [{ price: "0.000000500000000000", timestamp: new Date(now * 1000),
      high: "0.0000005", low: "0.0000005", open: "0.0000005", volume: "375", quote_volume: "0.0001875" }] };
  });
  const ticker = await api.fetchConfirmedTradeTicker("A8/ETH", now);
  assert.equal(ticker.lastPrice, 0.0000005);
  assert.equal(ticker.lastPriceExact, "0.000000500000000000");
  assert.equal(ticker.priceSource, "orahdex-confirmed-fills");
  assert.equal(ticker.priceChangePercent, 0);
  assert.equal(ticker.volume, 375);
  assert.equal(ticker.quoteVolume, 0.0001875);
  assert.match(sql.text, /txid NOT LIKE 'htlc-pending-%'/);
  assert.match(sql.text, /ORDER BY timestamp DESC,id DESC LIMIT 1/);
  assert.match(sql.text, /timestamp <=/);
  assert.deepEqual(Array.from(sql.values), ["A8/ETH", now]);
});
test("an old confirmed trade stays the last price without inventing 24-hour trade activity", async () => {
  const api = load(async () => ({ rows: [{ price: "0.0000005", timestamp: new Date(0),
    high: null, low: null, open: null, volume: null, quote_volume: null }] }));
  const ticker = await api.fetchConfirmedTradeTicker("A8/ETH", now);
  assert.equal(ticker.lastPrice, 0.0000005);
  assert.equal(ticker.volume, 0);
  assert.equal(ticker.highPrice, null);
  assert.equal(ticker.priceChangePercent, null);
  assert.equal(await load().fetchConfirmedTradeTicker("A8/ETH", now), null);
});

test("a single A8/ETH fill hits the candle low before its close follows the live rate", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  const [candle] = merge([reference], [fill], "1h", 0.00000181, 300, now);
  assert.equal(candle.low, 0.00000105);
  assert.equal(candle.high, 0.00000185);
  assert.equal(candle.close, 0.00000181);
  assert.equal(candle.volume, 374.08);
  assert.equal(candle.open, reference.open);
});
test("moving live prices and repeated refreshes do not erase the executed range or double count volume", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  const original = structuredClone(reference), execution = structuredClone(fill);
  const first = merge([reference], [fill], "1h", 0.00000181, 300, now);
  const second = merge(first, [fill], "1h", 0.0000019, 300, now + 5);
  const third = merge(second, [fill], "1h", 0.0000017, 300, now + 10);
  assert.equal(third[0].low, fill.low);
  assert.equal(third[0].high, 0.0000019);
  assert.equal(third[0].close, 0.0000017);
  assert.equal(third[0].volume, 374.08);
  assert.deepEqual(reference, original); assert.deepEqual(fill, execution);
});
test("fills above the live price also remain visible as highs", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  const [candle] = merge([reference], [bar(current, 0.0000021, 10)], "1h", 0.0000018, 300, now);
  assert.equal(candle.high, 0.0000021);
  assert.equal(candle.close, 0.0000018);
});
test("historical fills stay in their true bucket and today's quote never rewrites yesterday", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  const old = bar(current - 86400, 0.00000105, 12);
  const candles = merge([old], [old], "1h", 0.00000181, 300, now);
  assert.equal(candles.length, 2);
  assert.equal(candles[0].time, current - 86400);
  assert.equal(candles[0].close, 0.00000105);
  assert.equal(candles[0].volume, 12);
  assert.deepEqual(plain(candles[1]), bar(current, 0.00000181, 0));
});
test("no external history is needed to display a genuine isolated fill", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  const candles = merge([], [fill], "1h", 0.00000181, 300, now);
  assert.equal(candles.length, 1);
  assert.equal(candles[0].low, fill.low);
  assert.equal(candles[0].close, 0.00000181);
});
test("empty history and no executed fills do not invent candles", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  assert.equal(merge([], [], "1h", 0.00000181, 300, now).length, 0);
  assert.equal(merge([], [bar(current + 3600, 2, 10)], "1h", 1, 300, now).length, 0);
});
test("rollover creates a live zero-volume observation without carrying a previous-hour fill into the new hour", () => {
  const { mergeExecutedCandleRanges: merge } = load();
  const old = merge([reference], [fill], "1h", 0.00000181, 300, now);
  const candles = merge(old, [fill], "1h", 0.0000019, 300, current + 3601);
  assert.equal(candles[0].low, fill.low);
  assert.equal(candles[1].low, 0.0000019);
  assert.equal(candles[1].volume, 0);
});
test("all intervals, calendar months and Monday weeks retain timestamp alignment", () => {
  const api = load();
  for (const interval of Object.keys(api.candleSeconds)) {
    const time = api.candleBucket(now, interval);
    const result = api.mergeExecutedCandleRanges([bar(time, 1.8)], [bar(time, 1.05, 1)], interval, 1.81, 300, now);
    assert.equal(result.length, 1, interval);
    assert.equal(result[0].low, 1.05, interval);
    assert.equal(result[0].close, 1.81, interval);
  }
  assert.equal(api.candleBucket(now, "1M"), Date.parse("2026-11-01T00:00:00Z") / 1000);
  assert.equal(api.candleBucket(now, "1w"), Date.parse("2026-11-23T00:00:00Z") / 1000);
});
test("canonical trade reads are bounded, ordered, timestamped and exclude pending HTLC placeholders", async () => {
  const queries = [];
  const api = load(async (text, values) => {
    queries.push({ text, values });
    return { rows: [bar(current, "0.00000105", "374.08"), bar(current - 3600, "0.00000106", "5")] };
  });
  const result = await api.fetchExecutedCandleRanges("A8/ETH", "1h", 300, now);
  assert.equal(result[1].low, 0.00000105);
  assert.equal(result[1].volume, 374.08);
  const query = queries[0];
  assert.equal(query.values[0], "A8/ETH");
  assert.equal(query.values[1], current - 299 * 3600);
  assert.equal(query.values[2], now);
  assert.equal(query.values[3], 300);
  assert.match(query.text, /txid NOT LIKE 'htlc-pending-%'/);
  assert.match(query.text, /ORDER BY timestamp,id/);
  assert.match(query.text, /ORDER BY timestamp DESC,id DESC/);
  assert.match(query.text, /GROUP BY bucket_sec ORDER BY bucket_sec DESC LIMIT \$4/);
});
test("database failures and invalid fill data are explicit, not fake reference-only success", async () => {
  await assert.rejects(() => load(async () => { throw Error("DB down"); })
    .fetchExecutedCandleRanges("A8/ETH", "1h", 300, now), /DB down/);
  await assert.rejects(() => load(async () => ({ rows: [bar(current, "NaN", 10)] }))
    .fetchExecutedCandleRanges("A8/ETH", "1h", 300, now), /Invalid/);
});
test("chart routes overlay executions after cached provider history without orderbook-health gating", async () => {
  const routes = await readFile(new URL("../src/routes/markets.ts", import.meta.url), "utf8");
  const route = routes.slice(routes.indexOf('router.get("/markets/:symbol/candles",'),
    routes.indexOf('router.get("/markets/:symbol/orderbook",'));
  assert.match(route, /fetchExecutedCandleRanges\(sym, interval, limit\)/);
  assert.match(route, /mergeExecutedCandleRanges\(candles, executions, interval, chartPrice, limit\)/);
  assert.doesNotMatch(route, /orderbookTrade|healthy/);
  assert.match(route, /let chartPrice = price/);
  assert.match(route, /if \(reference\) chartPrice = reference.lastPrice/);
  const mobile = await readFile(new URL("../../bsv-dex/src/pages/mobile/MobileTrade.tsx", import.meta.url), "utf8");
  assert.match(mobile, /const chartPrice = fallbackPrice/);
  assert.doesNotMatch(mobile, /latestOrderbookTradePrice|bookIsHealthy/);
});
test("live reference prices cannot be pinned by cached local trade candles", async () => {
  const fetcher = await readFile(new URL("../src/lib/candleFetcher.ts", import.meta.url), "utf8");
  assert.match(fetcher, /referenceOnly \? ":reference" : ""/);
  assert.match(fetcher, /ownCandles\s+= referenceOnly \? \[\] : ownCandlesOverride/);
  assert.match(fetcher, /quoteCandles = referenceOnly \? \[\] : await buildCandlesFromOrderbookSnapshots/);
  const routes = await readFile(new URL("../src/routes/markets.ts", import.meta.url), "utf8");
  const reference = routes.slice(routes.indexOf("async function resolveSimpleSwapReference("),
    routes.indexOf("async function resolveOrderbookPrice("));
  assert.match(reference, /undefined, true/);
});
test("structurally valid execution candles are not discarded as statistical outliers", async () => {
  const chart = await readFile(new URL("../../bsv-dex/src/components/trading/Chart.tsx", import.meta.url), "utf8");
  const sanitization = chart.slice(chart.indexOf("const sanitizedCandles = useMemo"),
    chart.indexOf("const displayCandles = useMemo"));
  assert.doesNotMatch(sanitization, /median|filtered\.length|median \/ 25/);
  assert.match(sanitization, /return valid/);
  assert.match(sanitization, /c.high >= Math.max\(c.open, c.close\)/);
});
