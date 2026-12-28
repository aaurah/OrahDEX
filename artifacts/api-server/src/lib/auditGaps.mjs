/**
 * auditGaps.mjs — truthful readiness/catalog/build-identity helpers
 * (29 Dec 2026 read-only audit gaps). Pure functions, no secrets.
 */

const COMMIT_ENV = ["BUILD_COMMIT_SHA", "GIT_COMMIT_SHA", "SOURCE_COMMIT_SHA"];

/** Public deployed-build identity. Only a validated hex commit is echoed. */
export function buildIdentity(env = {}) {
  for (const name of COMMIT_ENV) {
    const value = String(env?.[name] ?? "").trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(value)) {
      return { commit: value, commitShort: value.slice(0, 7), configured: true, sourceEnv: name };
    }
  }
  return {
    commit: null, commitShort: null, configured: false, sourceEnv: null,
    warning: "Deployed build commit is not configured; set BUILD_COMMIT_SHA at publish time to prove which Main is live.",
  };
}

/**
 * Catalog stats must never present an empty/never-synced provider catalog
 * as a real zero-coin market, and must distinguish provider catalog pairs
 * (display/quote) from executable orderbook pairs.
 */
export function catalogStats({ coins, pairs, running = false, lastSyncAt = null, lastSyncError = null,
  source = "simpleswap", stale = null, ageMs = null } = {}) {
  const c = Number.isFinite(Number(coins)) ? Number(coins) : 0;
  const p = Number.isFinite(Number(pairs)) ? Number(pairs) : 0;
  const populated = c > 0 && p > 0;
  // Rows of unknown age (e.g. pre-restart) are not presented as fresh.
  const isStale = stale === null ? (populated && !lastSyncAt) : Boolean(stale);
  const available = populated && !isStale;
  const reason = available ? null
    : running && !populated ? "catalog_sync_running"
    : lastSyncError && !populated ? "catalog_sync_failed"
    : c === 0 && p === 0 ? "catalog_empty_never_synced"
    : !populated ? "catalog_partial"
    : lastSyncError ? "catalog_sync_failed"
    : "catalog_stale";
  return {
    coins: c, pairs: p, running: Boolean(running), lastSyncAt, lastSyncError,
    source, stale: isStale, ageMs,
    available, reason,
    providerCatalogCoins: c,
    providerCatalogPairs: p,
    // Not derivable from the provider catalog; readiness/orderbook is the
    // only source. Null = not claimed here, never a fake executable count.
    executableOrderbookPairs: null,
    note: "Provider catalog pairs are display/quote listings, not executable orderbook liquidity.",
  };
}

function parseDecimalRaw(value) {
  if (value === null || value === undefined || value === "") return null;
  const s = String(value).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(18, "0").slice(0, 18);
  return BigInt(m[1]) * 10n ** 18n + BigInt(frac || "0");
}
function formatRaw(raw) {
  const whole = raw / 10n ** 18n;
  const frac = String(raw % 10n ** 18n).padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

/**
 * Aggregate executed-notional headroom mirroring order admission:
 * rows with fills or in-flight settlement count; value is
 * COALESCE(total, filled_quantity * price) for buys (an upper bound);
 * a NULL-total sell/in-flight row is UNKNOWN (ER-R01) and
 * makes its scope unreliable (fail-closed), never zero.
 */
export function evaluateAggregateHeadroom(rows, { quoteAsset, systemCap, walletCap, walletAddress } = {}) {
  const quote = String(quoteAsset ?? "").toUpperCase();
  const wallet = walletAddress ? String(walletAddress).toLowerCase() : null;
  let systemUsed = 0n, walletUsed = 0n, systemUnknown = 0, walletUnknown = 0;
  for (const row of rows ?? []) {
    const symbolQuote = String(row?.symbol ?? "").split("/")[1]?.toUpperCase();
    if (quote && symbolQuote !== quote) continue;
    const filled = parseDecimalRaw(row?.filledQuantity ?? row?.filled_quantity);
    const inFlight = row?.status === "processing" || row?.status === "settlement_pending";
    if (!((filled !== null && filled > 0n) || inFlight)) continue;
    const total = parseDecimalRaw(row?.total);
    const price = parseDecimalRaw(row?.price);
    // ER-R01: filled x limit bounds a buy only; a NULL-total sell fill
    // (executes at/above limit) or in-flight row is unknown.
    const unknownTotal = total === null &&
      ((filled !== null && filled > 0n && String(row?.side ?? "").toLowerCase() === "sell") || inFlight);
    const value = unknownTotal ? null
      : total ?? (filled !== null && price !== null ? (filled * price + 10n ** 18n - 1n) / 10n ** 18n : null);
    const isWallet = wallet !== null &&
      String(row?.walletAddress ?? row?.wallet_address ?? "").toLowerCase() === wallet;
    if (value === null) {
      systemUnknown++;
      if (isWallet) walletUnknown++;
      continue;
    }
    systemUsed += value;
    if (isWallet) walletUsed += value;
  }
  const scope = (cap, used, unknown, supplied = true) => {
    const capRaw = parseDecimalRaw(cap);
    const reliable = supplied && capRaw !== null && unknown === 0;
    return {
      cap: cap ?? null,
      used: formatRaw(used),
      headroom: reliable ? formatRaw(capRaw > used ? capRaw - used : 0n) : null,
      unknownCount: unknown,
      reliable,
      reason: reliable ? null
        : !supplied ? "wallet_not_supplied"
        : capRaw === null ? "aggregate_cap_not_configured"
        : "aggregate_prior_unknown_rows",
    };
  };
  return {
    quoteAsset: quote || null,
    snapshotOnly: true,
    system: scope(systemCap, systemUsed, systemUnknown),
    wallet: scope(walletCap, walletUsed, walletUnknown, wallet !== null),
  };
}
