import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { planExecutionCappedFill } from "../src/lib/spotTradingFlags.mjs";

const ordersSource = await readFile(
  new URL("../src/routes/orders.ts", import.meta.url), "utf8",
);

const walletA = "0x" + "a".repeat(40);
const walletB = "0x" + "b".repeat(40);
// R30 T1 full code-pinned envelope + independent relayer.
const env = {
  SPOT_MAX_ORDER_NOTIONAL: "0.01",
  SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05",
  SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05",
  SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
  SPOT_TRADING_USER_ALLOWLIST: `${walletA},${walletB}`,
};
const pilotOptions = { relayerAddresses: ["0x" + "9".repeat(40)] };
const party = (walletAddress, aggregatePriorNotional) => ({
  walletAddress, priorExecutedNotional: "0", aggregatePriorNotional,
});

test("R26-9 in-flight aggregate prior counts: colluding pair cannot exceed 0.05", () => {
  // Prior in-flight/recorded exposure 0.045 + this 0.01 fill would exceed
  // the 0.05 aggregate; the planner must cap the fill to the 0.005
  // headroom (escrow path then skips rather than settling a re-priced
  // partial).
  const plan = planExecutionCappedFill({
    symbol: "A8/ETH",
    systemAggregatePriorNotional: "0.045",
    parties: [party(walletA, "0.045"), party(walletB, "0.045")],
    fillQuantity: "10000", fillPrice: "0.000001",
  }, env, pilotOptions);
  assert.equal(plan.allowed, true);
  assert.equal(plan.capped, true);
  assert.equal(plan.headroomNotional, "0.005");
});

test("R26-9 unknown prior quarantines only its wallet; known parties still match", () => {
  const blocked = planExecutionCappedFill({
    symbol: "A8/ETH",
    systemAggregatePriorNotional: "0.01",
    parties: [party(walletA, "unknown"), party(walletB, "0.01")],
    fillQuantity: "1000", fillPrice: "0.000001",
  }, env, pilotOptions);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, "SPOT_AGGREGATE_PRIOR_UNKNOWN");

  // Same system state, known priors for the allowlisted pair: matching
  // is not poisoned by the other wallet's unknown prior.
  const ok = planExecutionCappedFill({
    symbol: "A8/ETH",
    systemAggregatePriorNotional: "0.01",
    parties: [party(walletA, "0.01"), party(walletB, "0.01")],
    fillQuantity: "1000", fillPrice: "0.000001",
  }, env, pilotOptions);
  assert.equal(ok.allowed, true);
  assert.equal(ok.capped, false);
});

test("R26-2 exposure lock is taken after auth/funding, not as route middleware", () => {
  assert.ok(!ordersSource.includes('router.post("/orders", orderExposureLock'));
  const handler = ordersSource.slice(ordersSource.indexOf('router.post("/orders", async'));
  const authAt = handler.indexOf("verifyEvmSignature(body.walletAddress, authMsg, evmSig)");
  const fundingAt = handler.indexOf("verifyEvmOrderLock({");
  const lockAt = handler.indexOf("acquireOrderExposureLock()");
  const insertAt = handler.indexOf("insertOrderThenRecordNonce(");
  assert.ok(authAt > 0 && fundingAt > authAt && lockAt > fundingAt && insertAt > lockAt);
  // Busy fails closed with a truthful retry message; release in finally.
  assert.ok(handler.includes('code: "ORDERBOOK_MATCHING_BUSY"'));
  assert.ok(handler.includes("await releaseExposureLock()"));
});

test("R26-9 aggregate SQL counts in-flight rows and scopes unknown per wallet", () => {
  assert.ok(ordersSource.includes("status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5"));
  assert.ok(ordersSource.includes("COALESCE(total, filled_quantity * price)"));
  // ER-R01: NULL-total sell/in-flight rows are unknown, scoped per wallet.
  assert.ok(ordersSource.includes("side = 'sell'"));
  assert.ok(ordersSource.includes("LOWER(wallet_address) = LOWER($1)"));
  assert.ok(ordersSource.includes("LOWER(wallet_address) = LOWER($2)"));
  assert.ok(!ordersSource.includes("total IS NULL AND price IS NULL"));
  // No global unknown poison remains.
  assert.ok(!ordersSource.includes('COUNT(*) FILTER (WHERE total IS NULL)::text AS unknown'));
});

test("R26-9 cancel paths never flip in-flight settlement rows", () => {
  const cancellable = "status IN ('open', 'partial', 'cancelled', 'recovery_quarantined')";
  assert.equal(ordersSource.split(cancellable).length - 1, 2);
  assert.ok(!ordersSource.includes("'pending', 'processing', 'partial', 'cancelled', 'filled'"));
});

test("R26-9 recovered partial fill records conservative total and activation warns", () => {
  assert.ok(!ordersSource.includes(": null;\n      const symbol = `${baseSymbol}/${quoteSymbol}`;"));
  assert.ok(ordersSource.includes('mulDiv(originalRaw - remainingRaw, priceRaw, 1_000_000_000_000_000_000n, "ceil")'));
  assert.ok(ordersSource.includes("already partially filled on-chain"));
  assert.ok(ordersSource.includes("priorExecutedNotional: total"));
});
