import { test } from "node:test";
import assert from "node:assert/strict";
import { toCompactMarket } from "../src/lib/compactMarket.mjs";

const full = {
  symbol: "A8/ETH", baseAsset: "A8", quoteAsset: "ETH",
  lastPrice: 1.229542138893667e-6, priceChange24h: 0,
  priceChangePercent24h: 6.281234567, volume24h: 1247340533.571,
  high24h: 2.08e-6, low24h: 2.08e-6, status: "active", type: "simpleswap",
  enabled: true, pinned: false, minOrderSize: 1e-8, maxOrderSize: 1000000,
  tickSize: 0.01, makerFee: 0.001, takerFee: 0.001,
};

test("compact market keeps list fields, drops trading-config fields", () => {
  const c = toCompactMarket(full);
  assert.equal(c.symbol, "A8/ETH");
  assert.equal(c.lastPrice, Number(full.lastPrice.toPrecision(10)));
  assert.equal(c.type, "simpleswap");
  for (const k of ["makerFee","takerFee","tickSize","minOrderSize","maxOrderSize","status","enabled","pinned","priceChange24h"])
    assert.equal(k in c, false, k);
  // Provenance/readiness fields are mandatory (MKT-02/04); payload is
  // bounded server-side to <=500 rows instead of by stripping truth.
  assert.ok(JSON.stringify(c).length < JSON.stringify(full).length);
  assert.equal(c.priceObserved, false);
  assert.equal(c.priceReferenceOnly, true);
  assert.equal(c.executionReady, false);
});

test("compact market rounds percent/volume, keeps marketCap only when present", () => {
  const c = toCompactMarket(full);
  assert.equal(c.priceChangePercent24h, 6.2812);
  assert.equal(c.volume24h, 1247340533.57);
  assert.equal("marketCap" in c, false);
  assert.equal(toCompactMarket({ ...full, marketCap: 5 }).marketCap, 5);
});
