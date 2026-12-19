export const MOCK_COLLECTION_IDS: Set<string>;
export function isPlaceholderSeller(address: unknown): boolean;
export function isSeededMockNftId(nftId: unknown): boolean;
export function isSeededMockListing(listing: unknown): boolean;
export function isSocialPostListing(listing: unknown): boolean;
export function listingDeliveryBlockReason(
  listing: { id?: string; nftId?: string; collectionId?: string; seller?: string } | null | undefined,
  nftRowExists: boolean,
): string | null;
export function nftTradeBlockReason(params?: {
  nftId?: string; collectionId?: string; owner?: string | null;
}): string | null;
