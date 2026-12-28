export const SIMPLESWAP_TICKERS: Readonly<Record<string, string>>;
export const PROVIDER_SWAP_SUPPORTED: Readonly<Record<string, string[]>>;
export const PROVIDER_SWAP_VENUES: readonly string[];
export function simpleSwapTicker(coin: unknown, network: unknown): string | null;
export const PROVIDER_SWAP_QUOTE_ONLY: Readonly<Record<string, string>>;
export function venueTicker(venue: string, coin: unknown, network: unknown): string | null;
export function venueNetwork(venue: string, coin: unknown, network: unknown): string | null;
export const VERIFIED_EVM_TOKENS: readonly Record<string, unknown>[];
export const PROVIDER_SWAP_BATCH1_PAIRS: readonly string[];
export function providerSwapPairClassification(): Record<string, unknown>;
export interface ProviderAssetIdentity {
  venue: string; coin: string; network: string;
  chainId: number | null; contractAddress: string | null;
  decimals: number; priceId: string; stable: boolean;
  providerAsset: string; providerNetwork: string | null;
}
export function providerAssetIdentity(venue: string, coin: unknown, network: unknown): ProviderAssetIdentity | null;
export function providerAssetIdentityString(venue: string, coin: unknown, network: unknown): string | null;
