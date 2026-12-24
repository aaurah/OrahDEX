import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { parseSpotLimitConfig, spotPilotDecision, evaluateOrderLimits } from "../src/lib/spotTradingFlags.mjs";

const OWNER = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";

async function committedEnv() {
  const text = await readFile(new URL("../../../.replit", import.meta.url), "utf8");
  const env = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z0-9_]+) = "([^"]*)"$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

test("committed pilot config: flags off, kill switch on, envelope exact", async () => {
  const env = await committedEnv();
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
  // As committed, the pilot must refuse.
  assert.equal(spotPilotDecision(env).allowed, false);
});

test("simulated enable admits only owner A8/ETH inside caps", async () => {
  const env = {
    ...(await committedEnv()),
    TRADING_ENABLED: "true",
    TRADING_KILL_SWITCH: "false",
    EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
  };
  assert.equal(spotPilotDecision(env).allowed, true);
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
