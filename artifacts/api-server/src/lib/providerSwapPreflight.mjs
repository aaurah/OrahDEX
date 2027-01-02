/**
 * providerSwapPreflight.mjs — PS-02/PS-03 names-only diagnostics.
 *
 * Presence booleans + validation status ONLY. Values, partials, hashes,
 * lengths and auth headers never leave this module: an operator can prove
 * which names are configured without any secret material being exposed.
 * Read-only: nothing here creates/modifies tables or flips any gate.
 */

export const PROVIDER_SWAP_PREFLIGHT_NAMES = Object.freeze([
  "PROVIDER_SWAP_EXECUTION_ENABLED",
  "TRADING_KILL_SWITCH",
  "PROVIDER_SWAP_WALLET_ALLOWLIST",
  "PROVIDER_SWAP_ROUTE_ALLOWLIST",
  "PROVIDER_SWAP_MAX_ORDER_USD",
  "PROVIDER_SWAP_MAX_DAILY_USD",
  "SIMPLESWAP_API_KEY",
  "CHANGENOW_API_KEY",
  "CHANGENOW_API",
  "CHANGELLY_API_KEY",
  "CHANGELLY_PRIVATE_KEY",
  "STEALTHEX_API_KEY",
  "SWAPZONE_API_KEY",
  "CATALOG_SYNC_TOKEN",
  "BUILD_COMMIT_SHA",
]);

/** CFG-CN-01 precedence: CHANGENOW_API_KEY > CHANGENOW_API > legacy
 *  Changenow_API > DB fallback. Returns the NAME that would supply the
 *  key (or "missing"; DB fallback removed, PS-ENV-02), never the value. */
export const CHANGENOW_KEY_NAMES = Object.freeze(
  ["CHANGENOW_API_KEY", "CHANGENOW_API", "Changenow_API"]);
// Scanner triage (9352-9356): env is read through a Map keyed by the
// fixed name lists above — no dynamic object-index sink, and a hostile
// env object cannot smuggle prototype keys into the diagnostic.
const envMap = (env) => new Map(Object.entries(env ?? {}));
const envGet = (map, name) => {
  const v = map.get(name);
  return typeof v === "string" ? v : undefined;
};
export function changeNowKeySource(env = {}) {
  const map = envMap(env);
  for (const name of CHANGENOW_KEY_NAMES) {
    const v = envGet(map, name);
    if (v && v.trim()) return name;
  }
  return "missing";
}

const present = (map, name) => {
  const v = envGet(map, name);
  return typeof v === "string" && v.trim().length > 0;
};

function validationFor(name, map) {
  const raw = envGet(map, name);
  const isPresent = present(map, name);
  switch (name) {
    case "PROVIDER_SWAP_EXECUTION_ENABLED":
      if (!isPresent) return "missing_default_off";
      if (raw === "true") return "valid_enabled";
      if (raw === "false") return "valid_disabled";
      return "invalid_fail_closed";
    case "TRADING_KILL_SWITCH":
      if (!isPresent) return "missing_fail_closed_halted";
      if (raw === "false") return "valid_released";
      if (raw === "true") return "valid_halted";
      return "invalid_fail_closed_halted";
    case "PROVIDER_SWAP_WALLET_ALLOWLIST": {
      if (!isPresent) return "missing_denies_all";
      const entries = raw.split(",").map((x) => x.trim()).filter(Boolean);
      return entries.length && entries.every((x) => /^0x[0-9a-fA-F]{40}$/.test(x))
        ? "valid" : "invalid_denies_all";
    }
    case "PROVIDER_SWAP_ROUTE_ALLOWLIST": {
      if (!isPresent) return "missing_denies_all";
      const entries = raw.split(",").map((x) => x.trim()).filter(Boolean);
      const route = /^(simpleswap|changenow|changelly):[A-Za-z0-9]+\/[A-Za-z0-9]+>[A-Za-z0-9]+\/[A-Za-z0-9]+$/;
      return entries.length && entries.every((x) => route.test(x))
        ? "valid" : "invalid_denies_all";
    }
    case "PROVIDER_SWAP_MAX_ORDER_USD":
    case "PROVIDER_SWAP_MAX_DAILY_USD": {
      const ceiling = name === "PROVIDER_SWAP_MAX_ORDER_USD" ? 25 : 50;
      if (!isPresent) return "missing_default_applies";
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 && n <= ceiling
        ? "valid" : "invalid_fail_closed";
    }
    case "BUILD_COMMIT_SHA":
      if (!isPresent) return "missing";
      return /^[0-9a-f]{7,64}$/i.test(raw.trim()) ? "valid" : "invalid";
    default:
      // Secret names: presence only, no format/length probing.
      return isPresent ? "present" : "missing";
  }
}

/** Names-only preflight. Safe to log/return to an authenticated admin. */
export function providerSwapPreflight(env = {}) {
  const map = envMap(env);
  const entries = PROVIDER_SWAP_PREFLIGHT_NAMES.map((name) => ({
    name,
    present: present(map, name),
    validation: validationFor(name, map),
  }));
  const byName = new Map(entries.map((e) => [e.name, e]));
  const bn = (n) => byName.get(n);
  // PS-RV01: readyToEnable means EVERY flip prerequisite is in place —
  // missing allowlists/keys/kill-release block, not just invalid values.
  // A present key alone, or an empty env, is never "ready".
  const blockers = [];
  const exec = bn("PROVIDER_SWAP_EXECUTION_ENABLED").validation;
  if (exec === "invalid_fail_closed") blockers.push("PROVIDER_SWAP_EXECUTION_ENABLED:invalid_fail_closed");
  if (bn("TRADING_KILL_SWITCH").validation !== "valid_released")
    blockers.push(`TRADING_KILL_SWITCH:${bn("TRADING_KILL_SWITCH").validation}`);
  for (const name of ["PROVIDER_SWAP_WALLET_ALLOWLIST", "PROVIDER_SWAP_ROUTE_ALLOWLIST"])
    if (bn(name).validation !== "valid") blockers.push(`${name}:${bn(name).validation}`);
  for (const name of ["PROVIDER_SWAP_MAX_ORDER_USD", "PROVIDER_SWAP_MAX_DAILY_USD"])
    if (!["valid", "missing_default_applies"].includes(bn(name).validation))
      blockers.push(`${name}:${bn(name).validation}`);
  if (bn("BUILD_COMMIT_SHA").validation !== "valid")
    blockers.push(`BUILD_COMMIT_SHA:${bn("BUILD_COMMIT_SHA").validation}`);
  // Every venue named in the route allowlist must have its key name(s)
  // present in env; there is no DB credential fallback (PS-ENV-02).
  const routeRaw = present(map, "PROVIDER_SWAP_ROUTE_ALLOWLIST")
    ? envGet(map, "PROVIDER_SWAP_ROUTE_ALLOWLIST") : "";
  const venues = new Set(routeRaw.split(",").map((x) => x.trim().split(":")[0]).filter(Boolean));
  if (venues.has("simpleswap") && !bn("SIMPLESWAP_API_KEY").present)
    blockers.push("SIMPLESWAP_API_KEY:missing_for_allowlisted_venue");
  if (venues.has("changenow") && changeNowKeySource(env) === "missing")
    blockers.push("CHANGENOW_API_KEY:missing_for_allowlisted_venue");
  if (venues.has("changelly")) {
    if (!bn("CHANGELLY_API_KEY").present)
      blockers.push("CHANGELLY_API_KEY:missing_for_allowlisted_venue");
    if (!bn("CHANGELLY_PRIVATE_KEY").present)
      blockers.push("CHANGELLY_PRIVATE_KEY:missing_for_allowlisted_venue");
  }
  return {
    entries,
    changeNowKeySource: changeNowKeySource(env),
    executionEnabled: exec === "valid_enabled",
    // configurationReady: config complete, independent of kill/execution
    // switches. readyToEnable additionally requires kill released.
    // Neither is execution authorisation.
    configurationReady: blockers.every((b) => b.startsWith("TRADING_KILL_SWITCH:")),
    killSwitchHalted: bn("TRADING_KILL_SWITCH").validation !== "valid_released",
    // PS-RV01B: this module verifies env names only. It cannot verify the
    // journal schema, live venue behaviour or operator drills, so its
    // ready flag is env-scoped and flipReady is always false here. The
    // admin route combines env + schema evidence for the combined flag.
    envReadyToEnable: blockers.length === 0,
    schemaVerified: false,
    flipReady: false,
    readyToEnableScope: "env_only",
    readyToEnable: blockers.length === 0,
    blockers,
    note: "Names/presence/validation only — no values. Provider-supported route is not execution authorisation.",
  };
}

/** Migration 0013 settlement-evidence columns (PS-PAY-02). Execution must
 *  never flip ready without these: terminal payout/refund evidence is
 *  persisted in them, so a pre-0013 journal cannot record settlement. */
export const PROVIDER_SWAP_SETTLEMENT_COLUMNS = Object.freeze([
  "payout_tx", "payout_amount", "refund_tx", "refund_amount",
  "settlement_status", "settlement_verified_at",
  // R31 T2b migration 0014: verified funded amount + refund cap.
  "funded_amount", "max_refund_fee", "funded_tx", "funded_source",
  "funded_verified_at",
]);

/** PS-03 expected journal columns (lib/db provider_swap_intents, incl. 0013). */
export const PROVIDER_SWAP_JOURNAL_COLUMNS = Object.freeze([
  "idempotency_key", "fingerprint", "state", "venue", "coin_from",
  "network_from", "coin_to", "network_to", "amount", "estimated_output",
  "accepted_output", "min_received", "quote_expires_at", "recipient",
  "refund_address", "provider_id", "deposit_address", "deposit_extra_id",
  "provider_error", "owner_wallet", "amount_usd",
  ...PROVIDER_SWAP_SETTLEMENT_COLUMNS,
  "created_at", "updated_at",
]);

/** Expected information_schema data_type per journal column
 *  (0004/0005/0008/0013; `timestamp` = without time zone). */
export const PROVIDER_SWAP_JOURNAL_COLUMN_TYPES = Object.freeze({
  idempotency_key: "text", fingerprint: "text", state: "text", venue: "text",
  coin_from: "text", network_from: "text", coin_to: "text", network_to: "text",
  amount: "numeric", estimated_output: "numeric", accepted_output: "numeric",
  min_received: "numeric", quote_expires_at: "timestamp without time zone",
  recipient: "text", refund_address: "text", provider_id: "text",
  deposit_address: "text", deposit_extra_id: "text", provider_error: "text",
  owner_wallet: "text", amount_usd: "numeric",
  payout_tx: "text", payout_amount: "numeric",
  refund_tx: "text", refund_amount: "numeric",
  settlement_status: "text",
  settlement_verified_at: "timestamp without time zone",
  funded_amount: "numeric", max_refund_fee: "numeric",
  funded_tx: "text", funded_source: "text",
  funded_verified_at: "timestamp without time zone",
  created_at: "timestamp without time zone",
  updated_at: "timestamp without time zone",
});

/** Every numeric journal column is numeric(36, 18) in its migration
 *  (0004/0005/0008/0013). A bare `numeric` or narrower precision/scale
 *  would silently round payout/refund amounts, so it is not ready. */
export const PROVIDER_SWAP_JOURNAL_NUMERIC_PRECISION = 36;
export const PROVIDER_SWAP_JOURNAL_NUMERIC_SCALE = 18;

/** Read-only schema diagnostic over information_schema rows for the
 *  CURRENT schema. Accepts column-name strings or {column_name, data_type,
 *  numeric_precision, numeric_scale} rows; typed rows are type-checked,
 *  and numeric columns must prove numeric(36, 18) precision/scale.
 *  `indexes` (optional) is a list of {indexname, indexdef} — the unique
 *  idempotency index must be verified before schemaReady when index info
 *  is supplied. Never creates/alters. */
export function providerSwapJournalSchemaDiagnostic(columns, indexes) {
  const rows = (Array.isArray(columns) ? columns : []).map((c) =>
    typeof c === "string"
      ? { name: c.toLowerCase(), type: null, precision: null, scale: null }
      : { name: String(c?.column_name ?? "").toLowerCase(),
          type: c?.data_type ? String(c.data_type).toLowerCase() : null,
          precision: c?.numeric_precision == null ? null : Number(c.numeric_precision),
          scale: c?.numeric_scale == null ? null : Number(c.numeric_scale) });
  const found = new Map(rows.filter((r) => r.name).map((r) => [r.name, r]));
  const columnOk = (c) => {
    const row = found.get(c);
    if (!row || row.type !== PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c]) return false;
    if (row.type === "numeric") {
      return row.precision === PROVIDER_SWAP_JOURNAL_NUMERIC_PRECISION &&
        row.scale === PROVIDER_SWAP_JOURNAL_NUMERIC_SCALE;
    }
    return true;
  };
  const describe = (row) => row.type === "numeric" && row.precision != null
    ? `numeric(${row.precision},${row.scale})` : row.type;
  const expectedDescribe = (c) =>
    PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric"
      ? `numeric(${PROVIDER_SWAP_JOURNAL_NUMERIC_PRECISION},${PROVIDER_SWAP_JOURNAL_NUMERIC_SCALE})`
      : PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c];
  const missingColumns = PROVIDER_SWAP_JOURNAL_COLUMNS.filter((c) => !found.has(c));
  const typeMismatches = PROVIDER_SWAP_JOURNAL_COLUMNS
    .filter((c) => found.get(c)?.type && !columnOk(c))
    .map((c) => `${c}:${describe(found.get(c))}!=${expectedDescribe(c)}`);
  const typesVerified = PROVIDER_SWAP_JOURNAL_COLUMNS.every(columnOk);
  const missingSettlementColumns = PROVIDER_SWAP_SETTLEMENT_COLUMNS
    .filter((c) => !found.has(c));
  // H2: migration 0013 evidence, separately named so flip readiness and
  // the execution decision can require it explicitly, not by implication.
  const settlementSchemaReady = PROVIDER_SWAP_SETTLEMENT_COLUMNS.every(columnOk);
  let indexVerified = null;
  if (Array.isArray(indexes)) {
    const defs = indexes.map((i) => String(i?.indexdef ?? ""));
    indexVerified = defs.some((d) =>
      /create unique index/i.test(d) &&
      /\(\s*"?idempotency_key"?\s*\)/.test(d))
      // B1: settlement-tx unique index (0014) must also be proven.
      && defs.some((d) => /create unique index/i.test(d)
        && /provider_swap_intents_settlement_tx_uidx/i.test(d)
        && /regexp_replace\(lower\(coalesce\(\s*"?payout_tx"?\s*,\s*"?refund_tx"?\s*\)\)/i.test(d)
        && /where/i.test(d));
  }
  return {
    table: "provider_swap_intents",
    status: found.size > 0 ? "ok" : "table_missing",
    tablePresent: found.size > 0,
    expectedColumns: [...PROVIDER_SWAP_JOURNAL_COLUMNS],
    settlementColumns: [...PROVIDER_SWAP_SETTLEMENT_COLUMNS],
    missingColumns,
    missingSettlementColumns,
    typeMismatches,
    typesVerified,
    settlementSchemaReady,
    indexVerified,
    // PS-RV02/H2: ready requires positive evidence — every typed column
    // matching (0013 settlement columns included) AND the unique
    // idempotency index verified. Name-only lists, a missing table, a
    // pre-0013 journal, or an unavailable diagnostic are never "ready".
    schemaReady: found.size > 0 && missingColumns.length === 0 &&
      typesVerified && settlementSchemaReady && indexVerified === true,
    readOnly: true,
    note: "Diagnostic only — no table is created or modified by this check.",
  };
}
