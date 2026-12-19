/**
 * nftListingGuard.mjs — re-audit 15 B2: seeded/mock and social-post
 * listings have no deliverable asset behind them.
 *
 * The marketplace was seeded with mock collections/NFTs/listings whose
 * "owners" are placeholder addresses (0x…01–0x…0c), and social posts could
 * be listed even though a post has no nfts row whose ownership a sale can
 * transfer. Buying either took the buyer's verified payment and recorded
 * a sale with no delivery — and a post could be re-listed and re-sold
 * indefinitely. Until a real asset registry exists, these listings are
 * undeliverable: creation, bids, buys and bid-accepts must refuse them
 * (before any payment is verified), and active rows must be purged.
 */

export const MOCK_COLLECTION_IDS = new Set([
  "col-bayc", "col-punk", "col-azuki", "col-milady",
  "col-ordinals", "col-keeperrelic", "col-pudgy", "col-clonex",
]);

/** Placeholder owners used by the seed data — never real sellers. */
const PLACEHOLDER_SELLER_RE = /^0x0{38}0[1-9a-cA-C]$/;

export function isPlaceholderSeller(address) {
  return typeof address === "string" && PLACEHOLDER_SELLER_RE.test(address.trim());
}

export function isSeededMockNftId(nftId) {
  return typeof nftId === "string" && nftId.startsWith("nft-col-");
}

export function isSeededMockListing(listing) {
  if (!listing || typeof listing !== "object") return false;
  return (
    isSeededMockNftId(listing.nftId) ||
    MOCK_COLLECTION_IDS.has(listing.collectionId) ||
    (typeof listing.id === "string" && listing.id.startsWith("lst-nft-col-")) ||
    isPlaceholderSeller(listing.seller)
  );
}

export function isSocialPostListing(listing) {
  return !!listing && typeof listing === "object" &&
    listing.collectionId === "social-posts";
}

/**
 * Why a listing cannot be sold, or null when it is deliverable.
 * `nftRowExists` must reflect an actual nfts row for listing.nftId —
 * without one there is no ownership record to transfer to the buyer.
 */
export function listingDeliveryBlockReason(listing, nftRowExists) {
  if (isSocialPostListing(listing)) {
    return "Social-post listings are disabled: a post has no transferable NFT record, so a sale cannot deliver anything to the buyer.";
  }
  if (isSeededMockListing(listing)) {
    return "This is a seeded demo listing with no real asset behind it; it cannot be bought or sold.";
  }
  if (!nftRowExists) {
    return "This listing has no NFT record to transfer, so a sale cannot deliver anything to the buyer.";
  }
  return null;
}

/** Why an NFT id cannot be listed/bid on, or null when it can. */
export function nftTradeBlockReason({ nftId, collectionId, owner } = {}) {
  if (collectionId === "social-posts") {
    return "Social-post listings are disabled: a post has no transferable NFT record, so a sale cannot deliver anything to the buyer.";
  }
  if (isSeededMockNftId(nftId) || MOCK_COLLECTION_IDS.has(collectionId) ||
      isPlaceholderSeller(owner)) {
    return "This is a seeded demo NFT with no real asset behind it; it cannot be listed or bid on.";
  }
  return null;
}
