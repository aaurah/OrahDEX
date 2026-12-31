export interface CatalogIdentityRow {
  symbol: string;
  chain_id?: number;
  chainId?: number;
  address: string;
}
export interface UnambiguousCatalogSymbol {
  symbol: string;
  chainId: number;
  address: string;
}
export declare function unambiguousCatalogSymbols(
  rows: CatalogIdentityRow[],
): UnambiguousCatalogSymbol[];
export declare function compareMarketSymbol(
  a: { symbol?: string },
  b: { symbol?: string },
): number;
export declare function singleQueryString(
  value: unknown,
): { ok: boolean; value: string | undefined };
