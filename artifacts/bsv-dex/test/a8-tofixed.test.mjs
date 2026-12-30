import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

function load(source) {
  const api = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: api });
  return api;
}
const utils = await readFile(new URL("../src/lib/utils.ts", import.meta.url), "utf8");
const api = load(utils.slice(utils.indexOf("export function formatPrice("), utils.indexOf("export function shortenAddress(")));

// Production-shaped A8/ETH pilot ticker: lastPrice present, empty book,
// volume/change/high/low omitted or null (shape that crashed the page).
const a8Ticker = { symbol: "A8-ETH", lastPrice: 0.0000123, priceChangePercent: null,
  priceChangePercent24h: undefined, highPrice: null, lowPrice: undefined, volume: null };

test("A8 empty-book ticker renders — instead of toFixed crash", () => {
  assert.equal(api.formatPercent(a8Ticker.priceChangePercent), "—");
  assert.equal(api.formatPercent(a8Ticker.priceChangePercent24h), "—");
  assert.equal(api.formatVolume(a8Ticker.volume), "—");
  assert.equal(api.formatPrice(a8Ticker.highPrice), "—");
  assert.equal(api.formatPrice(a8Ticker.lowPrice), "—");
  assert.ok(Number(api.formatPrice(a8Ticker.lastPrice)) > 0);
});

test("undefined/null/NaN/string junk never crash formatters", () => {
  for (const v of [undefined, null, NaN, Infinity, "", "abc", {}, []]) {
    assert.equal(api.formatPercent(v), "—");
    assert.equal(api.formatVolume(v), "—");
    assert.equal(api.formatPrice(v), "—");
    assert.equal(api.formatFixed(v, 3), "—");
  }
});

test("real values unchanged, numeric strings coerced", () => {
  assert.equal(api.formatPercent(1.234), "+1.23%");
  assert.equal(api.formatPercent(-2), "-2.00%");
  assert.equal(api.formatPercent("0.5"), "+0.50%");
  assert.equal(api.formatVolume(1500), "1.50K");
  assert.equal(api.formatVolume(0), "0.00");
  assert.equal(api.formatPrice(0), "0.00");
  assert.equal(api.formatFixed("0.01", 3), "0.010");
  assert.equal(api.formatFixed(0, 4), "0.0000");
});

test("Spot normalises ticker and guards market percent renders", async () => {
  const spot = await readFile(new URL("../src/pages/Spot.tsx", import.meta.url), "utf8");
  assert.match(spot, /toFiniteNumber\(\(apiTicker as any\)\?\.volume\)/);
  assert.doesNotMatch(spot, /priceChangePercent24h\.toFixed/);
  const book = await readFile(new URL("../src/components/trading/OrderBook.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(book, /quantity\.toFixed/);
  const trades = await readFile(new URL("../src/components/trading/RecentTrades.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(trades, /quantity\.toFixed/);
});
