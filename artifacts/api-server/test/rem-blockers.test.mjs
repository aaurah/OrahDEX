import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  spotPilotDecision, planExecutionCappedFill, parseSpotLimitConfig,
} from "../src/lib/spotTradingFlags.mjs";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const wallet = "0x" + "1".repeat(40);
const wallet2 = "0x" + "2".repeat(40);
const pilot = {
  TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false",
  EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
  SPOT_MAX_ORDER_NOTIONAL: "50",
  SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "200",
  SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "1000",
  SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
  SPOT_TRADING_USER_ALLOWLIST: `${wallet},${wallet2}`,
};

test("R10 pilot requires finite nonzero aggregate caps", () => {
  assert.equal(spotPilotDecision(pilot).allowed, true);
  for (const patch of [
    { SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: undefined },
    { SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: undefined },
    { SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0" },
    { SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "lots" },
  ]) assert.equal(spotPilotDecision({ ...pilot, ...patch }).allowed, false);
  assert.ok(parseSpotLimitConfig({ SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0" }).error);
});

test("R10 aggregate caps bind execution and unknown priors fail closed", () => {
  const base = {
    symbol: "A8/ETH", fillQuantity: "10", fillPrice: "1",
    systemAggregatePriorNotional: "0",
    parties: [
      { walletAddress: wallet, priorExecutedNotional: "0", aggregatePriorNotional: "195" },
      { walletAddress: wallet2, priorExecutedNotional: "0", aggregatePriorNotional: "0" },
    ],
  };
  const capped = planExecutionCappedFill(base, pilot);
  assert.equal(capped.maxFillQuantity, "5"); // wallet aggregate headroom
  const systemCapped = planExecutionCappedFill(
    { ...base, systemAggregatePriorNotional: "998",
      parties: base.parties.map(p => ({ ...p, aggregatePriorNotional: "0" })) }, pilot);
  assert.equal(systemCapped.maxFillQuantity, "2");
  const unknown = planExecutionCappedFill(
    { ...base, parties: [{ walletAddress: wallet, priorExecutedNotional: "0" }] }, pilot);
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.code, "SPOT_AGGREGATE_PRIOR_UNKNOWN");
  const unknownSystem = planExecutionCappedFill(
    { ...base, systemAggregatePriorNotional: undefined }, pilot);
  assert.equal(unknownSystem.allowed, false);
});

test("R04 legacy recovered rows excluded from matcher and claim", () => {
  const orders = read("../src/routes/orders.ts");
  const exclusions = orders.match(/evm-recovered-activated:%/g) ?? [];
  assert.ok(exclusions.length >= 2, "candidate selection + claim exclusion");
  assert.match(orders, /aggregatePriors/);
  assert.match(orders, /context: \{/);
});

test("R05 lightning durable states, refund only on definitive failure", () => {
  const route = read("../src/routes/lightning.ts");
  const client = read("../src/lib/lightningClient.ts");
  for (const state of ["pending", "submitted", "confirmed", "definitively_failed", "needs_reconciliation"])
    assert.ok(route.includes(state), state);
  assert.match(route, /ON CONFLICT \(idempotency_key\) DO NOTHING/);
  assert.ok(route.indexOf("status = 'submitted'") < route.indexOf("sendPayment({ paymentRequest })"));
  assert.match(route, /LIGHTNING_PAYMENT_NEEDS_RECONCILIATION/);
  assert.match(client, /LND_PAYMENT_DEFINITELY_FAILED/);
  // No unconditional refund path remains.
  assert.doesNotMatch(route, /creditAvailable\(/);
});

test("R08 treasury execution obeys kill switch, dry-run stays", () => {
  const sweep = read("../src/lib/treasurySweep.ts");
  const route = read("../src/routes/treasury.ts");
  assert.match(sweep, /!dryRun && spotKillSwitchActive\(process\.env\)/);
  assert.match(sweep, /!AUTO \|\| spotKillSwitchActive\(process\.env\)/);
  assert.match(route, /mode === "execute" && spotKillSwitchActive\(process\.env\)/);
});

test("E01 signer revalidates counterparties and caps; E06 pins mandatory; E08 malformed legacy fails closed", () => {
  const escrow = read("../src/lib/evmOrderbookEscrow.ts");
  assert.match(escrow, /assertSettlementPolicy\(params\); \/\/ before signing/);
  assert.match(escrow, /assertSettlementPolicy\(params\); \/\/ before broadcast preparation/);
  assert.match(escrow, /plan\.capped/);
  assert.match(escrow, /escrow_identity_unpinned/);
  assert.match(escrow, /EVM_ORDERBOOK_ESCROW_OWNER/);
  assert.match(escrow, /Legacy escrow registry contains a malformed address/);
});
