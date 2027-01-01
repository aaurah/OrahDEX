import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  spotGateDecision,
  spotReadinessStatus,
  classifySpotRoute,
  spotReadinessGate,
  providerSwapExecutionDecision,
  pilotReadinessEligibility,
  evaluatePricedPair,
  evaluateOrderLimits,
  WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST,
} from "../src/lib/spotTradingFlags.mjs";

const ALL_ON = {
  TRADING_KILL_SWITCH: "false",
  TRADING_ENABLED: "true",
  DEPOSIT_CREDITING_ENABLED: "true",
  WITHDRAWALS_ENABLED: "true",
};

// R30 T1 code-pinned pilot envelope fixture: A8/ETH, 0.01/0.05 caps,
// two trader wallets, independent relayer.
const PILOT_WALLET = "0x" + "1".repeat(40);
const PILOT_WALLET_2 = "0x" + "2".repeat(40);
const PILOT_ENV = {
  SPOT_MAX_ORDER_NOTIONAL: "0.01",
  SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05",
  SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05",
  SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
  SPOT_TRADING_USER_ALLOWLIST: `${PILOT_WALLET},${PILOT_WALLET_2}`,
};
const PILOT_OPTIONS = { relayerAddresses: ["0x" + "9".repeat(40)] };

function runGate(env, method, path, body) {
  const gate = spotReadinessGate(() => env);
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  let nextCalled = false;
  gate({ method, path, body }, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

test("all three spot flags default OFF and only exact \"true\" enables", () => {
  for (const capability of ["trading", "depositCrediting", "withdrawals"]) {
    assert.equal(spotGateDecision(capability, {}).allowed, false, capability);
    for (const value of ["false", "1", "TRUE", "yes", " true", "true ", ""]) {
      const env = {
        TRADING_ENABLED: value,
        DEPOSIT_CREDITING_ENABLED: value,
        WITHDRAWALS_ENABLED: value,
      };
      assert.equal(spotGateDecision(capability, env).allowed, false, `${capability}=${JSON.stringify(value)}`);
    }
    assert.equal(spotGateDecision(capability, ALL_ON).allowed, true, capability);
  }
  assert.equal(spotGateDecision("trading", { TRADING_KILL_SWITCH: "false" }).code, "SPOT_TRADING_DISABLED");
  assert.equal(spotGateDecision("depositCrediting", { TRADING_KILL_SWITCH: "false" }).code, "DEPOSIT_CREDITING_DISABLED");
  assert.equal(spotGateDecision("withdrawals", { TRADING_KILL_SWITCH: "false" }).code, "WITHDRAWALS_DISABLED");
  // Unknown capability fails closed, never open.
  assert.equal(spotGateDecision("futures", ALL_ON).allowed, false);
});

test("flags are separate: enabling one does not enable the others", () => {
  const env = { TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false" };
  assert.equal(spotGateDecision("trading", env).allowed, true);
  assert.equal(spotGateDecision("depositCrediting", env).allowed, false);
  assert.equal(spotGateDecision("withdrawals", env).allowed, false);
});

test("kill switch blocks all three even when every flag is on", () => {
  const env = { ...ALL_ON, TRADING_KILL_SWITCH: "true" };
  for (const capability of ["trading", "depositCrediting", "withdrawals"]) {
    const d = spotGateDecision(capability, env);
    assert.equal(d.allowed, false, capability);
    assert.equal(d.code, "SPOT_KILL_SWITCH_ACTIVE", capability);
    assert.equal(d.flagEnabled, true, "flag state still reported honestly");
  }
  // A6: ambiguous kill-switch values fail closed as KILLED; only
  // only exactly "false" releases the halt; unset also kills.
  for (const value of ["1", "TRUE", "yes", " true", "true ", "", "0", "off"]) {
    const d = spotGateDecision("trading", { ...ALL_ON, TRADING_KILL_SWITCH: value });
    assert.equal(d.allowed, false, `kill=${JSON.stringify(value)}`);
    assert.equal(d.code, "SPOT_KILL_SWITCH_ACTIVE", `kill=${JSON.stringify(value)}`);
  }
  assert.equal(spotGateDecision("trading", { ...ALL_ON, TRADING_KILL_SWITCH: "false" }).allowed, true);
  assert.equal(spotGateDecision("trading", { ...ALL_ON, TRADING_KILL_SWITCH: undefined }).allowed, false);
});

test("gate middleware rejects spot mutations when off, before handlers", () => {
  const blocked = [
    ["POST", "/orders", "SPOT_TRADING_DISABLED"],
    ["POST", "/ORDERS/", "SPOT_TRADING_DISABLED"],
    ["POST", "/orders/oco", "SPOT_TRADING_DISABLED"],
    ["POST", "/orders/abc-123/retry-prepare", "SPOT_TRADING_DISABLED"], // M04: retry-sync reconciliation stays open
    ["POST", "/trade/exchange", "SPOT_TRADING_DISABLED"],
    ["POST", "/trade/exchange/advanced", "SPOT_TRADING_DISABLED"],
    ["POST", "/swap", "SPOT_TRADING_DISABLED"],
    ["POST", "/universal-liquidity/execute", "SPOT_TRADING_DISABLED"],
    ["POST", "/deposit/verify", "DEPOSIT_CREDITING_DISABLED"],
    ["POST", "/deposit/bsv-verify", "DEPOSIT_CREDITING_DISABLED"],
    ["POST", "/deposit/solana-verify", "DEPOSIT_CREDITING_DISABLED"],
    ["POST", "/deposit/sweep-wallet", "DEPOSIT_CREDITING_DISABLED"],
    ["POST", "/trade/wallet/settle", "DEPOSIT_CREDITING_DISABLED"],
    ["POST", "/withdrawals", "WITHDRAWALS_DISABLED"],
    ["POST", "/withdraw", "WITHDRAWALS_DISABLED"],
    ["POST", "/admin/withdrawals/abc-123/retry", "WITHDRAWALS_DISABLED"],
    ["POST", "/admin/retry-pending-withdrawals", "WITHDRAWALS_DISABLED"],
    ["PATCH", "/admin/withdrawals/abc-123/status", "WITHDRAWALS_DISABLED"],
  ];
  for (const [method, path, code] of blocked) {
    const body = method === "PATCH" ? { status: "completed" } : undefined;
    const { res, nextCalled } = runGate({ TRADING_KILL_SWITCH: "false" }, method, path, body);
    assert.equal(res.statusCode, 503, `${method} ${path}`);
    assert.equal(res.body.code, code, `${method} ${path}`);
    assert.equal(nextCalled, false, `${method} ${path} must not reach its handler`);
  }
});

test("exit paths and reads stay reachable while flags are off / kill switch on", () => {
  const env = { ...ALL_ON, TRADING_KILL_SWITCH: "true" };
  const open = [
    ["DELETE", "/orders/abc-123", undefined], // order cancel
    ["PATCH", "/withdrawals/abc-123", { status: "cancelled" }], // refund
    ["PATCH", "/admin/withdrawals/abc-123/status", { status: "cancelled" }],
    ["GET", "/orders", undefined],
    ["GET", "/deposit/history", undefined],
    ["POST", "/withdraw/challenge", undefined],
    ["POST", "/orders/bsv-challenge", undefined],
    ["POST", "/swap/quote", undefined],
    ["POST", "/buy/quote", undefined],
    ["POST", "/letsexchange/estimate", undefined],
    ["GET", "/letsexchange/status/existing-order", undefined],
  ];
  for (const [method, path, body] of open) {
    assert.equal(runGate(env, method, path, body).nextCalled, true, `${method} ${path}`);
    assert.equal(runGate({ TRADING_KILL_SWITCH: "false" }, method, path, body).nextCalled, true, `${method} ${path} (flags off)`);
  }
});

test("gate middleware passes gated routes only when their own flag is on", () => {
  assert.equal(runGate(ALL_ON, "POST", "/orders").nextCalled, true);
  assert.equal(runGate(ALL_ON, "POST", "/withdrawals").nextCalled, true);
  assert.equal(runGate({ TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false" }, "POST", "/orders").nextCalled, true);
  assert.equal(runGate({ TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false" }, "POST", "/withdrawals").nextCalled, false);
  const killed = runGate({ ...ALL_ON, TRADING_KILL_SWITCH: "true" }, "POST", "/orders");
  assert.equal(killed.res.statusCode, 503);
  assert.equal(killed.res.body.code, "SPOT_KILL_SWITCH_ACTIVE");
  assert.equal(classifySpotRoute("POST", "//orders//"), "trading");
});

test("priced-pair check requires active, enabled, matching, positive server price", () => {
  const market = {
    symbol: "BTC/USDT", baseAsset: "BTC", quoteAsset: "USDT",
    status: "active", enabled: true, lastPrice: "65000.50", type: "spot",
  };
  const ok = evaluatePricedPair(market, "btc-usdt");
  assert.equal(ok.ok, true);
  assert.equal(ok.lastPrice, "65000.5");
  for (const [m, symbol, why] of [
    [null, "BTC/USDT", "missing market"],
    [{ ...market, status: "inactive" }, "BTC/USDT", "inactive"],
    [{ ...market, enabled: false }, "BTC/USDT", "disabled"],
    [{ ...market, lastPrice: "0" }, "BTC/USDT", "zero price"],
    [{ ...market, lastPrice: null }, "BTC/USDT", "no price"],
    [{ ...market, lastPrice: "-5" }, "BTC/USDT", "negative price"],
    [{ ...market, baseAsset: "ETH" }, "BTC/USDT", "base mismatch"],
    [{ ...market, type: "futures" }, "BTC/USDT", "futures market"],
    [{ ...market, type: "simpleswap" }, "BTC/USDT", "provider market"],
    [{ ...market, type: "letsexchange" }, "BTC/USDT", "provider market"],
    [{ ...market, type: undefined }, "BTC/USDT", "missing type fails closed"],
    [market, "ETH/USDT", "symbol mismatch"],
    [market, "not-a-pair", "invalid symbol"],
  ]) {
    assert.equal(evaluatePricedPair(m, symbol).ok, false, why);
  }
});

test("wallet-escrow bridge pair is A8/ETH only and requires explicit opt-in", () => {
  assert.deepEqual([...WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST], ["A8/ETH"]);
  const bridge = {
    symbol: "A8/ETH", baseAsset: "A8", quoteAsset: "ETH",
    status: "active", enabled: true, lastPrice: "0.00000105", type: "simpleswap",
  };
  const optIn = { allowWalletEscrowBridgePair: true };
  // Default off: the provider reference row never backs a spot order.
  assert.equal(evaluatePricedPair(bridge, "A8/ETH").ok, false);
  assert.equal(evaluatePricedPair(bridge, "A8/ETH", {}).ok, false);
  assert.equal(evaluatePricedPair(bridge, "A8/ETH", { allowWalletEscrowBridgePair: "true" }).ok, false);
  // Escrow-context opt-in admits the allowlisted bridge pair only.
  assert.equal(evaluatePricedPair(bridge, "a8-eth", optIn).ok, true);
  assert.equal(evaluatePricedPair({ ...bridge, type: "letsexchange" }, "A8/ETH", optIn).ok, true);
  for (const [m, symbol, why] of [
    [{ ...bridge, symbol: "ETH/USDT", baseAsset: "ETH", quoteAsset: "USDT" }, "ETH/USDT", "other provider pair"],
    [{ ...bridge, type: "futures" }, "A8/ETH", "futures type"],
    [{ ...bridge, type: "catalog" }, "A8/ETH", "catalog type"],
    [{ ...bridge, type: undefined }, "A8/ETH", "missing type"],
    [{ ...bridge, status: "inactive" }, "A8/ETH", "inactive"],
    [{ ...bridge, enabled: false }, "A8/ETH", "disabled"],
    [{ ...bridge, lastPrice: "0" }, "A8/ETH", "unpriced"],
    [{ ...bridge, baseAsset: "ETH" }, "A8/ETH", "base mismatch"],
  ]) {
    assert.equal(evaluatePricedPair(m, symbol, optIn).ok, false, why);
  }
});

test("order limits: code-pinned cap, per-pair and per-user tightening, exact decimals", () => {
  const order = { symbol: "A8/ETH", walletAddress: PILOT_WALLET, quantity: "650", price: "0.00001" };
  // Notional 0.0065 fits the code-pinned 0.01 ceiling.
  assert.equal(evaluateOrderLimits(order, PILOT_ENV, PILOT_OPTIONS).allowed, true);
  assert.equal(evaluateOrderLimits(order, PILOT_ENV, PILOT_OPTIONS).notional, "0.0065");
  // Over the ceiling cap.
  const big = evaluateOrderLimits({ ...order, quantity: "2000" }, PILOT_ENV, PILOT_OPTIONS);
  assert.equal(big.allowed, false);
  assert.equal(big.code, "SPOT_ORDER_LIMIT_EXCEEDED");
  // Per-pair override tightens below the ceiling.
  const pairCapped = evaluateOrderLimits(order, { ...PILOT_ENV, SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "A8/ETH=0.001" }, PILOT_OPTIONS);
  assert.equal(pairCapped.allowed, false);
  assert.equal(pairCapped.limit, "0.001");
  // Per-user override is case-insensitive on the wallet.
  const userCapped = evaluateOrderLimits(order, { ...PILOT_ENV, SPOT_PER_USER_MAX_ORDER_NOTIONAL: `${PILOT_WALLET.toUpperCase().replace("0X", "0x")}=0.001` }, PILOT_OPTIONS);
  assert.equal(userCapped.allowed, false);
  assert.equal(userCapped.limit, "0.001");
  // An override above the ceiling is a widen attempt: fail closed,
  // never clamped-and-traded.
  const widened = evaluateOrderLimits(
    order,
    { ...PILOT_ENV, SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "A8/ETH=999999" },
    PILOT_OPTIONS,
  );
  assert.equal(widened.allowed, false);
  assert.equal(widened.code, "SPOT_PILOT_ENVELOPE_EXCEEDED");
  // Explicit unlimited global cap is likewise a widen attempt.
  const unlimited = evaluateOrderLimits(order, { ...PILOT_ENV, SPOT_MAX_ORDER_NOTIONAL: "0" }, PILOT_OPTIONS);
  assert.equal(unlimited.allowed, false);
  assert.equal(unlimited.code, "SPOT_PILOT_ENVELOPE_EXCEEDED");
  // Exact boundary: notional == cap is allowed, one tick over is not.
  assert.equal(evaluateOrderLimits({ ...order, quantity: "1000", price: "0.00001" }, PILOT_ENV, PILOT_OPTIONS).allowed, true);
  assert.equal(evaluateOrderLimits({ ...order, quantity: "1000", price: "0.0000100001" }, PILOT_ENV, PILOT_OPTIONS).allowed, false);
});

test("rollout allowlists restrict pairs and users; empty never means everyone", () => {
  const order = { symbol: "A8/ETH", walletAddress: PILOT_WALLET, quantity: "100", price: "0.00001" };
  // A non-pilot pair in env is an envelope widen attempt.
  assert.equal(evaluateOrderLimits(order, { ...PILOT_ENV, SPOT_TRADING_PAIR_ALLOWLIST: "ETH/USDT" }, PILOT_OPTIONS).code, "SPOT_PILOT_ENVELOPE_EXCEEDED");
  // Case/hyphen variants of the pilot pair normalise inside the envelope.
  assert.equal(evaluateOrderLimits(order, { ...PILOT_ENV, SPOT_TRADING_PAIR_ALLOWLIST: "a8-eth" }, PILOT_OPTIONS).allowed, true);
  // A different (valid, single) trader allowlist excludes this wallet.
  assert.equal(evaluateOrderLimits(order, { ...PILOT_ENV, SPOT_TRADING_USER_ALLOWLIST: "0x" + "3".repeat(40) }, PILOT_OPTIONS).code, "USER_NOT_IN_ROLLOUT");
  assert.equal(evaluateOrderLimits({ ...order, symbol: "BTC/ETH" }, PILOT_ENV, PILOT_OPTIONS).code, "PAIR_NOT_IN_ROLLOUT");
  // Empty allowlists fail closed (R30 T1), never everyone.
  for (const patch of [{ SPOT_TRADING_PAIR_ALLOWLIST: "" }, { SPOT_TRADING_USER_ALLOWLIST: "" }]) {
    const d = evaluateOrderLimits(order, { ...PILOT_ENV, ...patch }, PILOT_OPTIONS);
    assert.equal(d.allowed, false);
    assert.equal(d.code, "SPOT_PILOT_ENVELOPE_EXCEEDED");
  }
});

test("malformed limit config fails closed instead of dropping caps", () => {
  const order = { symbol: "BTC/USDT", walletAddress: "0xabc", quantity: "0.001", price: "65000" };
  for (const env of [
    { SPOT_MAX_ORDER_NOTIONAL: "lots" },
    { SPOT_MAX_ORDER_NOTIONAL: "-5" },
    { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "BTC/USDT" },
    { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "BTC/USDT=abc" },
    { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "BTC/USDT=1,BTC/USDT=2" },
    { SPOT_PER_USER_MAX_ORDER_NOTIONAL: "=50" },
    { SPOT_TRADING_PAIR_ALLOWLIST: "BTC/USDT,,ETH/USDT" },
  ]) {
    const d = evaluateOrderLimits(order, env);
    assert.equal(d.allowed, false, JSON.stringify(env));
    assert.equal(d.code, "SPOT_LIMIT_CONFIG_INVALID", JSON.stringify(env));
  }
  // Invalid order amounts also fail closed.
  assert.equal(evaluateOrderLimits({ ...order, quantity: "0" }, {}).allowed, false);
  assert.equal(evaluateOrderLimits({ ...order, price: "0" }, {}).allowed, false);
  assert.equal(evaluateOrderLimits({ ...order, price: null }, {}).allowed, false);
});

test("readiness status reports defaults honestly and never echoes allowlist wallets", () => {
  const status = spotReadinessStatus({});
  assert.equal(status.killSwitch.active, true);
  for (const cap of Object.values(status.capabilities)) {
    assert.equal(cap.flagEnabled, false);
    assert.equal(cap.allowed, false);
  }
  assert.equal(status.limits.maxOrderNotional, "1000");
  const withList = spotReadinessStatus({ SPOT_TRADING_USER_ALLOWLIST: "0xsecretwallet" });
  assert.equal(withList.limits.userAllowlistSize, 1);
  assert.doesNotMatch(JSON.stringify(withList), /secretwallet/);
});

test("handlers re-check flags and CR-1 hard disables are untouched", async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const [index, orders, withdrawals, deposit, readiness] = await Promise.all([
    read("../src/routes/index.ts"),
    read("../src/routes/orders.ts"),
    read("../src/routes/withdrawals.ts"),
    read("../src/routes/deposit.ts"),
    read("../src/routes/tradingReadiness.ts"),
  ]);
  // Central gate mounts before the first router.
  assert.ok(index.indexOf("spotReadinessGate(() => process.env") < index.indexOf("router.use(externalDepthRouter)"));
  // Handler-level re-checks + priced-pair/limit checks before funding lock.
  assert.match(orders, /spotGateDecision\("trading", process\.env\)/);
  assert.ok(orders.indexOf("evaluatePricedPair") < orders.indexOf("verifyAndLockFunding({"));
  assert.ok(orders.indexOf("evaluateOrderLimits") < orders.indexOf("verifyAndLockFunding({"));
  // Bridge opt-in is escrow-context only: exactly the three callers in
  // orders.ts (order entry after escrow-only admission, recovery activation
  // and spot-pilot preflight after active-pair verification).
  assert.equal(orders.split("{ allowWalletEscrowBridgePair: true }").length - 1, 3);
  assert.ok(orders.indexOf("escrowPilotAdmission({") < orders.indexOf("evaluatePricedPair(marketRow"));
  const preflight = orders.slice(orders.indexOf('"/orders/spot-pilot-preflight"'));
  assert.ok(preflight.indexOf("isActiveEthereumOrderbookPair(symbol)") < preflight.indexOf("evaluatePricedPair(market"));
  const recovery = orders.slice(orders.indexOf("if (activating) {", orders.indexOf("evm-order-recovery")));
  assert.ok(recovery.indexOf("isActiveEthereumOrderbookPair(symbol)") < recovery.indexOf("evaluatePricedPair(market"));
  assert.match(withdrawals, /spotGateDecision\("withdrawals", process\.env\)/);
  assert.match(deposit, /spotGateDecision\("depositCrediting", process\.env\)/);
  // Removed deposit endpoints stay 410 even when the flag is on.
  assert.match(deposit, /EXCHANGE_DEPOSITS_DISABLED/);
  assert.match(readiness, /spotReadinessStatus\(process\.env, pilotOptions\)/);
  // CR-1: futures/staking/LP/P2P remain handler hard-disabled.
  for (const file of ["futures.ts", "staking.ts", "lpStaking.ts", "p2pIntents.ts"]) {
    const source = await read(`../src/routes/${file}`);
    assert.match(source, /HANDLER_HARD_DISABLED: boolean = true/, file);
  }
});


test("R20-2 provider execution default-off; kill distinct; latent routes never revive", () => {
  const paths = [
    "/swap/execute",
    "/buy/execute",
    "/provider-swap/exchange",
    "/external-swap/execute",
    "/SWAP/EXECUTE/",
    "//buy//execute//",
    "/provider-swap%2fexchange",
    "/external-swap/./execute",
    "/swap/../buy/execute",
  ];
  for (const path of paths) {
    assert.equal(classifySpotRoute("POST", path), "providerSwapExecution", path);
    for (const env of [{}, ALL_ON, { ...ALL_ON, TRADING_KILL_SWITCH: "true" }, { ...ALL_ON, TRADING_KILL_SWITCH: "ambiguous" }]) {
      const { res, nextCalled } = runGate(env, "POST", path, { forceSource: "letsexchange" });
      assert.equal(nextCalled, false, path);
      assert.equal(res.statusCode, 503, path);
      assert.equal(res.body.code,
        env.TRADING_KILL_SWITCH === "false" ? "PROVIDER_SWAP_EXECUTION_DISABLED" : "SPOT_KILL_SWITCH_ACTIVE", path);
      assert.equal(res.body.orderCreated, false, path);
      assert.equal(res.body.retrySafe, true, path);
    }
  }
  // LetsExchange closed: legacy path is not an execution route; handler 410s.
  assert.equal(classifySpotRoute("POST", "/letsexchange/exchange"), null);
  assert.deepEqual(providerSwapExecutionDecision(), {
    allowed: false,
    code: "SPOT_KILL_SWITCH_ACTIVE",
    error: "The spot trading kill switch is active. Provider swap creation is halted.",
    orderCreated: false,
    retrySafe: true,
  });
  for (const [method, path] of [
    ["POST", "/swap/quote"], ["POST", "/swap/route"], ["POST", "/swap/multi-quote"],
    ["POST", "/buy/quote"], ["POST", "/letsexchange/estimate"],
    ["GET", "/letsexchange/currencies"], ["GET", "/letsexchange/pairs"],
    ["GET", "/letsexchange/status/existing"], ["GET", "/external-swap/quote"],
    ["GET", "/external-swap/existing"],
  ]) assert.equal(classifySpotRoute(method, path), null, `${method} ${path}`);
});

test("R20-3 recovery discovery and activation are both trading-gated", () => {
  assert.equal(classifySpotRoute("POST", "/orders/recover-evm", {}), "trading");
  assert.equal(classifySpotRoute("POST", "/orders/recover-evm", { activateOrderKey: "0xabc" }), "trading");
  assert.equal(runGate({}, "POST", "/orders/recover-evm", {}).res.body.code, "SPOT_KILL_SWITCH_ACTIVE");
  const killed = runGate({ ...ALL_ON, TRADING_KILL_SWITCH: "true" }, "POST", "/orders/recover-evm", {});
  assert.equal(killed.nextCalled, false);
  assert.equal(killed.res.body.code, "SPOT_KILL_SWITCH_ACTIVE");
  assert.equal(runGate(ALL_ON, "POST", "/orders/recover-evm", {}).nextCalled, true);
  // Exits remain reachable.
  assert.equal(runGate({ ...ALL_ON, TRADING_KILL_SWITCH: "true" }, "DELETE", "/orders/abc").nextCalled, true);
});

test("R20-1 pilot readiness eligibility is pair- and wallet-bound without echoing allowlists", () => {
  const owner = "0x" + "1".repeat(40);
  const counterparty = "0x" + "2".repeat(40);
  const env = {
    TRADING_ENABLED: "true",
    TRADING_KILL_SWITCH: "false",
    EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
    DEPOSIT_CREDITING_ENABLED: "false",
    WITHDRAWALS_ENABLED: "false",
    SPOT_MAX_ORDER_NOTIONAL: "0.01",
    SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05",
    SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05",
    SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
    SPOT_TRADING_USER_ALLOWLIST: `${owner},${counterparty}`,
  };
  assert.deepEqual(pilotReadinessEligibility({ symbol: "A8/ETH", walletAddress: owner.toUpperCase().replace("0X", "0x") }, env, PILOT_OPTIONS), {
    pilotAllowed: true, pairAllowed: true, walletAllowed: true, code: null, error: null,
    counterpartyWarning: null,
  });
  assert.equal(pilotReadinessEligibility({ symbol: "A8/ETH" }, env, PILOT_OPTIONS).code, "PILOT_WALLET_REQUIRED");
  assert.equal(pilotReadinessEligibility({ symbol: "A8/ETH" }, env, PILOT_OPTIONS).walletAllowed, null);
  assert.equal(pilotReadinessEligibility({ symbol: "BTC/ETH", walletAddress: owner }, env, PILOT_OPTIONS).code, "PAIR_NOT_IN_ROLLOUT");
  assert.equal(pilotReadinessEligibility({ symbol: "A8/ETH", walletAddress: "0x" + "3".repeat(40) }, env, PILOT_OPTIONS).code, "USER_NOT_IN_ROLLOUT");
  for (const patch of [
    { TRADING_KILL_SWITCH: "true" }, { TRADING_ENABLED: "false" },
    { EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "false" },
    { DEPOSIT_CREDITING_ENABLED: "true" }, { WITHDRAWALS_ENABLED: "true" },
    { SPOT_MAX_ORDER_NOTIONAL: "invalid" }, { SPOT_TRADING_PAIR_ALLOWLIST: "" },
    { SPOT_TRADING_USER_ALLOWLIST: "" },
  ]) {
    const result = pilotReadinessEligibility({ symbol: "A8/ETH", walletAddress: owner }, { ...env, ...patch }, PILOT_OPTIONS);
    assert.equal(result.pilotAllowed, false, JSON.stringify(patch));
    assert.equal(result.pairAllowed, false, JSON.stringify(patch));
    assert.equal(result.walletAllowed, false, JSON.stringify(patch));
  }
  assert.equal(JSON.stringify(pilotReadinessEligibility({ symbol: "A8/ETH" }, env, PILOT_OPTIONS)).toLowerCase().includes(owner.slice(2).toLowerCase()), false);
});
