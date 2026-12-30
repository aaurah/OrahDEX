// Catalog identity guards (tranche 4/5): a symbol alone is not an asset.
// Same-symbol contracts on any chain(s) must never collapse into one
// symbol-only market; ambiguous symbols are quarantined (not seeded).

/**
 * Rows: { symbol, chain_id, address } — one row per known contract.
 * Returns only symbols backed by exactly one distinct chain+contract
 * identity, with that identity attached. Symbols with 2+ identities
 * (same symbol, different contracts/chains) are excluded entirely.
 */
export function unambiguousCatalogSymbols(rows) {
  const bySymbol = new Map();
  for (const row of rows ?? []) {
    const symbol = String(row?.symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const address = String(row?.address ?? "").toLowerCase();
    const chainId = Number(row?.chain_id ?? row?.chainId);
    if (!symbol || !address || !Number.isInteger(chainId) || chainId <= 0) continue;
    if (!bySymbol.has(symbol)) bySymbol.set(symbol, new Map());
    bySymbol.get(symbol).set(`${chainId}:${address}`, { symbol, chainId, address });
  }
  const out = [];
  for (const identities of bySymbol.values()) {
    if (identities.size === 1) out.push([...identities.values()][0]);
  }
  return out.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/** Total-order tie-breaker so equal-ranked markets never duplicate/vanish
 *  across paginated loads. Symbol is the markets primary key (unique). */
export function compareMarketSymbol(a, b) {
  return String(a?.symbol ?? "").localeCompare(String(b?.symbol ?? ""));
}

/**
 * CodeQL Critical (options.ts:128 type-confusion-through-parameter-tampering):
 * duplicate/structured query params arrive as arrays/objects, not strings.
 * Accept only a single string (or absent); anything else is invalid input,
 * never coerced via .toUpperCase()/.slice() on a non-string.
 */
export function singleQueryString(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value === "string") return { ok: true, value };
  return { ok: false, value: undefined };
}
