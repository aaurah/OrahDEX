import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import {
  spotGateDecision,
  spotKillSwitchActive,
  spotKillSwitchAmbiguous,
  spotReadinessStatus,
  planExecutionCappedFill,
} from "../src/lib/spotTradingFlags.mjs";
import {
  privilegedLedgerDecision,
  requirePrivilegedLedgerPolicy,
  isPrivilegedLedgerRoute,
} from "../src/lib/privilegedLedgerPolicy.mjs";

const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function loadTsModule(relativePath, dependencies) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    process: { env: {} },
    BigInt,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

const money = await loadTsModule("../src/lib/money.ts", {});
const canonicalCredit = await loadTsModule("../src/lib/canonicalCredit.ts", {});
const policyModule = await import("../src/lib/privilegedLedgerPolicy.mjs");
const privileged = await loadTsModule("../src/lib/privilegedLedgerMutation.ts", {
  "./canonicalCredit.js": canonicalCredit,
  "./money.js": money,
  "./privilegedLedgerPolicy.mjs": policyModule,
});

// ── A6: kill-switch parsing ─────────────────────────────────────────────────

test("A6/KS-01 kill switch: only exact-false releases, unset/ambiguous kill", () => {
  assert.equal(spotKillSwitchActive({}), true);
  assert.equal(spotKillSwitchActive({ TRADING_KILL_SWITCH: "false" }), false);
  assert.equal(spotKillSwitchActive({ TRADING_KILL_SWITCH: "true" }), true);
  for (const value of ["TRUE", "True", "1", "yes", "on", " true", "true ", "", " ", "0", "off", "kill"]) {
    assert.equal(spotKillSwitchActive({ TRADING_KILL_SWITCH: value }), true, JSON.stringify(value));
    assert.equal(spotKillSwitchAmbiguous({ TRADING_KILL_SWITCH: value }), true, JSON.stringify(value));
    const d = spotGateDecision("trading", {
      TRADING_ENABLED: "true", TRADING_KILL_SWITCH: value,
    });
    assert.equal(d.allowed, false, JSON.stringify(value));
    assert.equal(d.code, "SPOT_KILL_SWITCH_ACTIVE", JSON.stringify(value));
  }
  assert.equal(spotKillSwitchAmbiguous({ TRADING_KILL_SWITCH: "true" }), false);
  assert.equal(spotKillSwitchAmbiguous({ TRADING_KILL_SWITCH: "false" }), false);
  assert.equal(spotKillSwitchAmbiguous({}), false);
  const status = spotReadinessStatus({ TRADING_KILL_SWITCH: "TRUE" });
  assert.equal(status.killSwitch.active, true);
  assert.equal(status.killSwitch.ambiguous, true);
});

// ── A4: execution-time notional cap ─────────────────────────────────────────

const seller = { walletAddress: "0xseller", priorExecutedNotional: "0" };
const buyer = { walletAddress: "0xbuyer", priorExecutedNotional: "0" };

test("A4 sell limit priced low cannot execute above cap at book price", () => {
  // Entry valuation: 100 BTC × limit 1 = 100 (passes 1000 cap).
  // Execution against a resting buy at 60,000 must truncate to cap.
  const plan = planExecutionCappedFill({
    symbol: "BTC/USDT", parties: [seller, buyer],
    fillQuantity: "100", fillPrice: "60000",
  }, {});
  assert.equal(plan.allowed, true);
  assert.equal(plan.capped, true);
  assert.equal(plan.limit, "1000");
  // 1000/60000 BTC, floored so ceil-rounded fill value fits the cap.
  assert.equal(plan.maxFillQuantity, "0.016666666666666666");
  const value = Number(plan.maxFillQuantity) * 60000;
  assert.ok(value <= 1000, `executed value ${value} within cap`);
});

test("A4 market order fills above last price are capped at execution", () => {
  const plan = planExecutionCappedFill({
    symbol: "BTC/USDT", parties: [buyer, seller],
    fillQuantity: "1", fillPrice: "5000", // book price, not lastPrice 900
  }, { SPOT_MAX_ORDER_NOTIONAL: "1000" });
  assert.equal(plan.capped, true);
  assert.equal(plan.maxFillQuantity, "0.2");
});

test("A4 cap is cumulative per order across partial fills", () => {
  const plan = planExecutionCappedFill({
    symbol: "BTC/USDT",
    parties: [{ walletAddress: "0xseller", priorExecutedNotional: "900" }, buyer],
    fillQuantity: "1", fillPrice: "60000",
  }, {});
  assert.equal(plan.headroomNotional, "100");
  assert.equal(plan.maxFillQuantity, "0.001666666666666666");
  // Prior already at/over cap: no further execution at all.
  for (const prior of ["1000", "1000.01", "999999"]) {
    const blocked = planExecutionCappedFill({
      symbol: "BTC/USDT",
      parties: [{ walletAddress: "0xseller", priorExecutedNotional: prior }],
      fillQuantity: "0.001", fillPrice: "60000",
    }, {});
    assert.equal(blocked.allowed, false, prior);
    assert.equal(blocked.maxFillQuantity, "0", prior);
    assert.equal(blocked.code, "SPOT_ORDER_LIMIT_EXCEEDED", prior);
  }
});

test("A4 tighter party cap binds both sides; per-pair/per-user tighten", () => {
  const plan = planExecutionCappedFill({
    symbol: "BTC/USDT", parties: [seller, buyer],
    fillQuantity: "1", fillPrice: "100",
  }, { SPOT_PER_USER_MAX_ORDER_NOTIONAL: "0xbuyer=10" });
  assert.equal(plan.limit, "10");
  assert.equal(plan.maxFillQuantity, "0.1");
  const pairPlan = planExecutionCappedFill({
    symbol: "BTC/USDT", parties: [seller],
    fillQuantity: "1", fillPrice: "100",
  }, { SPOT_PER_PAIR_MAX_ORDER_NOTIONAL: "BTC/USDT=25" });
  assert.equal(pairPlan.maxFillQuantity, "0.25");
  // Exact boundary fills in full, uncapped.
  const exact = planExecutionCappedFill({
    symbol: "BTC/USDT", parties: [seller],
    fillQuantity: "0.01", fillPrice: "100000",
  }, {});
  assert.equal(exact.allowed, true);
  assert.equal(exact.capped, false);
  assert.equal(exact.maxFillQuantity, "0.01");
  // Explicit unlimited global cap.
  const unlimited = planExecutionCappedFill({
    symbol: "BTC/USDT", parties: [seller],
    fillQuantity: "100", fillPrice: "60000",
  }, { SPOT_MAX_ORDER_NOTIONAL: "0" });
  assert.equal(unlimited.capped, false);
  assert.equal(unlimited.limit, "unlimited");
});

test("A4 execution cap fails closed on bad config, price, prior, allowlists", () => {
  const base = {
    symbol: "BTC/USDT", parties: [seller],
    fillQuantity: "0.001", fillPrice: "60000",
  };
  for (const [input, env, code] of [
    [base, { SPOT_MAX_ORDER_NOTIONAL: "lots" }, "SPOT_LIMIT_CONFIG_INVALID"],
    [{ ...base, fillPrice: "0" }, {}, "SPOT_ORDER_NOTIONAL_INVALID"],
    [{ ...base, fillPrice: null }, {}, "SPOT_ORDER_NOTIONAL_INVALID"],
    [{ ...base, fillQuantity: "0" }, {}, "SPOT_ORDER_NOTIONAL_INVALID"],
    [{ ...base, parties: [{ walletAddress: "0xseller", priorExecutedNotional: "unknown" }] }, {}, "SPOT_ORDER_NOTIONAL_INVALID"],
    [{ ...base, parties: [] }, {}, "SPOT_USER_REQUIRED"],
    [{ ...base, parties: [{ walletAddress: "", priorExecutedNotional: "0" }] }, {}, "SPOT_USER_REQUIRED"],
    [base, { SPOT_TRADING_PAIR_ALLOWLIST: "ETH/USDT" }, "PAIR_NOT_IN_ROLLOUT"],
    [base, { SPOT_TRADING_USER_ALLOWLIST: "0xother" }, "USER_NOT_IN_ROLLOUT"],
  ]) {
    const plan = planExecutionCappedFill(input, env);
    assert.equal(plan.allowed, false, code);
    assert.equal(plan.maxFillQuantity, "0", code);
    assert.equal(plan.code, code);
  }
});

test("A4 matcher wires execution cap and persists maker executed total", async () => {
  const orders = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.match(orders, /planExecutionCappedFill\(/);
  assert.match(orders, /priorExecutedNotional: formatUnits\(totalFillValueRaw/);
  assert.match(orders, /makerPriorExecutedRaw \+ fillValueRaw/);
  // Cap planning happens before the counter-order is claimed/settled.
  assert.ok(orders.indexOf("planExecutionCappedFill(") < orders.indexOf("claimedMatch"));
});

// ── Privileged ledger policy ────────────────────────────────────────────────

const GOOD_BODY = {
  confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION",
  reason: "incident 42 manual reconciliation",
  reference: "INC-42",
};
const ENABLED = { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: "true", TRADING_KILL_SWITCH: "false" };

test("privileged ledger mutations default off, ambiguous enable is off", () => {
  for (const env of [{}, { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: "false" },
    { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: "TRUE" },
    { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: "1" },
    { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: " true" }]) {
    const d = privilegedLedgerDecision({ body: GOOD_BODY, principal: "owner@example" }, env);
    assert.equal(d.allowed, false, JSON.stringify(env));
    assert.equal(d.code, "PRIVILEGED_LEDGER_MUTATIONS_DISABLED");
  }
});

test("privileged ledger mutations blocked by kill switch incl. ambiguous", () => {
  for (const kill of ["true", "TRUE", "1", "yes"]) {
    const d = privilegedLedgerDecision(
      { body: GOOD_BODY, principal: "owner@example" },
      { ...ENABLED, TRADING_KILL_SWITCH: kill },
    );
    assert.equal(d.allowed, false, kill);
    assert.equal(d.code, "SPOT_KILL_SWITCH_ACTIVE", kill);
  }
  const ok = privilegedLedgerDecision(
    { body: GOOD_BODY, principal: "owner@example" },
    { ...ENABLED, TRADING_KILL_SWITCH: "false" },
  );
  assert.equal(ok.allowed, true);
  assert.equal(ok.reason, GOOD_BODY.reason);
  assert.equal(ok.reference, "INC-42");
});

test("privileged ledger mutations need principal, confirmation and reason", () => {
  for (const [input, code] of [
    [{ body: GOOD_BODY, principal: "" }, "PRIVILEGED_LEDGER_PRINCIPAL_REQUIRED"],
    [{ body: GOOD_BODY }, "PRIVILEGED_LEDGER_PRINCIPAL_REQUIRED"],
    [{ body: { reason: GOOD_BODY.reason }, principal: "o" }, "PRIVILEGED_LEDGER_CONFIRMATION_REQUIRED"],
    [{ body: { ...GOOD_BODY, confirmPrivilegedLedgerMutation: "yes" }, principal: "o" }, "PRIVILEGED_LEDGER_CONFIRMATION_REQUIRED"],
    [{ body: { confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION" }, principal: "o" }, "PRIVILEGED_LEDGER_REASON_REQUIRED"],
    [{ body: { confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION", reason: "short" }, principal: "o" }, "PRIVILEGED_LEDGER_REASON_REQUIRED"],
    [{ body: { confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION", note: "          " }, principal: "o" }, "PRIVILEGED_LEDGER_REASON_REQUIRED"],
  ]) {
    const d = privilegedLedgerDecision(input, ENABLED);
    assert.equal(d.allowed, false, code);
    assert.equal(d.code, code);
  }
  // note is accepted as the reason (existing admin UI field).
  const viaNote = privilegedLedgerDecision(
    { body: { confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION", note: "correcting a failed deposit credit" }, principal: "o" },
    ENABLED,
  );
  assert.equal(viaNote.allowed, true);
});

test("privileged route classifier covers exactly the mutation routes", () => {
  for (const [method, path] of [
    ["POST", "/trade/exchange/mint"], ["POST", "/api/trade/exchange/burn"],
    ["POST", "/admin/mint-burn"], ["POST", "/api/admin/ledger-adjust"],
    ["POST", "/admin/balance-adjust"], ["DELETE", "/admin/ledger-wipe-all"],
    ["POST", "/admin/seeded-pool/reclaim"],
  ]) assert.equal(isPrivilegedLedgerRoute(method, path), true, `${method} ${path}`);
  for (const [method, path] of [
    ["GET", "/admin/mint-burn-log"], ["POST", "/orders"], ["POST", "/withdraw"],
    ["POST", "/admin/mint-burn/extra"], ["GET", "/admin/ledger-adjust"],
  ]) assert.equal(isPrivilegedLedgerRoute(method, path), false, `${method} ${path}`);
});

test("privileged gate helper refuses with 503/400 and passes when authorised", () => {
  const run = (env, body = GOOD_BODY, principal = "owner@example") => {
    const res = {
      statusCode: null, body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    const decision = requirePrivilegedLedgerPolicy(
      { body, adminSession: principal ? { principal } : undefined }, res, env,
    );
    return { res, decision };
  };
  assert.equal(run({}).res.statusCode, 503);
  assert.equal(run({}).decision, null);
  assert.equal(run(ENABLED, {}).res.statusCode, 400);
  assert.equal(run({ ...ENABLED, TRADING_KILL_SWITCH: "TRUE" }).res.statusCode, 503);
  const ok = run(ENABLED);
  assert.equal(ok.decision.allowed, true);
  assert.equal(ok.res.statusCode, null);
});

test("every privileged route handler enforces the policy after admin auth", async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  const [trade, admin, withdrawals] = await Promise.all([
    read("../src/routes/trade.ts"), read("../src/routes/admin.ts"),
    read("../src/routes/withdrawals.ts"),
  ]);
  for (const route of ["/trade/exchange/mint", "/trade/exchange/burn"]) {
    const at = trade.indexOf(`router.post("${route}", requireAdminToken`);
    assert.ok(at >= 0, route);
    assert.match(trade.slice(at, at + 400), /requirePrivilegedLedgerPolicy\(req, res\)/, route);
  }
  for (const [method, route] of [
    ["post", "/mint-burn"], ["post", "/ledger-adjust"],
    ["delete", "/ledger-wipe-all"], ["post", "/seeded-pool/reclaim"],
  ]) {
    const at = admin.indexOf(`router.${method}("${route}", requireAdminToken`);
    assert.ok(at >= 0, route);
    assert.match(admin.slice(at, at + 400), /requirePrivilegedLedgerPolicy\(req, res\)/, route);
  }
  const at = withdrawals.indexOf('router.post("/admin/balance-adjust", requireAdminToken');
  assert.ok(at >= 0);
  assert.match(withdrawals.slice(at, at + 400), /requirePrivilegedLedgerPolicy\(req, res\)/);
  // Mutations + audit share a transaction via the helper.
  for (const [name, source] of [["trade", trade], ["admin", admin], ["withdrawals", withdrawals]]) {
    assert.match(source, /applyPrivilegedLedgerMutation\(client as any/, name);
  }
});

// ── Transactional mutation + audit, seeded-aware debit ─────────────────────

function fakeClient({ row = null, failAudit = false } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, params });
      if (normalized.startsWith("CREATE TABLE IF NOT EXISTS mint_burn_log")) return { rows: [] };
      if (normalized.startsWith("INSERT INTO mint_burn_log")) {
        if (failAudit) throw new Error("audit insert failed");
        return { rows: [] };
      }
      if (normalized.startsWith("SELECT wallet_address FROM user_balances")) {
        return { rows: row ? [{ wallet_address: row.wallet_address }] : [] };
      }
      if (normalized.startsWith("SELECT available, seeded, wallet_address")) {
        return { rows: row ? [row] : [] };
      }
      if (normalized.startsWith("UPDATE user_balances")) return { rows: [], rowCount: 1 };
      if (normalized.startsWith("INSERT INTO user_balances")) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected query: ${normalized}`);
    },
  };
}

const ENTRY = {
  action: "mint", asset: "USDT", amount: "5", walletAddress: "0xabc",
  route: "POST /trade/exchange/mint", reason: "incident 42 manual reconciliation",
  reference: "INC-42", principal: "owner@example",
};

test("privileged mint writes balance and audit row on the same client", async () => {
  const client = fakeClient();
  await privileged.applyPrivilegedLedgerMutation(client, ENTRY);
  const audit = client.calls.find((c) => c.sql.startsWith("INSERT INTO mint_burn_log"));
  assert.ok(audit, "audit row written");
  assert.equal(audit.params.slice(0, 4).join("|"), "mint|USDT|5|0xabc");
  assert.match(audit.params[4], /\[POST \/trade\/exchange\/mint\] incident 42/);
  assert.match(audit.params[4], /ref: INC-42/);
  assert.equal(audit.params[5], "owner@example");
});

test("audit failure propagates so the caller rolls the mutation back", async () => {
  const client = fakeClient({ failAudit: true });
  await assert.rejects(
    privileged.applyPrivilegedLedgerMutation(client, ENTRY),
    /audit insert failed/,
  );
});

test("seeded/mock BTC is excluded from Lightning withdrawable balance", async () => {
  const row = { wallet_address: "0xabc", available: "1.5", seeded: "1.0" };
  // 1.5 available but 1.0 seeded: only 0.5 may leave via Lightning.
  await assert.rejects(
    privileged.debitAvailableCanonical(fakeClient({ row }), "0xabc", "BTC", "0.6", { excludeSeeded: true }),
    /INSUFFICIENT_FUNDS:BTC:have 0\.5:need 0\.6/,
  );
  const okClient = fakeClient({ row });
  const result = await privileged.debitAvailableCanonical(
    okClient, "0xabc", "BTC", "0.5", { excludeSeeded: true },
  );
  assert.equal(result.withdrawable, "0.5");
  assert.ok(okClient.calls.some((c) => c.sql.startsWith("UPDATE user_balances")));
  // Fully seeded balance: nothing withdrawable.
  await assert.rejects(
    privileged.debitAvailableCanonical(
      fakeClient({ row: { wallet_address: "0xabc", available: "0.25", seeded: "0.25" } }),
      "0xabc", "BTC", "0.00000001", { excludeSeeded: true },
    ),
    /INSUFFICIENT_FUNDS/,
  );
  // Seeded above available (legacy inconsistency) floors at zero.
  await assert.rejects(
    privileged.debitAvailableCanonical(
      fakeClient({ row: { wallet_address: "0xabc", available: "0.1", seeded: "2" } }),
      "0xabc", "BTC", "0.01", { excludeSeeded: true },
    ),
    /have 0:/,
  );
  // Without excludeSeeded (privileged burn) the full available debits.
  const burn = await privileged.debitAvailableCanonical(
    fakeClient({ row }), "0xabc", "BTC", "1.5",
  );
  assert.equal(burn.withdrawable, "1.5");
});

test("lightning withdraw debits with seeded exclusion", async () => {
  const lightning = await readFile(new URL("../src/routes/lightning.ts", import.meta.url), "utf8");
  assert.match(lightning, /debitAvailableCanonical\(/);
  assert.match(lightning, /excludeSeeded: true/);
  assert.doesNotMatch(lightning, /await debitAvailable\(/);
});
