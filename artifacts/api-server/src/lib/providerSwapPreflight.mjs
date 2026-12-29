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
export function changeNowKeySource(env = {}) {
  for (const name of CHANGENOW_KEY_NAMES) {
    if (typeof env?.[name] === "string" && env[name].trim()) return name;
  }
  return "db_fallback";
}

const present = (env, name) =>
  typeof env?.[name] === "string" && env[name].trim().length > 0;

function validationFor(name, env) {
  const raw = env?.[name];
  const isPresent = present(env, name);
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
  const entries = PROVIDER_SWAP_PREFLIGHT_NAMES.map((name) => ({
    name,
    present: present(env, name),
    validation: validationFor(name, env),
  }));
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  return {
    entries,
    changeNowKeySource: changeNowKeySource(env),
    executionEnabled: byName.PROVIDER_SWAP_EXECUTION_ENABLED.validation === "valid_enabled",
    killSwitchHalted: byName.TRADING_KILL_SWITCH.validation !== "valid_released",
    // Ready only when every execution prerequisite validates; a present
    // key alone never authorises creation.
    readyToEnable: entries.every((e) =>
      !["invalid_fail_closed", "invalid_fail_closed_halted", "invalid_denies_all", "invalid"]
        .includes(e.validation)),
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

/** Read-only schema diagnostic over an information_schema column list.
 *  Never creates or alters anything; missing table/columns just report. */
export function providerSwapJournalSchemaDiagnostic(columns) {
  const found = new Set((Array.isArray(columns) ? columns : [])
    .map((c) => String(c ?? "").toLowerCase()));
  const missingColumns = PROVIDER_SWAP_JOURNAL_COLUMNS.filter((c) => !found.has(c));
  return {
    table: "provider_swap_intents",
    tablePresent: found.size > 0,
    expectedColumns: [...PROVIDER_SWAP_JOURNAL_COLUMNS],
    missingColumns,
    schemaReady: found.size > 0 && missingColumns.length === 0,
    readOnly: true,
    note: "Diagnostic only — no table is created or modified by this check.",
  };
}
