import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { parseSpotLimitConfig, spotPilotDecision, evaluateOrderLimits } from "../src/lib/spotTradingFlags.mjs";

const OWNER = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
// Named second wallet in the controlled two-wallet pilot
// (not public trading or organic liquidity).
const SECOND = "0x1b6eE849f0336c6891f3Be11b90eb3C7d778781A";
// R30 T1: an independent relayer wallet, disjoint from both traders.
const RELAYER = "0x" + "9".repeat(40);
const pilotOptions = { relayerAddresses: [RELAYER] };

// Section-aware .replit parser: [userenv.shared] is the base envelope,
// [userenv.production] overrides it in production only. Same-name
// Replit secrets do NOT override [userenv.shared] values (verified
// live 2026-12-24), so pilot flags must be committed here.
async function committedSections() {
  const text = await readFile(new URL("../../../.replit", import.meta.url), "utf8");
  const sections = { shared: {}, production: {} };
  let current = null;
  for (const line of text.split("\n")) {
    const header = line.match(/^\[userenv\.(shared|production)\]$/);
    if (header) { current = header[1]; continue; }
    if (line.startsWith("[")) { current = null; continue; }
    if (!current) continue;
    const m = line.match(/^([A-Z0-9_]+) = "([^"]*)"$/);
    if (m) sections[current][m[1]] = m[2];
  }
  return sections;
}

test("shared/dev pilot config: flags off, kill switch on, envelope exact", async () => {
  const { shared: env } = await committedSections();
  for (const name of [
    "TRADING_ENABLED", "EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED",
    "EVM_ORDERBOOK_ESCROW_ENABLED", "EVM_ORDERBOOK_MATCHING_ENABLED",
    "DEPOSIT_CREDITING_ENABLED", "WITHDRAWALS_ENABLED",
  ]) assert.equal(env[name], "false", name);
  assert.equal(env.TRADING_KILL_SWITCH, "true");
  assert.equal(env.SPOT_TRADING_PAIR_ALLOWLIST, "A8/ETH");
  assert.equal(env.SPOT_TRADING_USER_ALLOWLIST, `${OWNER},${SECOND}`);
  const config = parseSpotLimitConfig(env);
  assert.equal(config.error, null);
  assert.equal(config.maxOrderNotional, "0.01");
  assert.equal(config.maxWalletAggregateNotional, "0.05");
  assert.equal(config.maxSystemAggregateNotional, "0.05");
  assert.deepEqual(config.pairAllowlist, ["A8/ETH"]);
  assert.deepEqual(config.userAllowlist, [OWNER.toLowerCase(), SECOND.toLowerCase()]);
  // Shared/development as committed must refuse the pilot.
  assert.equal(spotPilotDecision(env).allowed, false);
});

test("production overrides enable pilot only, envelope unchanged", async () => {
  const { shared, production } = await committedSections();
  // Exactly the five enable flips, nothing else overridden.
  assert.deepEqual(Object.keys(production).sort(), [
    "EVM_ORDERBOOK_ESCROW_ENABLED",
    "EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED",
    "EVM_ORDERBOOK_MATCHING_ENABLED",
    "TRADING_ENABLED",
    "TRADING_KILL_SWITCH",
  ]);
  for (const name of [
    "TRADING_ENABLED", "EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED",
    "EVM_ORDERBOOK_ESCROW_ENABLED", "EVM_ORDERBOOK_MATCHING_ENABLED",
  ]) assert.equal(production[name], "true", name);
  assert.equal(production.TRADING_KILL_SWITCH, "false");
  const env = { ...shared, ...production };
  // Deposits/withdrawals stay off in production too.
  assert.equal(env.DEPOSIT_CREDITING_ENABLED, "false");
  assert.equal(env.WITHDRAWALS_ENABLED, "false");
  const twoWalletDecision = spotPilotDecision(env, pilotOptions);
  assert.equal(twoWalletDecision.allowed, true);
  // Owner + named second wallet: distinct counterparties exist, so
  // the single-wallet counterparty warning is gone.
  assert.equal(twoWalletDecision.counterpartyWarning, null);
  const order = { symbol: "A8/ETH", walletAddress: OWNER, quantity: "100", price: "0.00001" };
  assert.equal(evaluateOrderLimits(order, env, pilotOptions).allowed, true);
  // Second wallet allowed at the same 0.01 cap, refused over it and
  // on any other pair.
  assert.equal(evaluateOrderLimits({ ...order, walletAddress: SECOND }, env, pilotOptions).allowed, true);
  assert.equal(
    evaluateOrderLimits({ ...order, walletAddress: SECOND, quantity: "2000" }, env, pilotOptions).allowed,
    false,
  );
  assert.equal(
    evaluateOrderLimits({ ...order, walletAddress: SECOND, symbol: "ETH/USDT" }, env, pilotOptions).allowed,
    false,
  );
  // Over the 0.01 ETH cap, wrong pair, and wrong wallet all refuse.
  assert.equal(evaluateOrderLimits({ ...order, quantity: "2000" }, env, pilotOptions).allowed, false);
  assert.equal(evaluateOrderLimits({ ...order, symbol: "ETH/USDT" }, env, pilotOptions).allowed, false);
  assert.equal(
    evaluateOrderLimits({ ...order, walletAddress: "0x" + "2".repeat(40) }, env, pilotOptions).allowed,
    false,
  );
  // R30 T1: the committed production envelope is placeable only with a
  // proven independent relayer. Unknown relayer, or the second trader
  // wallet doubling as relayer, fails closed.
  assert.equal(spotPilotDecision(env).code, "SPOT_PILOT_RELAYER_UNKNOWN");
  assert.equal(
    spotPilotDecision(env, { relayerAddresses: [SECOND] }).code,
    "SPOT_PILOT_RELAYER_IS_TRADER",
  );
});
