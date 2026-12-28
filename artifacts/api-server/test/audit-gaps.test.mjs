import test from "node:test";
import assert from "node:assert/strict";
import { buildIdentity, catalogStats, evaluateAggregateHeadroom } from "../src/lib/auditGaps.mjs";
import { spotReadinessStatus } from "../src/lib/spotTradingFlags.mjs";

test("build identity echoes only validated commit, warns when unset", () => {
  assert.equal(buildIdentity({ BUILD_COMMIT_SHA: "8AFFBA18317D" }).commit, "8affba18317d");
  assert.equal(buildIdentity({ BUILD_COMMIT_SHA: "not-a-sha;secret" }).configured, false);
  assert.match(buildIdentity({}).warning, /BUILD_COMMIT_SHA/);
});

test("catalog zero is unavailable with reason, never executable pairs", () => {
  const empty = catalogStats({ coins: 0, pairs: 0, running: false });
  assert.equal(empty.available, false);
  assert.equal(empty.reason, "catalog_empty_never_synced");
  assert.equal(empty.executableOrderbookPairs, null);
  assert.equal(catalogStats({ coins: 0, pairs: 0, lastSyncError: "LE /v2/coins 503" }).reason, "catalog_sync_failed");
  const ok = catalogStats({ coins: 10, pairs: 90, lastSyncAt: Date.now() });
  assert.equal(ok.available, true);
  assert.equal(ok.providerCatalogPairs, 90);
  assert.equal(ok.source, "simpleswap");
  const stale = catalogStats({ coins: 10, pairs: 90, lastSyncAt: Date.now() - 8 * 3600_000, stale: true, ageMs: 8 * 3600_000 });
  assert.equal(stale.available, false);
  assert.equal(stale.reason, "catalog_stale");
  assert.equal(catalogStats({ coins: 10, pairs: 90 }).available, false); // unknown age != fresh
});

test("aggregate: legacy recovered row valued filled*price, reliable", () => {
  const r = evaluateAggregateHeadroom([
    { symbol: "A8/ETH", walletAddress: "0xAAA", total: null, filledQuantity: "375", price: "0.00000105", status: "filled", id: "evm-recovered:x" },
  ], { quoteAsset: "ETH", systemCap: "0.05", walletCap: "0.05", walletAddress: "0xaaa" });
  assert.equal(r.system.reliable, true);
  assert.equal(r.wallet.reliable, true);
  assert.equal(r.system.used, "0.00039375");
});

test("aggregate: unknown row (no total, no price) fails closed system+wallet", () => {
  const r = evaluateAggregateHeadroom([
    { symbol: "A8/ETH", walletAddress: "0xAAA", total: null, filledQuantity: "10", price: null, status: "filled" },
    { symbol: "A8/ETH", walletAddress: "0xBBB", total: "0.01", filledQuantity: "1", price: "0.01", status: "filled" },
  ], { quoteAsset: "ETH", systemCap: "0.05", walletCap: "0.05", walletAddress: "0xBBB" });
  assert.equal(r.system.reliable, false);
  assert.equal(r.system.headroom, null);
  assert.equal(r.system.unknownCount, 1);
  // Other wallet's unknown does not poison this wallet scope.
  assert.equal(r.wallet.reliable, true);
});

test("aggregate: in-flight settlement counts, concurrent rows sum, no wallet supplied unreliable", () => {
  const rows = Array.from({ length: 5 }, () => ({
    symbol: "A8/ETH", walletAddress: "0xAAA", total: "0.01",
    filledQuantity: "0", price: "0.01", status: "settlement_pending",
  }));
  const r = evaluateAggregateHeadroom(rows, { quoteAsset: "ETH", systemCap: "0.05", walletCap: "0.05" });
  assert.equal(r.system.used, "0.05");
  assert.equal(r.system.headroom, "0");
  assert.equal(r.wallet.reliable, false);
  assert.equal(r.wallet.reason, "wallet_not_supplied");
});

test("kill switch unset warns explicit, false/true explicit no warning", () => {
  const unset = spotReadinessStatus({}).killSwitch;
  assert.equal(unset.active, false);
  assert.equal(unset.explicit, false);
  assert.match(unset.warning, /unset/);
  assert.equal(spotReadinessStatus({ TRADING_KILL_SWITCH: "false" }).killSwitch.warning, null);
  assert.equal(spotReadinessStatus({ TRADING_KILL_SWITCH: "true" }).killSwitch.active, true);
});
