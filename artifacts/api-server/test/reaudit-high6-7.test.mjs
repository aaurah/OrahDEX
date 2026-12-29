import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { catalogPairCandidates } from "../src/lib/catalogUsdSync.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const priceUpdater = read("../src/lib/priceUpdater.ts");
const markets = read("../src/routes/markets.ts");
const swap = read("../src/routes/swap.ts");
const mock = read("../src/lib/mockData.ts");
const readiness = read("../src/routes/tradingReadiness.ts");
const migration = read("../../../lib/db/drizzle/0010_market_price_provenance.sql");

test("H6 nominal/simulated prices never write DB or Genesis", () => {
  assert.match(priceUpdater, /if \(!isObservedFresh\(data\)\) continue/);
  assert.doesNotMatch(priceUpdater, /Inject simulated change/);
  assert.doesNotMatch(priceUpdater, /usd_24h_vol: usd \* 500_000/);
  assert.match(priceUpdater, /price_observed/);
  assert.match(priceUpdater, /Genesis VAMM never tracks nominal/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS price_observed/);
  assert.doesNotMatch(migration, /DROP|DELETE/i);
});

test("H6 swap DB reference requires observed provenance", () => {
  assert.match(swap, /mkt\?\.priceObserved === true/);
  assert.doesNotMatch(swap, /source: "markets-db", stale: false, ageMs, nominal: false, observed: true,\s*\n\s*observedAt: new Date\(mkt!\.updatedAt\)/);
});

test("H6 ticker fabricates no bid/ask/funding/OI/high/low", () => {
  assert.match(mock, /bidPrice: null/);
  assert.match(mock, /fundingRate: null/);
  assert.match(mock, /openInterest: null/);
  assert.doesNotMatch(markets, /lastPrice \* 1\.02/);
});

test("H7 catalog overlay nativeTrading only pinned spot, closed venue no routing", () => {
  assert.match(markets, /nativeTrading: type === "spot" && real\?\.pinned === true/);
  assert.match(markets, /nativeTrading: m\.type === "spot" && m\.pinned === true/);
  assert.doesNotMatch(markets, /nativeTrading: type === "spot" \|\| type === "futures"/);
});

test("H7 quote leg exact identity when unambiguous, null when ambiguous", () => {
  const coins = [
    { assetId: "a8-eth", symbol: "A8", network: "ETH" },
    { assetId: "usdt-eth", symbol: "USDT", network: "ETH" },
    { assetId: "usdt-bsc", symbol: "USDT", network: "BSC" },
    { assetId: "eth-eth", symbol: "ETH", network: "ETH" },
  ];
  const pairs = catalogPairCandidates(coins, ["USDT", "ETH"]);
  assert.equal(pairs.find(p => p.quoteSymbol === "USDT").quoteAssetId, "usdt-eth");
  assert.equal(pairs.find(p => p.quoteSymbol === "ETH").quoteAssetId, "eth-eth");
  const ambiguous = catalogPairCandidates([
    { assetId: "x-sol", symbol: "X", network: "SOL" },
    { assetId: "usdt-eth", symbol: "USDT", network: "ETH" },
    { assetId: "usdt-bsc", symbol: "USDT", network: "BSC" },
  ], ["USDT"]);
  assert.equal(ambiguous[0].quoteAssetId, null);
  assert.equal(ambiguous[0].executable, false);
});

test("dust readiness agrees with book", () => {
  assert.match(readiness, /isMatchableQuantity\(order\.remainingQuantity\)/);
});
