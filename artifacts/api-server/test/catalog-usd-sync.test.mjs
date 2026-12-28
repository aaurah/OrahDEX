import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeSimpleSwapCurrency, catalogPairs, catalogStaleness,
  stableUsdPrice, pickUsdPrice, withTimeout, CATALOG_SOURCE,
} from "../src/lib/catalogUsdSync.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("SimpleSwap catalog normalization binds symbol+network, no LE shape", () => {
  assert.deepEqual(
    (({ symbol, network }) => ({ symbol, network }))(normalizeSimpleSwapCurrency(
      { symbol: "usdterc20", name: "Tether", network: null, image: null, hasExtraId: false })),
    { symbol: "USDT", network: "ERC20" });
  assert.equal(normalizeSimpleSwapCurrency({ symbol: "eth", name: "Ethereum" }).symbol, "ETH");
  assert.equal(normalizeSimpleSwapCurrency({ symbol: "fooerc20", name: "Foo" }).symbol, "FOO");
  assert.equal(normalizeSimpleSwapCurrency({ symbol: "", name: "x" }), null);
  assert.equal(CATALOG_SOURCE, "simpleswap");
});

test("catalog pairs are major-quote quotable pairs, bounded, no self pairs", () => {
  const pairs = catalogPairs(["ETH", "USDT", "FOO", "ETH"]);
  assert.ok(pairs.some(([b, q]) => b === "ETH" && q === "USDT"));
  assert.ok(pairs.some(([b, q]) => b === "FOO" && q === "ETH"));
  assert.ok(!pairs.some(([b, q]) => b === q));
  assert.ok(pairs.length <= 3 * 22);
});

test("catalog staleness: unknown age and >7h are stale", () => {
  const now = 1_800_000_000_000;
  assert.equal(catalogStaleness(null, now).stale, true);
  assert.equal(catalogStaleness(now - 3600_000, now).stale, false);
  assert.equal(catalogStaleness(now - 8 * 3600_000, now).reason, "catalog_stale");
});

test("USD reference: stablecoin is 1 (USDT->USDT regression), fresh beats stale", () => {
  assert.equal(stableUsdPrice("USDT"), 1);
  const nominal = pickUsdPrice("USDT", []);
  assert.equal(nominal.price, 1); assert.equal(nominal.nominal, true); assert.equal(nominal.stale, true);
  const now = Date.now();
  const hit = pickUsdPrice("ETH", [
    { source: "old", prices: { ETH: 100 }, asOf: now - 3 * 3600_000 },
    { source: "gate/coingecko", prices: { ETH: { usd: 3000 } }, asOf: now },
  ], { now });
  assert.equal(hit.price, 3000);
  assert.equal(hit.stale, false);
  assert.equal(pickUsdPrice("ETH", [
    { source: "old", prices: { ETH: 100 }, asOf: now - 3 * 3600_000 },
  ], { now }), null);
  assert.equal(pickUsdPrice("NOPE", [{ source: "x", prices: {}, asOf: now }], { now }), null);
});

test("withTimeout rejects hung work instead of holding the quote open", async () => {
  await assert.rejects(
    withTimeout(new Promise(() => {}), 20, "USD reference"),
    /USD reference timed out after 20ms/);
  assert.equal(await withTimeout(Promise.resolve(7), 1000), 7);
});

test("catalog/USD paths no longer call LetsExchange", () => {
  for (const rel of [
    "../src/lib/catalogSync.ts",
    "../src/routes/catalog.ts",
    "../src/routes/swap.ts",
    "../src/routes/externalSwap.ts",
  ]) {
    const src = read(rel);
    assert.ok(!src.includes("lePriceCache"), `${rel} still imports LE price cache`);
    assert.ok(!src.includes("leRequest("), `${rel} still calls LE catalog`);
  }
  const updater = read("../src/lib/priceUpdater.ts");
  assert.ok(!updater.includes("warmLEPriceCache()"), "LE warm-up still runs");
  assert.ok(!updater.includes('"le-coin-sync"'), "dead LE sync job still scheduled");
  assert.ok(updater.includes('"ss-catalog-sync"'));
  const swap = read("../src/routes/swap.ts");
  assert.ok(swap.includes("data-api.binance.vision"), "Binance mirror USD reference missing");
  assert.ok(swap.includes("usdReference"), "multi-quote must report reference source/staleness");
});
