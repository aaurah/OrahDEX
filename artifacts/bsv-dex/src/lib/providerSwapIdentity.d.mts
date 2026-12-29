export const EXECUTABLE_PROVIDER_VENUES: Set<string>;
export const QUOTE_PROVIDER_VENUES: Set<string>;
export function normalizeEvmAddress(value: unknown): string | null;
export function resolveWalletIdentity(sources: Record<string, unknown>): {
  address: string | null; conflict: boolean; addresses: string[];
};
export function senderMatchesOwner(sender: unknown, owner: unknown): boolean;
export function evaluateQuoteValidity(
  estimate: any,
  options?: { selectedVenue?: string | null; nowMs?: number },
): { valid: boolean; executable: boolean; reason: string; activeQuote: any | null };
export function pickExactCoin(coins: any[], symbol?: string | null, network?: string | null): any | null;
export function catalogBalanceMatch(
  balances: any[],
  coin: any,
  options?: { chainId?: number | null; nativeSymbol?: string | null },
): any | null;
