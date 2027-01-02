import test from "node:test";
import assert from "node:assert/strict";
import {
  providerSwapPreflight, providerSwapJournalSchemaDiagnostic,
  PROVIDER_SWAP_JOURNAL_COLUMNS, PROVIDER_SWAP_JOURNAL_COLUMN_TYPES,
  PROVIDER_SWAP_SETTLEMENT_COLUMNS,
} from "../src/lib/providerSwapPreflight.mjs";
import {
  providerSwapExecutionDecision, spotReadinessGate,
} from "../src/lib/spotTradingFlags.mjs";

// H2 (re-audit 29): preflight schema check was blind to migration 0013
// payout/refund/settlement columns, so flipReady could be true and the
// execution decision could allow creation on a pre-0013 journal whose
// settlement evidence cannot persist. Schema is now authorisation.

const EVM = "0x1111111111111111111111111111111111111111";
const fullEnv = {
  PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false",
  NODE_ENV: "production", BUILD_COMMIT_SHA: "82edc81",
  PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
  PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
  SIMPLESWAP_API_KEY: "test-key",
};
const uniq = [{ indexname: "provider_swap_intents_idempotency_idx",
  indexdef: "CREATE UNIQUE INDEX provider_swap_intents_idempotency_idx ON public.provider_swap_intents USING btree (idempotency_key)" },
  { indexname: "provider_swap_intents_settlement_tx_uidx", indexdef: "CREATE UNIQUE INDEX provider_swap_intents_settlement_tx_uidx ON public.provider_swap_intents USING btree (regexp_replace(lower(coalesce(payout_tx, refund_tx)), '^0x', '')) WHERE coalesce(payout_tx, refund_tx) IS NOT NULL" }];
// information_schema-shaped rows: numeric columns carry precision/scale.
const typedRows = (cols = PROVIDER_SWAP_JOURNAL_COLUMNS) => cols.map((c) => ({
  column_name: c,
  data_type: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c],
  numeric_precision: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric" ? 36 : null,
  numeric_scale: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric" ? 18 : null,
}));
const readySchema = () => providerSwapJournalSchemaDiagnostic(typedRows(), uniq);
const pre0013Schema = () => providerSwapJournalSchemaDiagnostic(
  typedRows(PROVIDER_SWAP_JOURNAL_COLUMNS.filter(
    (c) => !PROVIDER_SWAP_SETTLEMENT_COLUMNS.includes(c))), uniq);

test("H2 diagnostic: all 0013 columns at exact types is ready", () => {
  assert.deepEqual([...PROVIDER_SWAP_SETTLEMENT_COLUMNS],
    ["payout_tx", "payout_amount", "refund_tx", "refund_amount",
     "settlement_status", "settlement_verified_at",
     "funded_amount", "max_refund_fee", "funded_tx", "funded_source",
     "funded_verified_at"]);
  const ready = readySchema();
  assert.equal(ready.schemaReady, true);
  assert.equal(ready.settlementSchemaReady, true);
  assert.equal(ready.typesVerified, true);
  assert.deepEqual(ready.missingSettlementColumns, []);
});

test("H2 diagnostic: pre-0013 journal is never ready / flipReady false", () => {
  const old = pre0013Schema();
  assert.equal(old.tablePresent, true);
  assert.equal(old.schemaReady, false);
  assert.equal(old.settlementSchemaReady, false);
  assert.deepEqual(old.missingSettlementColumns, [...PROVIDER_SWAP_SETTLEMENT_COLUMNS]);
  // Admin flipReady = env ready AND schemaReady: env alone cannot flip.
  const preflight = providerSwapPreflight(fullEnv);
  assert.equal(preflight.envReadyToEnable, true);
  assert.equal(preflight.flipReady, false);
  assert.equal(preflight.readyToEnable === true && old.schemaReady === true, false);
  assert.equal(preflight.readyToEnable === true && readySchema().schemaReady === true, true);
});

test("H2 diagnostic: each missing 0013 column blocks readiness", () => {
  for (const col of PROVIDER_SWAP_SETTLEMENT_COLUMNS) {
    const d = providerSwapJournalSchemaDiagnostic(
      typedRows(PROVIDER_SWAP_JOURNAL_COLUMNS.filter((c) => c !== col)), uniq);
    assert.equal(d.schemaReady, false, col);
    assert.equal(d.settlementSchemaReady, false, col);
    assert.deepEqual(d.missingSettlementColumns, [col], col);
  }
});

test("H2 diagnostic: wrong 0013 types / numeric precision block readiness", () => {
  const mutate = (col, patch) => providerSwapJournalSchemaDiagnostic(
    typedRows().map((r) => r.column_name === col ? { ...r, ...patch } : r), uniq);
  for (const [col, patch] of [
    ["payout_tx", { data_type: "numeric", numeric_precision: 36, numeric_scale: 18 }],
    ["refund_tx", { data_type: "character varying" }],
    ["settlement_status", { data_type: "integer" }],
    ["settlement_verified_at", { data_type: "timestamp with time zone" }],
    ["payout_amount", { data_type: "text", numeric_precision: null, numeric_scale: null }],
    ["refund_amount", { data_type: "double precision", numeric_precision: null, numeric_scale: null }],
    // numeric but wrong precision/scale would round settlement amounts.
    ["payout_amount", { numeric_precision: 36, numeric_scale: 2 }],
    ["refund_amount", { numeric_precision: 18, numeric_scale: 18 }],
    // numeric with no precision evidence is unverified, not ready.
    ["payout_amount", { numeric_precision: null, numeric_scale: null }],
  ]) {
    const d = mutate(col, patch);
    assert.equal(d.schemaReady, false, `${col} ${JSON.stringify(patch)}`);
    assert.equal(d.settlementSchemaReady, false, col);
    assert.ok(d.typeMismatches.some((m) => m.startsWith(`${col}:`)), col);
  }
});

test("H2 decision: env-ready without schema evidence fails closed", () => {
  const noEvidence = providerSwapExecutionDecision(fullEnv);
  assert.equal(noEvidence.allowed, false);
  assert.equal(noEvidence.code, "PROVIDER_SWAP_SCHEMA_UNVERIFIED");
  assert.equal(noEvidence.orderCreated, false);
  assert.equal(noEvidence.retrySafe, true);
  // Partial/forged-shaped evidence is not evidence.
  for (const evidence of [null, {}, { schemaReady: true },
    { settlementSchemaReady: true },
    { schemaReady: true, settlementSchemaReady: false },
    { schemaReady: "true", settlementSchemaReady: "true" }]) {
    const d = providerSwapExecutionDecision(fullEnv, evidence);
    assert.equal(d.allowed, false, JSON.stringify(evidence));
    assert.equal(d.code, "PROVIDER_SWAP_SCHEMA_UNVERIFIED");
  }
  // Pre-0013 diagnostic blocks with named missing columns.
  const old = providerSwapExecutionDecision(fullEnv, pre0013Schema());
  assert.equal(old.allowed, false);
  assert.equal(old.code, "PROVIDER_SWAP_SCHEMA_UNVERIFIED");
  assert.ok(old.blockers.includes("missing_column:payout_tx"));
  assert.ok(old.blockers.includes("missing_column:settlement_verified_at"));
});

test("H2 decision: verified schema allows; kill/off still beat schema", () => {
  assert.equal(providerSwapExecutionDecision(fullEnv, readySchema()).allowed, true);
  assert.equal(providerSwapExecutionDecision(
    { ...fullEnv, TRADING_KILL_SWITCH: "true" }, readySchema()).code,
    "SPOT_KILL_SWITCH_ACTIVE");
  assert.equal(providerSwapExecutionDecision(
    { ...fullEnv, PROVIDER_SWAP_EXECUTION_ENABLED: "false" }, readySchema()).code,
    "PROVIDER_SWAP_EXECUTION_DISABLED");
  assert.equal(providerSwapExecutionDecision(
    { ...fullEnv, NODE_ENV: "development" }, readySchema()).code,
    "PROVIDER_SWAP_ENVIRONMENT_MISMATCH");
});

test("H2 middleware: schema provider required, latent routes stay dead", async () => {
  const drive = async (gate, path) => {
    let status = null, body = null, nexted = false;
    await gate({ method: "POST", path, body: {} },
      { status(c) { status = c; return { json(b) { body = b; } }; } },
      () => { nexted = true; });
    return { status, body, nexted };
  };
  // Flipped env, no schema wiring: journal route closed.
  const unwired = spotReadinessGate(() => fullEnv);
  const blocked = await drive(unwired, "/provider-swap/exchange");
  assert.equal(blocked.status, 503);
  assert.equal(blocked.body.code, "PROVIDER_SWAP_SCHEMA_UNVERIFIED");
  assert.equal(blocked.nexted, false);
  // Wired with verified schema: journal route proceeds, latent routes 503.
  const wired = spotReadinessGate(() => fullEnv, {
    providerSwapSchemaDecision: async () =>
      providerSwapExecutionDecision(fullEnv, readySchema()),
  });
  assert.equal((await drive(wired, "/provider-swap/exchange")).nexted, true);
  for (const p of ["/swap/execute", "/buy/execute", "/external-swap/execute"]) {
    const r = await drive(wired, p);
    assert.equal(r.status, 503, p);
    assert.equal(r.body.code, "PROVIDER_SWAP_ROUTE_DISABLED", p);
  }
  // Schema fetch failure fails closed, never next().
  const failing = spotReadinessGate(() => fullEnv, {
    providerSwapSchemaDecision: async () => { throw new Error("db down"); },
  });
  const failed = await drive(failing, "/provider-swap/exchange");
  assert.equal(failed.status, 503);
  assert.equal(failed.body.code, "PROVIDER_SWAP_SCHEMA_UNVERIFIED");
  // Pinned off: schema provider is never consulted (no DB hit).
  let consulted = false;
  const off = spotReadinessGate(() => ({}), {
    providerSwapSchemaDecision: async () => { consulted = true; return { allowed: true }; },
  });
  assert.equal((await drive(off, "/provider-swap/exchange")).status, 503);
  assert.equal(consulted, false);
});
