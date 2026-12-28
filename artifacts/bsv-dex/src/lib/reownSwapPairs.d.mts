export const ZERO_ADDRESS: string;
export const REOWN_TOKEN_WARNING: string;
export interface ParsedTokenAddress { chainId: number; address: string }
export function parseReownTokenAddress(raw: unknown, expectedChainId?: number | null): ParsedTokenAddress | null;
export function isValidTokenDecimals(decimals: unknown): boolean;
export function tokenIdentityKey(chainId: number | null | undefined, address: string | null | undefined): string | null;
export function mergeReownSwapCoins<T extends object>(base: T[], reownCoins: object[]): T[];
export function hasSymbolCollision<T extends object>(coin: T | null, coins: T[]): boolean;
export function coinSearchMatches<T extends object>(coin: T, query: string): boolean;
export function isSameCoinIdentity<T extends object>(a: T | null, b: T | null): boolean;
export function swapQuoteEligibility(fromCoin: { symbol: string; tokenSource?: string } | null, toCoin: { symbol: string; tokenSource?: string } | null): { quotable: boolean; reason: string | null };
