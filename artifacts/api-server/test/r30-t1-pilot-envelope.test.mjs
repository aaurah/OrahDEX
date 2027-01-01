import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { privateKeyToAccount } from "viem/accounts";
import {
  spotPilotDecision,
  pilotReadinessEligibility,
  evaluateOrderLimits,
  planExecutionCappedFill,
  spotReadinessStatus,
  spotPilotEnvelopeViolation,
  parseSpotLimitConfig,
  SPOT_PILOT_ENVELOPE,
} from "../src/lib/spotTradingFlags.mjs";

// R30 T1: code-pinned pilot envelope (A8/ETH, 0.01/0.05, <=2 traders)
// and relayer != trader, enforced identically at readiness, admission,
// matcher and settlement layers. Env may only narrow or disable.

const TRADER_A = "0x" + "a".repeat(40);
const TRADER_B = "0x" + "b".repeat(40);
const THIRD = "0x" + "c".repeat(40);
const RELAYER = "0x" + "9".repeat(40);
const OPTIONS = { relayerAddresses: [RELAYER] };

const PILOT = {
  TRADING_ENABLED: "true",
  TRADING_KILL_SWITCH: "false",
  EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
  DEPOSIT_CREDITING_ENABLED: "false",
  WITHDRAWALS_ENABLED: "false",
  SPOT_MAX_ORDER_NOTIONAL: "0.01",
  SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05",
  SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05",
  SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
  SPOT_TRADING_USER_ALLOWLIST: `${TRADER_A},${TRADER_B}`,
};

const ORDER = { symbol: "A8/ETH", walletAddress: TRADER_A, quantity: "1000", price: "0.00001" };
const FILL = {
  symbol: "A8/ETH",
  systemAggregatePriorNotional: "0",
  parties: [
    { walletAddress: TRADER_A, priorExecutedNotional: "0", aggregatePriorNotional: "0" },
    { walletAddress: TRADER_B, priorExecutedNotional: "0", aggregatePriorNotional: "0" },
  ],
  fillQuantity: "1000",
  fillPrice: "0.00001",
};

/** Every layer must refuse: decision, eligibility, admission, matcher. */
function assertRefusedEverywhere(env, options) {
  const decision = spotPilotDecision(env, options);
  assert.equal(decision.allowed, false, JSON.stringify(env));
  const eligibility = pilotReadinessEligibility(
    { symbol: "A8/ETH", walletAddress: TRADER_A }, env, options,
  );
  assert.equal(eligibility.pilotAllowed, false, JSON.stringify(env));
  assert.equal(eligibility.pairAllowed, false, JSON.stringify(env));
  const admission = evaluateOrderLimits(ORDER, env, options);
  assert.equal(admission.allowed, false, JSON.stringify(env));
  const plan = planExecutionCappedFill(FILL, env, options);
  assert.equal(plan.allowed, false, JSON.stringify(env));
  assert.equal(plan.maxFillQuantity, "0", JSON.stringify(env));
  return { decision, eligibility, admission, plan };
}

test("T1 envelope constants are the approved pilot maximum", () => {
  assert.deepEqual({ ...SPOT_PILOT_ENVELOPE }, {
    pair: "A8/ETH",
    maxOrderNotional: "0.01",
    maxWalletAggregateNotional: "0.05",
    maxSystemAggregateNotional: "0.05",
    maxTraderWallets: 2,
  });
  assert.equal(spotPilotEnvelopeViolation(parseSpotLimitConfig(PILOT)), null);
});

test("T1 legitimate pilot shape is admitted at every layer", () => {
  const decision = spotPilotDecision(PILOT, OPTIONS);
  assert.equal(decision.allowed, true);
  assert.equal(decision.counterpartyWarning, null);
  assert.deepEqual(
    pilotReadinessEligibility({ symbol: "A8/ETH", walletAddress: TRADER_A }, PILOT, OPTIONS),
    {
      pilotAllowed: true, pairAllowed: true, walletAllowed: true,
      code: null, error: null, counterpartyWarning: null,
    },
  );
  assert.equal(evaluateOrderLimits(ORDER, PILOT, OPTIONS).allowed, true);
  assert.equal(evaluateOrderLimits({ ...ORDER, walletAddress: TRADER_B }, PILOT, OPTIONS).allowed, true);
  const plan = planExecutionCappedFill(FILL, PILOT, OPTIONS);
  assert.equal(plan.allowed, true);
  assert.equal(plan.capped, false);
  assert.equal(spotReadinessStatus(PILOT, OPTIONS).execution.relayer.broadcastAllowed, true);
});

test("T1 env may narrow: lower caps and one wallet stay admitted", () => {
  const narrowed = {
    ...PILOT,
    SPOT_MAX_ORDER_NOTIONAL: "0.005",
    SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.01",
    SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.02",
    SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "A8/ETH=0.002",
    SPOT_PER_USER_MAX_ORDER_NOTIONAL: `${TRADER_A}=0.001`,
    SPOT_TRADING_USER_ALLOWLIST: TRADER_A,
  };
  const decision = spotPilotDecision(narrowed, OPTIONS);
  assert.equal(decision.allowed, true);
  // One trader: admitted, but fills cannot settle (self-match ban).
  assert.equal(decision.counterpartyWarning.code, "SPOT_PILOT_COUNTERPARTIES_REQUIRED");
  assert.equal(
    evaluateOrderLimits({ ...ORDER, quantity: "100" }, narrowed, OPTIONS).allowed,
    true,
  );
  // The narrowed per-user cap binds admission.
  assert.equal(evaluateOrderLimits(ORDER, narrowed, OPTIONS).allowed, false);
});

test("T1 duplicate/case/whitespace wallet variants normalise, never widen", () => {
  const variants = {
    ...PILOT,
    SPOT_TRADING_USER_ALLOWLIST:
      ` ${TRADER_A.toUpperCase().replace("0X", "0x")} , ${TRADER_A} ,${TRADER_B.toUpperCase().replace("0X", "0x")} `,
    SPOT_TRADING_PAIR_ALLOWLIST: " a8-eth ",
  };
  assert.equal(spotPilotDecision(variants, OPTIONS).allowed, true);
  assert.equal(evaluateOrderLimits(ORDER, variants, OPTIONS).allowed, true);
  // The same wallet listed twice is one trader, not two counterparties.
  const duplicated = {
    ...PILOT,
    SPOT_TRADING_USER_ALLOWLIST: `${TRADER_A},${TRADER_A.toUpperCase().replace("0X", "0x")}`,
  };
  const decision = spotPilotDecision(duplicated, OPTIONS);
  assert.equal(decision.allowed, true);
  assert.equal(decision.counterpartyWarning.code, "SPOT_PILOT_COUNTERPARTIES_REQUIRED");
});

test("T1 every env widen attempt fails closed at every layer", () => {
  const widenAttempts = [
    { SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH,BTC/ETH" },
    { SPOT_TRADING_PAIR_ALLOWLIST: "ETH/USDT" },
    { SPOT_TRADING_PAIR_ALLOWLIST: "" },
    { SPOT_MAX_ORDER_NOTIONAL: "0.0100001" },
    { SPOT_MAX_ORDER_NOTIONAL: "50" },
    { SPOT_MAX_ORDER_NOTIONAL: "0" },
    { SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.0500001" },
    { SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "1000" },
    { SPOT_TRADING_USER_ALLOWLIST: `${TRADER_A},${TRADER_B},${THIRD}` },
    { SPOT_TRADING_USER_ALLOWLIST: `${TRADER_A},not-a-wallet` },
    { SPOT_TRADING_USER_ALLOWLIST: "" },
    { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "BTC/ETH=0.001" },
    { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "A8/ETH=0.02" },
    { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "A8/ETH=0" },
    { SPOT_PER_USER_MAX_ORDER_NOTIONAL: `${THIRD}=0.001` },
    { SPOT_PER_USER_MAX_ORDER_NOTIONAL: `${TRADER_A}=0.02` },
    { SPOT_PER_USER_MAX_ORDER_NOTIONAL: `${TRADER_A}=0` },
  ];
  for (const patch of widenAttempts) {
    const { decision, admission, plan } = assertRefusedEverywhere({ ...PILOT, ...patch }, OPTIONS);
    assert.equal(decision.code, "SPOT_PILOT_ENVELOPE_EXCEEDED", JSON.stringify(patch));
    assert.equal(admission.code, "SPOT_PILOT_ENVELOPE_EXCEEDED", JSON.stringify(patch));
    assert.equal(plan.code, "SPOT_PILOT_ENVELOPE_EXCEEDED", JSON.stringify(patch));
  }
  // Missing caps: refused everywhere with the envelope code — never
  // defaulted wide.
  for (const patch of [
    { SPOT_MAX_ORDER_NOTIONAL: undefined },
    { SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: undefined },
    { SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: undefined },
  ]) {
    const { admission, plan } = assertRefusedEverywhere({ ...PILOT, ...patch });
    assert.equal(admission.code, "SPOT_PILOT_ENVELOPE_EXCEEDED", JSON.stringify(patch));
    assert.equal(plan.code, "SPOT_PILOT_ENVELOPE_EXCEEDED", JSON.stringify(patch));
  }
});

test("T1 relayer unknown or malformed fails closed at every layer", () => {
  for (const options of [
    undefined,
    {},
    { relayerAddresses: null },
    { relayerAddresses: [] },
    { relayerAddresses: ["not-an-address"] },
    { relayerAddresses: [RELAYER, "garbage"] },
    { relayerAddresses: RELAYER },
  ]) {
    const { decision, admission, plan } = assertRefusedEverywhere(PILOT, options);
    assert.equal(decision.code, "SPOT_PILOT_RELAYER_UNKNOWN");
    assert.equal(admission.code, "SPOT_PILOT_RELAYER_UNKNOWN");
    assert.equal(plan.code, "SPOT_PILOT_RELAYER_UNKNOWN");
  }
  assert.equal(
    spotReadinessStatus(PILOT).execution.relayer.broadcastAllowed,
    false,
  );
});

test("T1 relayer-as-trader fails closed at every layer, incl. staged", () => {
  for (const options of [
    { relayerAddresses: [TRADER_A] },
    { relayerAddresses: [TRADER_B.toUpperCase().replace("0X", "0x")] },
    // Staged rotation relayer (_NEXT) that is a trader also blocks.
    { relayerAddresses: [RELAYER, TRADER_B] },
    { relayerAddresses: [` ${TRADER_A} `] },
  ]) {
    const { decision, admission, plan } = assertRefusedEverywhere(PILOT, options);
    assert.equal(decision.code, "SPOT_PILOT_RELAYER_IS_TRADER");
    assert.equal(admission.code, "SPOT_PILOT_RELAYER_IS_TRADER");
    assert.equal(plan.code, "SPOT_PILOT_RELAYER_IS_TRADER");
  }
  // A relayer submitting as an order party is refused even though it is
  // not in the trader allowlist.
  const asParty = evaluateOrderLimits(
    { ...ORDER, walletAddress: RELAYER }, PILOT, OPTIONS,
  );
  assert.equal(asParty.allowed, false);
  assert.equal(asParty.code, "SPOT_PILOT_RELAYER_IS_TRADER");
  const fillAsParty = planExecutionCappedFill(
    { ...FILL, parties: [{ ...FILL.parties[0], walletAddress: RELAYER }, FILL.parties[1]] },
    PILOT, OPTIONS,
  );
  assert.equal(fillAsParty.allowed, false);
  assert.equal(fillAsParty.code, "SPOT_PILOT_RELAYER_IS_TRADER");
  assert.equal(
    spotReadinessStatus(PILOT, { relayerAddresses: [TRADER_A] })
      .execution.relayer.broadcastAllowed,
    false,
  );
});

test("T1 relayer address derivation: active + staged, malformed = unknown", async () => {
  const source = await readFile(
    new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8",
  );
  const start = source.indexOf("export function selectActiveRelayerKey");
  const end = source.indexOf("type RelayerPreflightAccount");
  assert.ok(start >= 0 && end > start);
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, privateKeyToAccount, process: { env: {} } });
  const derive = exports.getOrderbookRelayerAddresses;
  assert.equal(typeof derive, "function");
  // Throwaway test keys only (well-known Hardhat-style fixtures).
  const keyA = "0x" + "1".repeat(64);
  const keyB = "0x" + "2".repeat(64);
  const addrA = privateKeyToAccount(keyA).address;
  const addrB = privateKeyToAccount(keyB).address;
  assert.deepEqual([...derive({ EVM_ORDERBOOK_RELAYER_KEY: keyA })], [addrA]);
  assert.deepEqual(
    [...derive({ EVM_ORDERBOOK_RELAYER_KEY: keyA, EVM_ORDERBOOK_RELAYER_KEY_NEXT: keyB })],
    [addrA, addrB],
  );
  // Same key staged: one address, not a duplicate.
  assert.deepEqual(
    [...derive({ EVM_ORDERBOOK_RELAYER_KEY: keyA, EVM_ORDERBOOK_RELAYER_KEY_NEXT: keyA })],
    [addrA],
  );
  assert.equal(derive({}), null);
  assert.equal(derive({ EVM_ORDERBOOK_RELAYER_KEY: "garbage" }), null);
  assert.equal(
    derive({ EVM_ORDERBOOK_RELAYER_KEY: keyA, EVM_ORDERBOOK_RELAYER_KEY_NEXT: "garbage" }),
    null,
  );
});

test("T1 no production caller skips relayer options (sibling guard)", async () => {
  for (const path of [
    "../src/routes/orders.ts",
    "../src/routes/tradingReadiness.ts",
    "../src/lib/evmOrderbookEscrow.ts",
  ]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(source, /spotPilotDecision\(process\.env\)/, path);
    assert.doesNotMatch(source, /evaluateOrderLimits\([^)]*process\.env\)/, path);
    assert.match(source, /getOrderbookRelayerAddresses/, path);
  }
  const escrow = await readFile(
    new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8",
  );
  assert.match(escrow, /relayer_is_trader/);
});
