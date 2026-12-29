export const MARKETS_DEFAULT_LIMIT: number;
export const MARKETS_MAX_LIMIT: number;
export const MARKETS_MAX_OFFSET: number;
export function parseMarketPagination(
  query?: Record<string, unknown>,
  opts?: { defaultLimit?: number; maxLimit?: number },
): { limit: number; offset: number };
export function paginateWithTotal<T>(
  rows: T[],
  page: { limit: number; offset: number },
): { items: T[]; total: number; limit: number; offset: number; hasMore: boolean };
export function marketsETagFor(
  items: unknown[],
  opts?: { total?: number; variant?: string },
): string;
export function marketPriceProvenance(input?: {
  lastPrice?: number; storedPrice?: number; priceSource?: string | null;
  priceObserved?: boolean; priceObservedAt?: string | Date | null;
  derivedSource?: string | null;
}): {
  priceSource: string | null; priceObserved: boolean;
  priceObservedAt: string | Date | null; priceReferenceOnly: boolean;
  priceSymbolKeyed: boolean; priceNominal: boolean;
};
export function marketReadiness(input?: {
  type?: string | null; pinned?: boolean; enabled?: boolean; virtual?: boolean;
}): Record<string, unknown> & {
  catalogListed: boolean; configured: boolean; enabled: boolean;
  identityVerified: boolean; providerRouteVerified: boolean;
  providerCandidate: boolean; nativeTrading: boolean;
  externalRouting: boolean; executable: boolean;
  executionReady: boolean; executionReason: string;
  classification?: string;
};
export const ZERO_ADDRESS: string;
export function canonicalTokenIdentity(input?: {
  chainId?: number; address?: string; decimals?: number;
}): { assetId: string; chainId: number; address: string; decimals: number } | null;
export function tokenIdentityStatus(input?: {
  symbol?: string; chainId?: number; address?: string; decimals?: number;
  registryEntry?: { address: string; decimals: number } | null;
}): Record<string, unknown>;
export function isMissingColumnError(err: unknown): boolean;
