export const CATALOG_SOURCE: string;
export const CATALOG_STALE_MS: number;
export const USD_REFERENCE_STALE_MS: number;
export const CATALOG_QUOTE_ASSETS: string[];
export interface CatalogCoin {
  assetId: string; providerTicker: string; contractAddress: string | null;
  identityStatus: string; settlementVerified: false;
  symbol: string; name: string; network: string; network_name: string;
  image: string | null; has_extra_id: boolean;
  min_amount: string | null; max_amount: string | null; raw: string;
}
export function normalizeSimpleSwapCurrency(c: unknown): CatalogCoin | null;
export function dedupeCatalogCoins(coins: CatalogCoin[]): { coins: CatalogCoin[]; quarantined: unknown[] };
export function catalogPairCandidates(coins: CatalogCoin[], quotes?: string[]): Array<{
  baseAssetId: string; baseSymbol: string; baseNetwork: string;
  quoteAssetId: string | null; quoteSymbol: string;
  classification: string; executable: false; identityVerified: false; settlementVerified: false;
}>;
export function catalogPairs(symbols: string[], quotes?: string[]): Array<[string, string]>;
export function catalogStaleness(lastSyncAt: number | null, now?: number): {
  stale: boolean; ageMs: number | null; reason: string | null;
};
export const STABLE_USD: Set<string>;
export function stableUsdPrice(symbol: string): number | null;
export function pickUsdPrice(
  symbol: string,
  sources: Array<{ source: string; prices: Record<string, unknown>; asOf?: number | null }>,
  options?: { now?: number; allowStale?: boolean; allowNominal?: boolean },
): { price: number; source: string; stale: boolean; ageMs: number | null; nominal: boolean; observed: boolean } | null;
export function withTimeout<T>(promise: Promise<T>, ms: number, label?: string): Promise<T>;
