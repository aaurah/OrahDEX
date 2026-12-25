import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { parseSpotLimitConfig, spotPilotDecision, evaluateOrderLimits } from "../src/lib/spotTradingFlags.mjs";

const OWNER = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";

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
  assert.equal(env.SPOT_TRADING_USER_ALLOWLIST, OWNER);
  const config = parseSpotLimitConfig(env);
  assert.equal(config.error, null);
  assert.equal(config.maxOrderNotional, "0.01");
  assert.equal(config.maxWalletAggregateNotional, "0.05");
  assert.equal(config.maxSystemAggregateNotional, "0.05");
  assert.deepEqual(config.pairAllowlist, ["A8/ETH"]);
  assert.deepEqual(config.userAllowlist, [OWNER.toLowerCase()]);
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
  const singleWalletDecision = spotPilotDecision(env);
  assert.equal(singleWalletDecision.allowed, true);
  assert.equal(singleWalletDecision.counterpartyWarning.code, "SPOT_PILOT_COUNTERPARTIES_REQUIRED");
  assert.equal(singleWalletDecision.counterpartyWarning.error.includes("fills cannot settle"), true);
  assert.equal(spotPilotDecision({
    ...env,
    SPOT_TRADING_USER_ALLOWLIST: `${OWNER},0x${"2".repeat(40)}`,
  }).allowed, true);
  const order = { symbol: "A8/ETH", walletAddress: OWNER, quantity: "100", price: "0.00001" };
  assert.equal(evaluateOrderLimits(order, env).allowed, true);
  // Over the 0.01 ETH cap, wrong pair, and wrong wallet all refuse.
  assert.equal(evaluateOrderLimits({ ...order, quantity: "2000" }, env).allowed, false);
  assert.equal(evaluateOrderLimits({ ...order, symbol: "ETH/USDT" }, env).allowed, false);
  assert.equal(
    evaluateOrderLimits({ ...order, walletAddress: "0x" + "2".repeat(40) }, env).allowed,
    false,
  );
});
