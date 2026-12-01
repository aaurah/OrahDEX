export type PercentChange = number | null;

const STABLE_ASSETS = new Set([
  "USD", "USDT", "USDC", "USDD", "TUSD", "FDUSD", "BUSD", "DAI", "USDP", "PYUSD",
]);
const CHANGE_ALIASES: Record<string, string> = {
  "1000SATS": "SATS",
};

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parsePercentChange(...values: unknown[]): PercentChange {
  for (const value of values) {
    const parsed = finiteNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function buildCoinChangeMap(coins: unknown): Map<string, number> {
  const changes = new Map<string, number>();
  if (!Array.isArray(coins)) return changes;

  for (const item of coins) {
    if (!item || typeof item !== "object") continue;
    const coin = item as { symbol?: unknown; source?: unknown; changeSource?: unknown; change24h?: unknown };
    const symbol = String(coin.symbol ?? "").trim().toUpperCase();
    const change = finiteNumber(coin.change24h);
    const source = coin.changeSource ?? coin.source;
    if (!symbol || (source !== "cg" && source !== "ticker" && source !== "dexpaprika" && source !== "dexscreener" && source !== "freecryptoapi") || change === null) continue;
    // Zero is often used by catalog-only providers to mean "not supplied".
    // Accept explicit zero from live exchange/DEX data as a real flat move.
    if (change === 0 && !STABLE_ASSETS.has(symbol) && source !== "ticker" && source !== "dexpaprika" && source !== "dexscreener" && source !== "freecryptoapi") continue;
    changes.set(symbol, change);
  }
  for (const [symbol, alias] of Object.entries(CHANGE_ALIASES)) {
    const change = changes.get(alias);
    if (change !== undefined && !changes.has(symbol)) changes.set(symbol, change);
  }
  return changes;
}

export function resolvePairPercentChange(
  base: string,
  quote: string,
  directChange: unknown,
  coinChanges: Map<string, number>,
): PercentChange {
  const direct = finiteNumber(directChange);
  if (direct !== null && direct !== 0) return direct;

  const baseSymbol = base.trim().toUpperCase();
  const quoteSymbol = quote.trim().toUpperCase();
  const baseChange = STABLE_ASSETS.has(baseSymbol) ? 0 : coinChanges.get(baseSymbol);
  const quoteChange = STABLE_ASSETS.has(quoteSymbol) ? 0 : coinChanges.get(quoteSymbol);
  if (baseChange === undefined || quoteChange === undefined || quoteChange <= -100) return null;

  // Relative return of base vs quote, derived from their USD 24h returns.
  return ((1 + baseChange / 100) / (1 + quoteChange / 100) - 1) * 100;
}

export function getCoinPercentChange(coin: {
  symbol?: unknown;
  source?: unknown;
  changeSource?: unknown;
  change24h?: unknown;
}, coinChanges?: Map<string, number>): PercentChange {
  const symbol = String(coin.symbol ?? "").trim().toUpperCase();
  const source = coin.changeSource ?? coin.source;
  if (source !== "cg" && source !== "ticker" && source !== "dexpaprika" && source !== "dexscreener" && source !== "freecryptoapi") return coinChanges?.get(symbol) ?? null;
  const change = finiteNumber(coin.change24h);
  if (change === null || (change === 0 && !STABLE_ASSETS.has(symbol) && source !== "ticker" && source !== "dexpaprika" && source !== "dexscreener" && source !== "freecryptoapi")) return null;
  return change;
}
