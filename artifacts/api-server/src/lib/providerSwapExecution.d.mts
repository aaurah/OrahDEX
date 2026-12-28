export const SIMPLESWAP_TICKERS: Readonly<Record<string, string>>;
export const PROVIDER_SWAP_SUPPORTED: Readonly<Record<string, string[]>>;
export const PROVIDER_SWAP_VENUES: readonly string[];
export function simpleSwapTicker(coin: unknown, network: unknown): string | null;
export const PROVIDER_SWAP_QUOTE_ONLY: Readonly<Record<string, string>>;
export function venueTicker(venue: string, coin: unknown, network: unknown): string | null;
export function venueNetwork(venue: string, coin: unknown, network: unknown): string | null;
