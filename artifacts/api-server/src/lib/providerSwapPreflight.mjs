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
 *  key (or "db_fallback"), never the value. */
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
  return "db_fallback";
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
  // present; ChangeNOW DB fallback cannot be verified here, so it blocks.
  const routeRaw = present(map, "PROVIDER_SWAP_ROUTE_ALLOWLIST")
    ? envGet(map, "PROVIDER_SWAP_ROUTE_ALLOWLIST") : "";
  const venues = new Set(routeRaw.split(",").map((x) => x.trim().split(":")[0]).filter(Boolean));
  if (venues.has("simpleswap") && !bn("SIMPLESWAP_API_KEY").present)
    blockers.push("SIMPLESWAP_API_KEY:missing_for_allowlisted_venue");
  if (venues.has("changenow") && changeNowKeySource(env) === "db_fallback")
    blockers.push("CHANGENOW_API_KEY:missing_for_allowlisted_venue_db_fallback_unverified");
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

/** PS-03 expected journal columns (lib/db provider_swap_intents). */
export const PROVIDER_SWAP_JOURNAL_COLUMNS = Object.freeze([
  "idempotency_key", "fingerprint", "state", "venue", "coin_from",
  "network_from", "coin_to", "network_to", "amount", "estimated_output",
  "accepted_output", "min_received", "quote_expires_at", "recipient",
  "refund_address", "provider_id", "deposit_address", "deposit_extra_id",
  "provider_error", "owner_wallet", "amount_usd", "created_at", "updated_at",
]);

/** Expected information_schema data_type per journal column (0004/0005/0008). */
export const PROVIDER_SWAP_JOURNAL_COLUMN_TYPES = Object.freeze({
  idempotency_key: "text", fingerprint: "text", state: "text", venue: "text",
  coin_from: "text", network_from: "text", coin_to: "text", network_to: "text",
  amount: "numeric", estimated_output: "numeric", accepted_output: "numeric",
  min_received: "numeric", quote_expires_at: "timestamp without time zone",
  recipient: "text", refund_address: "text", provider_id: "text",
  deposit_address: "text", deposit_extra_id: "text", provider_error: "text",
  owner_wallet: "text", amount_usd: "numeric",
  created_at: "timestamp without time zone",
  updated_at: "timestamp without time zone",
});

/** Read-only schema diagnostic over information_schema rows for the
 *  CURRENT schema. Accepts column-name strings or {column_name, data_type}
 *  rows; typed rows are type-checked. `indexes` (optional) is a list of
 *  {indexname, indexdef} — the unique idempotency index must be verified
 *  before schemaReady when index info is supplied. Never creates/alters. */
export function providerSwapJournalSchemaDiagnostic(columns, indexes) {
  const rows = (Array.isArray(columns) ? columns : []).map((c) =>
    typeof c === "string"
      ? { name: c.toLowerCase(), type: null }
      : { name: String(c?.column_name ?? "").toLowerCase(),
          type: c?.data_type ? String(c.data_type).toLowerCase() : null });
  const found = new Map(rows.filter((r) => r.name).map((r) => [r.name, r.type]));
  const missingColumns = PROVIDER_SWAP_JOURNAL_COLUMNS.filter((c) => !found.has(c));
  const typeMismatches = PROVIDER_SWAP_JOURNAL_COLUMNS
    .filter((c) => found.get(c) && found.get(c) !== PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c])
    .map((c) => `${c}:${found.get(c)}!=${PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c]}`);
  const typesVerified = PROVIDER_SWAP_JOURNAL_COLUMNS
    .every((c) => found.get(c) === PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c]);
  let indexVerified = null;
  if (Array.isArray(indexes)) {
    indexVerified = indexes.some((i) =>
      /create unique index/i.test(String(i?.indexdef ?? "")) &&
      /\(\s*"?idempotency_key"?\s*\)/.test(String(i?.indexdef ?? "")));
  }
  return {
    table: "provider_swap_intents",
    status: found.size > 0 ? "ok" : "table_missing",
    tablePresent: found.size > 0,
    expectedColumns: [...PROVIDER_SWAP_JOURNAL_COLUMNS],
    missingColumns,
    typeMismatches,
    typesVerified,
    indexVerified,
    // PS-RV02: ready requires positive evidence — typed columns matching
    // AND the unique idempotency index verified. Name-only lists, a
    // missing table, or an unavailable diagnostic are never "ready".
    schemaReady: found.size > 0 && missingColumns.length === 0 &&
      typesVerified && indexVerified === true,
    readOnly: true,
    note: "Diagnostic only — no table is created or modified by this check.",
  };
}
