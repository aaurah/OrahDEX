import test from "node:test";
import assert from "node:assert/strict";
import {
  unambiguousCatalogSymbols,
  compareMarketSymbol,
  singleQueryString,
} from "../src/lib/catalogIdentity.mjs";

test("same-symbol distinct contracts are quarantined, never collapsed", () => {
  const rows = [
    // Two different contracts, same symbol, same chain -> ambiguous
    { symbol: "PEPE", chain_id: 1, address: "0xAAA" },
    { symbol: "PEPE", chain_id: 1, address: "0xBBB" },
    // Same symbol across chains -> ambiguous
    { symbol: "USDT", chain_id: 1, address: "0x111" },
    { symbol: "USDT", chain_id: 56, address: "0x222" },
    // Single identity -> seeds with contract identity attached
    { symbol: "A8", chain_id: 1, address: "0xCCC" },
    // Duplicate row of same identity -> still unambiguous
    { symbol: "A8", chain_id: 1, address: "0xccc" },
    // Junk rows ignored
    { symbol: "", chain_id: 1, address: "0xDDD" },
    { symbol: "NOPE", chain_id: 0, address: "0xEEE" },
    { symbol: "NOPE2", chain_id: 1, address: "" },
  ];
  assert.deepEqual(unambiguousCatalogSymbols(rows), [
    { symbol: "A8", chainId: 1, address: "0xccc" },
  ]);
});

test("pagination ordering is a total order via symbol tie-breaker", () => {
  const rows = [{ symbol: "B/USDT" }, { symbol: "A/USDT" }, { symbol: "C/USDT" }];
  const sorted = [...rows].sort(compareMarketSymbol).map(r => r.symbol);
  assert.deepEqual(sorted, ["A/USDT", "B/USDT", "C/USDT"]);
  // Deterministic regardless of input order (no duplicate/vanish across pages)
  const reversed = [...rows].reverse().sort(compareMarketSymbol).map(r => r.symbol);
  assert.deepEqual(reversed, sorted);
});

test("duplicate/structured query params are rejected, not coerced", () => {
  assert.deepEqual(singleQueryString(undefined), { ok: true, value: undefined });
  assert.deepEqual(singleQueryString("ETH"), { ok: true, value: "ETH" });
  // ?underlying=ETH&underlying=BTC  -> array
  assert.equal(singleQueryString(["ETH", "BTC"]).ok, false);
  // ?underlying[$ne]=x -> object
  assert.equal(singleQueryString({ $ne: "x" }).ok, false);
  assert.equal(singleQueryString(42).ok, false);
  assert.equal(singleQueryString(null).ok, false);
});
