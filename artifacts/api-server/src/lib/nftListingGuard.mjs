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

/* ── PR #92 review NFT01/NFT04/NFT05/NFT10 ─────────────────────────────── */

/**
 * Hard disable (no env flag): paid mint and marketplace settlement are
 * pay-then-record, not atomic, and there is no verified on-chain asset
 * registry behind the rows a sale would move. Until both exist, new
 * paid mints, listings, bids (purchase intents), buys and bid-accepts
 * refuse before any payment. Idempotent recovery of an already-recorded
 * payment tx is the only paid path that remains.
 */
export const PAID_NFT_DISABLED = true;

export function paidNftBlockReason(kind = "paid NFT trade") {
  return `Paid ${kind} is disabled until settlement is atomic and backed by a verified on-chain asset registry. No payment will be taken.`;
}

const REGISTRY_EVM_CHAINS = new Set(["ETH", "BASE", "ARB", "OP", "BNB", "MATIC", "POL", "AVAX"]);
const REGISTRY_CONTRACT_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * NFT04: a paid trade may only move an asset from a verified on-chain
 * registry — a real contract + token id on a supported EVM chain in a
 * collection flagged verified. Off-chain rows (social posts, seeded
 * demo data, unverified collections) can never be sold for payment.
 */
export function verifiedOnChainRegistryBlockReason(nft, collection) {
  if (!nft || typeof nft !== "object") {
    return "This asset has no verified on-chain registry record, so a paid trade cannot deliver it.";
  }
  const contract = nft.contractAddress ?? nft.contract_address;
  const tokenId = nft.tokenId ?? nft.token_id;
  const chain = String(nft.chain ?? "").toUpperCase();
  const verified = collection?.isVerified === true || collection?.is_verified === true ||
    nft.registryVerified === true;
  if (!REGISTRY_EVM_CHAINS.has(chain) ||
      typeof contract !== "string" || !REGISTRY_CONTRACT_RE.test(contract) ||
      tokenId === null || tokenId === undefined || String(tokenId).trim() === "" ||
      !verified) {
    return "This asset is not in a verified on-chain registry (verified collection + contract + token id), so a paid trade is refused.";
  }
  return null;
}

/** NFT10: mock-row predicates for every listing/browse endpoint. */
export function isMockCollection(collection) {
  return !!collection && typeof collection === "object" &&
    MOCK_COLLECTION_IDS.has(collection.id);
}

export function isMockNft(nft) {
  if (!nft || typeof nft !== "object") return false;
  return isSeededMockNftId(nft.id) || MOCK_COLLECTION_IDS.has(nft.collectionId) ||
    isPlaceholderSeller(nft.owner);
}

export function isMockBid(bid) {
  if (!bid || typeof bid !== "object") return false;
  return isSeededMockNftId(bid.nftId) || MOCK_COLLECTION_IDS.has(bid.collectionId) ||
    isPlaceholderSeller(bid.bidder);
}

export function isMockActivity(row) {
  if (!row || typeof row !== "object") return false;
  return isSeededMockNftId(row.nftId) || MOCK_COLLECTION_IDS.has(row.collectionId) ||
    row.collectionId === "social-posts" ||
    isPlaceholderSeller(row.fromAddress) || isPlaceholderSeller(row.toAddress);
}
