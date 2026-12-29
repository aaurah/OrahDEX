export const CATALOG_SOURCE: string;
export const CATALOG_STALE_MS: number;
export const USD_REFERENCE_STALE_MS: number;
export const CATALOG_QUOTE_ASSETS: string[];
export const PG_MAX_BIND_PARAMS: number;
export const CATALOG_INSERT_CHUNK_ROWS: number;
export interface CatalogInsertChunk { start: number; end: number; rows: number; params: number }
export function catalogInsertChunkSize(paramsPerRow: number, maxRows?: number): number;
export function planCatalogInsertChunks(totalRows: number, paramsPerRow: number, maxRows?: number): CatalogInsertChunk[];
export function planValuesInsertChunks(totalRows: number, paramsPerRow: number, maxRows?: number): CatalogInsertChunk[];
export function planArrayInsertChunks(totalRows: number, columnCount: number, maxRows?: number): CatalogInsertChunk[];
export function canonicalContractAddress(network: string | null | undefined, address: unknown): string | null;
export function isEvmAddress(address: unknown): boolean;
export function canonicalCatalogAssetId(opts: {
  source?: string; network?: string | null; providerTicker?: string | null; contractAddress?: string | null;
}): string;
export function tokenAssetId(chainId: number | string, address: string): string | null;
export function catalogCoinIdentityKey(coin: Record<string, unknown> | null | undefined): string;
export function catalogPairIdentityKey(pair: Record<string, unknown> | null | undefined): string;
export function dedupeByCatalogIdentity<T>(items: T[], keyFn?: (item: T) => string): T[];
export interface CatalogCoin {
  assetId: string; providerTicker: string; contractAddress: string | null;
  identityStatus: string; settlementVerified: false;
  symbol: string; name: string; network: string; network_name: string;
  image: string | null; has_extra_id: boolean;
  min_amount: string | null; max_amount: string | null; raw: string;
}
export function normalizeSimpleSwapCurrency(c: unknown): CatalogCoin | null;
export function dedupeCatalogCoins(coins: CatalogCoin[]): {
  coins: CatalogCoin[]; quarantined: unknown[]; rejectedAssetIds: string[];
};
export function catalogPairCandidates(coins: CatalogCoin[], quotes?: string[]): Array<{
  baseAssetId: string; baseSymbol: string; baseNetwork: string;
  quoteAssetId: string | null; quoteSymbol: string; quoteNetwork: string | null;
  classification: string; executable: false; identityVerified: false; settlementVerified: false;
}>;
export function catalogPairs(symbols: string[], quotes?: string[]): Array<[string, string]>;
export function catalogStaleness(lastSyncAt: number | null, now?: number): {
  stale: boolean; ageMs: number | null; reason: string | null;
};
export const STABLE_USD: Set<string>;
export function stableUsdPrice(symbol: string): number | null;
export interface UsdPriceHit {
  price: number; source: string; stale: boolean; ageMs: number | null;
  nominal: boolean; observed: boolean; observedAt: number | null;
}
export function pickUsdPrice(
  symbol: string,
  sources: Array<{ source: string; prices: Record<string, unknown>; asOf?: number | null }>,
  options?: { now?: number; allowStale?: boolean; allowNominal?: boolean },
): UsdPriceHit | null;
export function withTimeout<T>(promise: Promise<T>, ms: number, label?: string): Promise<T>;
