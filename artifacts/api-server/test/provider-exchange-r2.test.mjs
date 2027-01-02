import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  providerSwapPreflight, providerSwapJournalSchemaDiagnostic,
  changeNowKeySource, PROVIDER_SWAP_PREFLIGHT_NAMES,
  PROVIDER_SWAP_JOURNAL_COLUMNS, PROVIDER_SWAP_JOURNAL_COLUMN_TYPES,
} from "../src/lib/providerSwapPreflight.mjs";
import {
  createJournalProviderSwapStore, createProviderSwapAdapters,
  executeProviderSwapIntent, PROVIDER_SWAP_KEY_NAMES,
} from "../src/lib/providerSwapJournal.mjs";
import { providerSwapExecutionDecision } from "../src/lib/spotTradingFlags.mjs";
import { validateProviderSwapEnvelope, validateProviderSwapRequest }
  from "../src/lib/providerSwapExecution.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01,
  recipient: EVM, refundAddress: EVM2,
  idempotencyKey: "r2-key-1234567890abc", ownerWallet: EVM, minReceived: 29,
};
const fixedQuote = async () => ({
  estimatedOutput: 30, minAmount: 0.001, maxAmount: 1,
  rateId: "rate-1", rateType: "fixed", expiresAt: NOW + 60_000,
});
const envelope = { valuation: {
  assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum",
  priceUsd: 2500, observedAt: NOW, source: "coingecko:ethereum", nominal: false,
}, env: {
  PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
  PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
  PROVIDER_SWAP_MAX_ORDER_USD: "25", PROVIDER_SWAP_MAX_DAILY_USD: "50",
} };
const openGate = { allowed: true };
// Scanner triage (9357): literal paths only, no dynamic file read.
const READ_FILES = new Map(Object.entries({
  "../src/lib/changenow.ts": () => readFileSync(new URL("../src/lib/changenow.ts", import.meta.url), "utf8"),
  "../src/lib/metaRouter.ts": () => readFileSync(new URL("../src/lib/metaRouter.ts", import.meta.url), "utf8"),
  "../src/routes/admin.ts": () => readFileSync(new URL("../src/routes/admin.ts", import.meta.url), "utf8"),
  "../src/routes/letsexchange.ts": () => readFileSync(new URL("../src/routes/letsexchange.ts", import.meta.url), "utf8"),
  "../src/routes/swap.ts": () => readFileSync(new URL("../src/routes/swap.ts", import.meta.url), "utf8"),
}));
const read = (rel) => READ_FILES.get(rel)();

function fakeExecutor() {
  const rows = new Map();
  return { rows,
    async insert(row) { if (rows.has(row.idempotencyKey)) return false;
      rows.set(row.idempotencyKey, { ...row, createdAt: new Date(NOW), updatedAt: new Date(NOW) }); return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async updateByKey(k, patch) { rows.set(k, { ...rows.get(k), ...patch }); } };
}
function mockClients(behavior = {}) {
  const calls = [];
  return { calls, clients: { simpleswap: {
    async create(args) { calls.push(args);
      if (behavior.result) return behavior.result;
      if (behavior.throw) throw behavior.throw;
      return { ok: true, exchange: { id: "ss-1", depositAddress: EVM2,
        estimatedAmount: behavior.estimatedAmount ?? 30,
        binding: { recipient: args.address, refundAddress: args.refundAddress,
          from: "eth", to: "usdterc20", amountFrom: args.amount } } }; },
    async status() { return { status: "waiting" }; } } } };
}
const run = (over = {}) => executeProviderSwapIntent({
  gate: openGate, store: createJournalProviderSwapStore(fakeExecutor()),
  adapters: createProviderSwapAdapters(mockClients().clients),
  request: base, quoteProvider: fixedQuote, envelope, now: NOW, ...over,
});

test("PS-01 floating rejected; below-min provider return withheld as unknown", async () => {
  const floating = await run({ quoteProvider: async () => ({
    estimatedOutput: 30, minAmount: 0.001, maxAmount: 1, rateType: "floating" }) });
  assert.equal(floating.code, "PROVIDER_SWAP_FIXED_RATE_UNAVAILABLE");
  assert.equal(floating.orderCreated, false);
  const noExpiry = await run({ quoteProvider: async () => ({
    estimatedOutput: 30, minAmount: 0.001, maxAmount: 1, rateId: "r", rateType: "fixed" }) });
  assert.equal(noExpiry.ok, false);
  const belowMin = await run({
    adapters: createProviderSwapAdapters(mockClients({ estimatedAmount: 28 }).clients) });
  assert.equal(belowMin.code, "PROVIDER_SWAP_PROVIDER_RETURN_INVALID");
  assert.equal(belowMin.orderCreated, "unknown");
  assert.equal(belowMin.retrySafe, false);
  assert.equal(belowMin.intent.depositAddress, null);
});

test("PS-02 preflight is names/presence/validation only, never values", () => {
  const secret = "sk-live-DO-NOT-LEAK-1234567890";
  const env = {
    PROVIDER_SWAP_EXECUTION_ENABLED: "yes", TRADING_KILL_SWITCH: "maybe",
    SIMPLESWAP_API_KEY: secret, PROVIDER_SWAP_MAX_ORDER_USD: "1000",
    PROVIDER_SWAP_WALLET_ALLOWLIST: "not-a-wallet",
    BUILD_COMMIT_SHA: "61f55deed0232882349102f943d9a52f1d3b103e",
  };
  const out = providerSwapPreflight(env);
  const json = JSON.stringify(out);
  assert.ok(!json.includes(secret));
  assert.ok(!json.includes("DO-NOT-LEAK"));
  for (const name of [
    "PROVIDER_SWAP_EXECUTION_ENABLED", "TRADING_KILL_SWITCH",
    "PROVIDER_SWAP_WALLET_ALLOWLIST", "PROVIDER_SWAP_ROUTE_ALLOWLIST",
    "PROVIDER_SWAP_MAX_ORDER_USD", "PROVIDER_SWAP_MAX_DAILY_USD",
    "SIMPLESWAP_API_KEY", "CHANGENOW_API_KEY", "CHANGELLY_API_KEY",
    "CHANGELLY_PRIVATE_KEY", "STEALTHEX_API_KEY", "SWAPZONE_API_KEY",
    "CATALOG_SYNC_TOKEN", "BUILD_COMMIT_SHA",
  ]) assert.ok(PROVIDER_SWAP_PREFLIGHT_NAMES.includes(name), name);
  const by = Object.fromEntries(out.entries.map((e) => [e.name, e]));
  assert.equal(by.SIMPLESWAP_API_KEY.present, true);
  assert.equal(by.CHANGENOW_API_KEY.present, false);
  assert.equal(by.CHANGENOW_API.present, false);
  assert.equal(by.PROVIDER_SWAP_EXECUTION_ENABLED.validation, "invalid_fail_closed");
  assert.equal(by.TRADING_KILL_SWITCH.validation, "invalid_fail_closed_halted");
  assert.equal(by.PROVIDER_SWAP_MAX_ORDER_USD.validation, "invalid_fail_closed");
  assert.equal(by.PROVIDER_SWAP_WALLET_ALLOWLIST.validation, "invalid_denies_all");
  assert.equal(by.PROVIDER_SWAP_ROUTE_ALLOWLIST.validation, "missing_denies_all");
  assert.equal(out.executionEnabled, false);
  assert.equal(out.killSwitchHalted, true);
  assert.equal(out.readyToEnable, false);
  // Known-production shape: only SIMPLESWAP_API_KEY present among checked.
  const prod = providerSwapPreflight({ SIMPLESWAP_API_KEY: "x" });
  assert.deepEqual(prod.entries.filter((e) => e.present).map((e) => e.name),
    ["SIMPLESWAP_API_KEY"]);
});

test("CFG-CN-01 CHANGENOW_API alias precedence, names only", () => {
  assert.equal(changeNowKeySource({ CHANGENOW_API_KEY: "a", CHANGENOW_API: "b", Changenow_API: "c" }), "CHANGENOW_API_KEY");
  assert.equal(changeNowKeySource({ CHANGENOW_API: "b", Changenow_API: "c" }), "CHANGENOW_API");
  assert.equal(changeNowKeySource({ Changenow_API: "c" }), "Changenow_API");
  assert.equal(changeNowKeySource({ CHANGENOW_API_KEY: "  ", CHANGENOW_API: "b" }), "CHANGENOW_API");
  assert.equal(changeNowKeySource({}), "missing"); // PS-ENV-02 no DB fallback
  assert.deepEqual(PROVIDER_SWAP_KEY_NAMES.changenow,
    ["CHANGENOW_API_KEY", "CHANGENOW_API", "Changenow_API"]);
  const cn = read("../src/lib/changenow.ts");
  assert.ok(cn.includes("process.env.CHANGENOW_API_KEY, process.env.CHANGENOW_API, process.env.Changenow_API"));
  assert.ok(read("../src/lib/metaRouter.ts").includes("CHANGENOW_API / Changenow_API"));
  assert.ok(read("../src/routes/admin.ts").includes('{ name: "CHANGENOW_API"'));
});

test("PS-03 schema diagnostic read-only; concurrent reservation single-winner", async () => {
  const missing = providerSwapJournalSchemaDiagnostic([]);
  assert.equal(missing.tablePresent, false);
  assert.equal(missing.schemaReady, false);
  assert.equal(missing.readOnly, true);
  assert.deepEqual(missing.missingColumns, [...PROVIDER_SWAP_JOURNAL_COLUMNS]);
  // PS-RV02: name-only evidence is never ready; typed + unique index is.
  const nameOnly = providerSwapJournalSchemaDiagnostic([...PROVIDER_SWAP_JOURNAL_COLUMNS]);
  assert.equal(nameOnly.schemaReady, false);
  assert.equal(nameOnly.typesVerified, false);
  const typedRows = PROVIDER_SWAP_JOURNAL_COLUMNS.map((c) => ({
    column_name: c, data_type: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c],
    numeric_precision: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric" ? 36 : null,
    numeric_scale: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric" ? 18 : null }));
  const uniq = [{ indexname: "provider_swap_intents_idempotency_idx",
    indexdef: "CREATE UNIQUE INDEX provider_swap_intents_idempotency_idx ON public.provider_swap_intents USING btree (idempotency_key)" },
  { indexname: "provider_swap_intents_settlement_tx_uidx", indexdef: "CREATE UNIQUE INDEX provider_swap_intents_settlement_tx_uidx ON public.provider_swap_intents USING btree (regexp_replace(lower(coalesce(payout_tx, refund_tx)), '^0x', '')) WHERE coalesce(payout_tx, refund_tx) IS NOT NULL" }];
  const ready = providerSwapJournalSchemaDiagnostic(typedRows, uniq);
  assert.equal(ready.schemaReady, true);
  assert.equal(ready.typesVerified, true);
  assert.equal(ready.indexVerified, true);
  const wrongType = providerSwapJournalSchemaDiagnostic(
    typedRows.map((r) => r.column_name === "amount" ? { ...r, data_type: "text" } : r), uniq);
  assert.equal(wrongType.schemaReady, false);
  assert.ok(wrongType.typeMismatches.some((m) => m.startsWith("amount:")));
  const noIndex = providerSwapJournalSchemaDiagnostic(typedRows, []);
  assert.equal(noIndex.schemaReady, false);
  assert.equal(noIndex.indexVerified, false);
  const partial = providerSwapJournalSchemaDiagnostic(
    PROVIDER_SWAP_JOURNAL_COLUMNS.filter((c) => c !== "accepted_output"));
  assert.deepEqual(partial.missingColumns, ["accepted_output"]);

  // Concurrent same-key submits: exactly one provider call.
  const ex = fakeExecutor();
  const store = createJournalProviderSwapStore(ex);
  const { calls, clients } = mockClients();
  const adapters = createProviderSwapAdapters(clients);
  const [a, b] = await Promise.all([
    run({ store, adapters }), run({ store, adapters }),
  ]);
  assert.equal(calls.length, 1);
  assert.ok(a.ok || b.ok);
});

test("PS-03/PS-06 interrupted/unknown preserved, no blind retry or fallback", async () => {
  const ex = fakeExecutor();
  const store = createJournalProviderSwapStore(ex);
  const { calls, clients } = mockClients({ throw: new Error("socket reset") });
  const adapters = createProviderSwapAdapters(clients);
  const first = await run({ store, adapters });
  assert.equal(first.code, "PROVIDER_SWAP_UNKNOWN_SUBMISSION");
  assert.equal(first.orderCreated, "unknown");
  assert.equal(first.retrySafe, false);
  const again = await run({ store, adapters });
  assert.equal(again.orderCreated, "unknown");
  assert.equal(again.retrySafe, false);
  assert.equal(calls.length, 1);
  // Definite rejection is the only false assertion.
  const rejected = await run({
    adapters: createProviderSwapAdapters(
      mockClients({ result: { ok: false, error: "pair disabled", status: 422 } }).clients) });
  assert.equal(rejected.orderCreated, false);
  // Route generic catch must not assert non-creation.
  const route = read("../src/routes/letsexchange.ts");
  assert.ok(route.includes('orderCreated: "unknown", retrySafe: false'));
  assert.ok(!route.includes('error: "Failed to reach exchange provider", orderCreated: false'));
});

test("PS-04 gate configs: disabled/malformed/apparently-enabled; caps ceiling", () => {
  for (const env of [{}, { PROVIDER_SWAP_EXECUTION_ENABLED: "true" },
    { PROVIDER_SWAP_EXECUTION_ENABLED: "TRUE", TRADING_KILL_SWITCH: "false" },
    { PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "true" },
    { PROVIDER_SWAP_EXECUTION_ENABLED: " true", TRADING_KILL_SWITCH: "false" }]) {
    assert.equal(providerSwapExecutionDecision(env).allowed, false, JSON.stringify(env));
  }
  // PS-ENV-01/03: enabled+released alone never authorises; production
  // environment + complete preflight are mandatory.
  assert.equal(providerSwapExecutionDecision(
    { PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false" }).allowed, false);
  assert.equal(providerSwapExecutionDecision({ PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false",
      NODE_ENV: "production", BUILD_COMMIT_SHA: "82edc81",
      PROVIDER_SWAP_WALLET_ALLOWLIST: "0x1111111111111111111111111111111111111111",
      PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
      SIMPLESWAP_API_KEY: "present-name-only" }).allowed, false); // H2: schema evidence also required
  // Independent allowlists: missing denies; caps cannot be raised past 25/50.
  const v = validateProviderSwapRequest(base, NOW).value;
  const noLists = validateProviderSwapEnvelope({
    value: v, valuation: envelope.valuation, env: {}, now: NOW });
  assert.equal(noLists.ok, false);
  const raised = validateProviderSwapEnvelope({
    value: v, valuation: envelope.valuation, now: NOW,
    env: { ...envelope.env, PROVIDER_SWAP_MAX_ORDER_USD: "1000" } });
  assert.equal(raised.code, "PROVIDER_SWAP_CAP_CONFIG_INVALID");
  // Sibling parity source anchors.
  const swap = read("../src/routes/swap.ts");
  assert.ok(swap.includes('router.post("/swap/execute"'));
  assert.ok(swap.includes("PROVIDER_SWAP_ROUTE_DISABLED"));
  assert.ok(swap.includes("PROVIDER_SWAP_LEGACY_STATUS_DISABLED"));
  assert.ok(swap.includes("canExecute: false"));
  const le = read("../src/routes/letsexchange.ts");
  assert.ok(le.includes("PROVIDER_VENUE_CLOSED"));
  assert.ok(le.includes('executionStatus: "quote_only"'));
});

test("PS-05/PS-07 pairs wording and deposit disclosure gating anchors", () => {
  const le = read("../src/routes/letsexchange.ts");
  assert.ok(le.includes("Exchange creation is currently unavailable"));
  assert.ok(le.includes("executablePairs membership is not execution authorisation"));
  assert.ok(le.includes("result.duplicate !== true"));
  assert.ok(le.includes("fundingAllowed ? intent.depositAddress : null"));
  assert.ok(le.includes("fresh_provider_status_required"));
});

test("PS-RV01 readyToEnable requires every flip prerequisite", () => {
  assert.equal(providerSwapPreflight({}).readyToEnable, false);
  assert.equal(providerSwapPreflight({ SIMPLESWAP_API_KEY: "x" }).readyToEnable, false);
  const full = {
    PROVIDER_SWAP_EXECUTION_ENABLED: "false", TRADING_KILL_SWITCH: "false",
    PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
    PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
    SIMPLESWAP_API_KEY: "x", BUILD_COMMIT_SHA: "61f55deed0232882349102f943d9a52f1d3b103e",
  };
  assert.equal(providerSwapPreflight(full).readyToEnable, true);
  assert.deepEqual(providerSwapPreflight(full).blockers, []);
  for (const drop of ["TRADING_KILL_SWITCH", "PROVIDER_SWAP_WALLET_ALLOWLIST",
      "PROVIDER_SWAP_ROUTE_ALLOWLIST", "SIMPLESWAP_API_KEY", "BUILD_COMMIT_SHA"]) {
    const env = { ...full }; delete env[drop];
    const out = providerSwapPreflight(env);
    assert.equal(out.readyToEnable, false, drop);
    assert.ok(out.blockers.length >= 1, drop);
  }
  // Allowlisted ChangeNOW without env key (DB fallback unverified) blocks.
  const cn = providerSwapPreflight({ ...full,
    PROVIDER_SWAP_ROUTE_ALLOWLIST: "changenow:ETH/ETH>USDT/ERC20" });
  assert.equal(cn.readyToEnable, false);
  assert.ok(cn.blockers.some((b) => b.startsWith("CHANGENOW_API_KEY:")));
  // Changelly needs both key names.
  const cl = providerSwapPreflight({ ...full, CHANGELLY_API_KEY: "x",
    PROVIDER_SWAP_ROUTE_ALLOWLIST: "changelly:ETH/ETH>USDT/ERC20" });
  assert.equal(cl.readyToEnable, false);
  assert.ok(cl.blockers.some((b) => b.startsWith("CHANGELLY_PRIVATE_KEY:")));
});

test("PS-RV02/EX-RV01 admin diagnostic + readiness sequence guards", () => {
  const admin = read("../src/routes/admin.ts");
  assert.ok(admin.includes("table_schema = current_schema()"));
  assert.ok(admin.includes('status: "unavailable"'));
  assert.ok(admin.includes("journalSchema.schemaReady === true"));
  const panel = readFileSync(new URL(
    "../../bsv-dex/src/components/LetsExchangePanel.tsx", import.meta.url), "utf8");
  assert.ok(panel.includes("mine === seq"));
});
