/**
 * marketCatalogTruth.mjs — MKT/CAT/TOK/PRC closure helpers.
 *
 * Pure, dependency-light logic shared by /markets, /markets/search,
 * /markets/catalog and compact rows so pagination totals, ETags, price
 * provenance and readiness labels cannot drift between endpoints.
 *
 * Invariants:
 *  - Payloads are bounded: default 100 rows, hard max 500 (MKT-PERF-01).
 *  - X-Total-Count is the filtered total BEFORE slicing (MKT-01).
 *  - ETags hash every displayed field of the slice + total (MKT-03);
 *    a change to any displayed field changes the ETag, no false 304.
 *  - A symbol-keyed / cross / fallback / nominal price is a reference,
 *    never observed, and never inherits to an unrelated contract
 *    (MKT-02/MKT-05/PRC-01/TOK-01).
 *  - Listed/configured/enabled is not tradable: catalogListed,
 *    identityVerified, providerRouteVerified and executionReady are
 *    separate, and executionReady is false here (MKT-04/CAT-02/CAT-03).
 *    Real execution readiness comes only from the gated trading /
 *    provider-swap readiness endpoints, never from a catalog row.
 */
import { createHash } from "node:crypto";

export const MARKETS_DEFAULT_LIMIT = 100;
export const MARKETS_MAX_LIMIT = 500;
export const MARKETS_MAX_OFFSET = 1_000_000;

function boundedInt(raw, fallback, min, max) {
  const n = typeof raw === "number" ? raw : parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** Parse ?limit/?offset with hard bounds. Invalid/negative never widens. */
export function parseMarketPagination(query = {}, {
  defaultLimit = MARKETS_DEFAULT_LIMIT,
  maxLimit = MARKETS_MAX_LIMIT,
} = {}) {
  return {
    limit: boundedInt(query.limit, defaultLimit, 1, maxLimit),
    offset: boundedInt(query.offset, 0, 0, MARKETS_MAX_OFFSET),
  };
}

/** Slice AFTER counting: total is the full filtered length (MKT-01). */
export function paginateWithTotal(rows, { limit, offset }) {
  const list = Array.isArray(rows) ? rows : [];
  const total = list.length;
  const items = list.slice(offset, offset + limit);
  return { items, total, limit, offset, hasMore: offset + items.length < total };
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * Strong ETag over the exact displayed slice + total + variant.
 * Any displayed-field change (price, volume, provenance, readiness,
 * symbol, type…) changes the hash; identical payloads keep it.
 */
export function marketsETagFor(items, { total, variant = "" } = {}) {
  const hash = createHash("sha256")
    .update(stableStringify({ items: items ?? [], total: total ?? (items?.length ?? 0), variant }))
    .digest("base64url")
    .slice(0, 32);
  return `"mkt-${hash}"`;
}

const NOMINAL_SOURCES = new Set([
  "nominal", "nominal-peg", "static-fallback-seed", "static", "simulated",
  "fallback", "fallback-prices", "symbol-cross-reference",
]);

/**
 * Price provenance for one displayed row.
 * `derivedSource` is set when lastPrice did not come verbatim from an
 * observed stored row (cross-rate, direct-pair reference, fallback…).
 * Derived prices are reference-only and symbol-keyed: they must never
 * be presented as observed or used as settlement evidence, and a fake
 * same-symbol contract never inherits them as its own price identity.
 */
export function marketPriceProvenance({
  lastPrice = 0,
  storedPrice = 0,
  priceSource = null,
  priceObserved = false,
  priceObservedAt = null,
  derivedSource = null,
} = {}) {
  const price = Number(lastPrice) || 0;
  if (!(price > 0)) {
    return {
      priceSource: null, priceObserved: false, priceObservedAt: null,
      priceReferenceOnly: true, priceSymbolKeyed: false, priceNominal: false,
    };
  }
  if (derivedSource) {
    return {
      priceSource: derivedSource,
      priceObserved: false,
      priceObservedAt: null,
      priceReferenceOnly: true,
      priceSymbolKeyed: true,
      priceNominal: NOMINAL_SOURCES.has(String(derivedSource).toLowerCase()),
    };
  }
  const observed = priceObserved === true && Number(storedPrice) > 0;
  const source = priceSource ?? (observed ? "observed" : "online-reference");
  return {
    priceSource: source,
    priceObserved: observed,
    priceObservedAt: observed ? (priceObservedAt ?? null) : null,
    priceReferenceOnly: !observed,
    priceSymbolKeyed: !observed,
    priceNominal: NOMINAL_SOURCES.has(String(source).toLowerCase()),
  };
}

/**
 * Readiness separation (CAT-03). A catalog/markets row proves listing
 * only. Identity is symbol-keyed in the markets table (symbol PK), so
 * identityVerified stays false; provider routes are candidates until a
 * gated quote binds exact assetIds; executionReady is always false
 * from a listing row — configured/enabled never implies tradable.
 */
export function marketReadiness({ type = null, pinned = false, enabled = true, virtual = false } = {}) {
  const nativeTrading = type === "spot" && pinned === true;
  return {
    catalogListed: true,
    configured: enabled === true,
    identityVerified: false,
    providerRouteVerified: false,
    providerCandidate: type === "simpleswap",
    nativeTrading,
    // A provider-type row is a candidate, not a verified route.
    externalRouting: false,
    executable: false,
    executionReady: false,
    executionReason: virtual
      ? "generated_candidate_route_not_verified"
      : nativeTrading
        ? "native_pilot_gated_see_trading_readiness"
        : "catalog_listing_only_not_execution_ready",
    ...(virtual ? { classification: "generated_candidate" } : {}),
  };
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Canonical chain+contract identity, or null. Zero address is never a token. */
export function canonicalTokenIdentity({ chainId, address, decimals } = {}) {
  const chain = Number(chainId);
  if (!Number.isInteger(chain) || chain <= 0) return null;
  if (typeof address !== "string" || !EVM_ADDRESS.test(address)) return null;
  const canonical = address.toLowerCase();
  if (canonical === ZERO_ADDRESS) return null;
  const dec = Number(decimals);
  if (!Number.isInteger(dec) || dec < 0 || dec > 36) return null;
  return { assetId: `evm:${chain}:${canonical}`, chainId: chain, address: canonical, decimals: dec };
}

/**
 * TOK-01: a token is identity-verified only when chain + contract +
 * decimals exactly match the registry entry for that symbol. A fake
 * same-symbol contract (or wrong chain / wrong decimals) inherits
 * neither verified status nor the verified token's price identity.
 */
export function tokenIdentityStatus({ symbol, chainId, address, decimals, registryEntry } = {}) {
  const identity = canonicalTokenIdentity({ chainId, address, decimals });
  if (!identity) {
    return { assetId: null, identityVerified: false, identityStatus: "invalid_identity", priceInheritance: false };
  }
  const expected = registryEntry
    ? canonicalTokenIdentity({
        chainId: registryEntry.chainId ?? chainId,
        address: registryEntry.address, decimals: registryEntry.decimals,
      })
    : null;
  const verified = Boolean(
    expected && expected.assetId === identity.assetId && expected.decimals === identity.decimals,
  );
  return {
    assetId: identity.assetId,
    symbol: typeof symbol === "string" ? symbol.toUpperCase() : null,
    chainId: identity.chainId,
    address: identity.address,
    decimals: identity.decimals,
    identityVerified: verified,
    identityStatus: verified ? "registry_exact_match" : "chain_contract_unverified",
    priceInheritance: verified,
  };
}

/** True for Postgres undefined-column errors (preview DB pre-0010). */
export function isMissingColumnError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.code === "42703") return true;
  const msg = String(err.message ?? "");
  return /column .* does not exist/i.test(msg) && /price_(source|observed)/.test(msg);
}
