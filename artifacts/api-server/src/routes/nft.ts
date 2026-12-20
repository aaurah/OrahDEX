import { Router, type IRouter } from "express";
import { db, pool } from "@workspace/db";
import {
  nftCollectionsTable, nftsTable, nftListingsTable, nftBidsTable, nftActivityTable,
} from "@workspace/db/schema";
import { eq, and, desc, asc, inArray } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import { requireSocialMutationAuth } from "../lib/socialMutationAuth.js";
import {
  listingDeliveryBlockReason, nftTradeBlockReason, paidNftBlockReason,
  verifiedOnChainRegistryBlockReason, isMockCollection, isMockNft,
  isMockBid, isMockActivity, isSeededMockListing,
} from "../lib/nftListingGuard.mjs";

// Re-audit 14 F-1: marketplace mutations were unauthenticated — seller/
// buyer/bidder came from the body and buy rewrote ownership with no
// payment. Every mutation now requires a signed single-use context-bound
// EVM challenge (actor = signer, non-EVM fails closed), listing creation
// requires owning the asset, and buy/accept additionally require a
// verified native-currency payment tx (sender=buyer/bidder,
// recipient=seller, value>=price) claimed single-use in the same
// transaction that moves ownership. No verified payment, no transfer.
const VALID_TX_HASH = /^0x[0-9a-fA-F]{64}$/;

// PR #92 NFT01/NFT04/NFT05: paid marketplace settlement is hard-disabled
// (no env re-enable) until it is atomic and backed by a verified
// on-chain registry. Listing/bid creation (purchase intents), buys and
// bid-accepts refuse before any payment; the only paid path left is
// idempotent recovery returning the original result for an
// already-recorded payment tx (NFT02). Cancelling a listing stays open.
// Re-audit 16 N3: the spot-only hard stop sat at the head of buy/accept
// and made that recovery dead code — a pre-disable payer could never
// retrieve the recorded result the docs promise. Buy/accept now run
// signed recovery retrieval first (signer-bound, read-only, no payment
// or transfer executes) and refuse 503 only when no recorded result
// matches, i.e. anything that would be a new financial action.
function sendPaidDisabled(res: any, kind: string) {
  res.status(503).json({ error: paidNftBlockReason(kind), code: "PAID_NFT_DISABLED" });
}

const router: IRouter = Router();

/**
 * NFT10 asset integrity: the set of listing.nftId values that have an
 * actual nfts row. Browse endpoints must pass real existence to
 * listingDeliveryBlockReason — assuming `true` surfaces listings with
 * no transferable asset behind them.
 */
async function existingNftIds(listings: Array<{ nftId: string }>): Promise<Set<string>> {
  const ids = [...new Set(listings.map(l => l.nftId).filter(Boolean))];
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: nftsTable.id }).from(nftsTable)
    .where(inArray(nftsTable.id, ids));
  return new Set(rows.map(r => r.id));
}
// Scope the "not available" guard to /nft/* paths only.
// A blanket router.use() without a path prefix intercepts every request that
// reaches this router (e.g. /bsv-status, /staking/providers) because Express
// walks sub-routers in registration order.
router.use((req, res, next) => {
  // NFT features are enabled by default; set NFT_ENABLED=false to disable.
  // N3: signed idempotent-result retrieval (buy/accept recovery) is
  // read-only and stays reachable even then — the handlers still refuse
  // every new paid action with 503, so the exemption cannot settle a trade.
  const isRecoveryRetrieval = req.method === "POST"
    && /^\/nft\/(listings|bids)\/[^/]+\/(buy|accept)$/.test(req.path);
  if (process.env.NFT_ENABLED === "false" && req.path.startsWith("/nft") && !isRecoveryRetrieval) {
    return res.status(503).json({ error: "NFT features are temporarily disabled." });
  }
  return next();
});

let seeded = false;

async function ensureSeeded() {
  // Mock seed data is no longer created at all: seeded collections/NFTs
  // presented fake floors/volumes/owners as a live marketplace, and
  // seeded listings could be bought with real payment for no delivery.
  // Existing seeded rows are display-only and their listings are purged
  // by purgeUndeliverableListings(); a fresh database starts empty.
  seeded = true;
}

let purgedUndeliverable = false;

/**
 * B2 purge: cancel every still-active seeded-mock / social-post listing
 * (and bids on seeded NFTs) left in the database, once per process.
 * Individual handlers also refuse these rows, so a failed purge never
 * re-opens a sale — it only leaves dead rows visible until the next run.
 */
async function purgeUndeliverableListings(): Promise<void> {
  if (purgedUndeliverable) return;
  try {
    await pool.query(
      `UPDATE nft_listings SET status = 'cancelled'
        WHERE status = 'active'
          AND (collection_id = 'social-posts'
            OR nft_id LIKE 'nft-col-%'
            OR id LIKE 'lst-nft-col-%'
            OR seller ~ '^0x0{38}0[1-9a-cA-C]$')`,
    );
    await pool.query(
      `UPDATE nft_bids SET status = 'cancelled'
        WHERE status = 'active' AND nft_id LIKE 'nft-col-%'`,
    );
    purgedUndeliverable = true;
  } catch (err: any) {
    logger.warn({ err: err?.message }, "NFT undeliverable-listing purge failed");
  }
}

/* ── Routes ───────────────────────────────────────────────────────────────── */

/* GET /nft/collections */
router.get("/nft/collections", async (req, res) => {
  await ensureSeeded();
  try {
    const { chain, category, q } = req.query as Record<string, string>;
    let rows = await db.select().from(nftCollectionsTable).orderBy(desc(nftCollectionsTable.volume24h)).limit(200);
    rows = rows.filter(r => !isMockCollection(r)); // NFT10

    if (chain)    rows = rows.filter(r => r.chain.toUpperCase() === chain.toUpperCase());
    if (category) rows = rows.filter(r => r.category === category);
    if (q)        rows = rows.filter(r => r.name.toLowerCase().includes(q.toLowerCase()));

    res.json({
      collections: rows,
      total: rows.length,
      dataSource: "registry",
      dataSourceNote: "Only non-demo collections are listed. Paid marketplace trading is disabled until atomic settlement with a verified on-chain registry exists.",
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* GET /nft/collections/:slug */
router.get("/nft/collections/:slug", async (req, res) => {
  await ensureSeeded();
  try {
    const [col] = await db.select().from(nftCollectionsTable)
      .where(eq(nftCollectionsTable.slug, req.params.slug));
    if (!col || isMockCollection(col)) { res.status(404).json({ error: "Collection not found" }); return; }

    const nfts = (await db.select().from(nftsTable)
      .where(eq(nftsTable.collectionId, col.id))
      .orderBy(asc(nftsTable.rarityRank))
      .limit(50)).filter(r => !isMockNft(r));

    const rawListings = await db.select().from(nftListingsTable)
      .where(and(eq(nftListingsTable.collectionId, col.id), eq(nftListingsTable.status, "active")))
      .orderBy(asc(nftListingsTable.price))
      .limit(20);
    const colAssetIds = await existingNftIds(rawListings);
    const listings = rawListings.filter(r =>
      !isSeededMockListing(r) && !listingDeliveryBlockReason(r, colAssetIds.has(r.nftId)));

    const activity = (await db.select().from(nftActivityTable)
      .where(eq(nftActivityTable.collectionId, col.id))
      .orderBy(desc(nftActivityTable.createdAt))
      .limit(20)).filter(r => !isMockActivity(r));

    res.json({ collection: col, nfts, listings, activity });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* GET /nft/items — marketplace browse */
router.get("/nft/items", async (req, res) => {
  await ensureSeeded();
  try {
    const { chain, collectionId, q, sort = "rarity" } = req.query as Record<string, string>;

    let rows = await db.select().from(nftsTable)
      .orderBy(sort === "price" ? desc(nftsTable.lastSalePrice) : asc(nftsTable.rarityRank))
      .limit(100);
    rows = rows.filter(r => !isMockNft(r)); // NFT10

    if (chain)        rows = rows.filter(r => r.chain.toUpperCase() === chain.toUpperCase());
    if (collectionId) rows = rows.filter(r => r.collectionId === collectionId);
    if (q)            rows = rows.filter(r => r.name.toLowerCase().includes(q.toLowerCase()));

    res.json({ items: rows, total: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* GET /nft/items/:id */
router.get("/nft/items/:id", async (req, res) => {
  await ensureSeeded();
  try {
    const [nft] = await db.select().from(nftsTable).where(eq(nftsTable.id, req.params.id));
    if (!nft || isMockNft(nft)) { res.status(404).json({ error: "NFT not found" }); return; }

    const [col] = await db.select().from(nftCollectionsTable)
      .where(eq(nftCollectionsTable.id, nft.collectionId));

    const listings = (await db.select().from(nftListingsTable)
      .where(and(eq(nftListingsTable.nftId, nft.id), eq(nftListingsTable.status, "active")))
      .orderBy(asc(nftListingsTable.price))
      .limit(20)).filter(r => !isSeededMockListing(r));

    const bids = (await db.select().from(nftBidsTable)
      .where(and(eq(nftBidsTable.nftId, nft.id), eq(nftBidsTable.status, "active")))
      .orderBy(desc(nftBidsTable.price))
      .limit(20)).filter(r => !isMockBid(r));

    const activity = (await db.select().from(nftActivityTable)
      .where(eq(nftActivityTable.nftId, nft.id))
      .orderBy(desc(nftActivityTable.createdAt))
      .limit(20)).filter(r => !isMockActivity(r));

    res.json({ nft, collection: col && !isMockCollection(col) ? col : null, listings, bids, activity });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* GET /nft/listings — active marketplace listings */
router.get("/nft/listings", async (req, res) => {
  await ensureSeeded();
  await purgeUndeliverableListings();
  try {
    const { chain, collectionId } = req.query as Record<string, string>;
    let rows = await db.select().from(nftListingsTable)
      .where(eq(nftListingsTable.status, "active"))
      .orderBy(asc(nftListingsTable.price))
      .limit(100);

    // Belt-and-braces: never surface an undeliverable listing for sale,
    // even if the purge above could not run.
    const assetIds = await existingNftIds(rows);
    rows = rows.filter(r => !listingDeliveryBlockReason(r, assetIds.has(r.nftId)));
    if (chain)        rows = rows.filter(r => r.chain.toUpperCase() === chain.toUpperCase());
    if (collectionId) rows = rows.filter(r => r.collectionId === collectionId);

    res.json({ listings: rows, total: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/listings — NFT01/NFT05: listing creation is a purchase
   intent for a paid trade that cannot settle atomically or deliver a
   verified on-chain asset, so it is hard-disabled before signature or
   payment. Undeliverable/unverified assets get their specific refusal. */
router.post("/nft/listings", async (req, res) => {
  // Hard stop for the wallet-to-wallet spot-only pilot; no environment override.
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "This financial product is disabled during spot-only rollout." }); return; }
  try {
    const { nftId, post_id, collectionId } = req.body as Record<string, string>;
    const normalizedNftId = nftId ?? post_id;
    const normalizedCollectionId = collectionId ?? (post_id ? "social-posts" : undefined);
    const earlyBlock = nftTradeBlockReason({
      nftId: normalizedNftId, collectionId: normalizedCollectionId,
    });
    if (earlyBlock) {
      res.status(403).json({ error: earlyBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    if (normalizedNftId) {
      const [nft] = await db.select().from(nftsTable).where(eq(nftsTable.id, normalizedNftId));
      const [col] = nft
        ? await db.select().from(nftCollectionsTable).where(eq(nftCollectionsTable.id, nft.collectionId))
        : [undefined];
      const registryBlock = verifiedOnChainRegistryBlockReason(nft, col);
      if (registryBlock) {
        res.status(403).json({ error: registryBlock, code: "UNVERIFIED_REGISTRY" }); return;
      }
    }
    sendPaidDisabled(res, "marketplace listing");
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* DELETE /nft/listings/:id — cancel listing (signed seller only) */
router.delete("/nft/listings/:id", async (req, res) => {
  try {
    const { seller } = req.body as Record<string, string>;
    if (!seller) { res.status(400).json({ error: "seller address required" }); return; }
    if (!requireSocialMutationAuth(req, res, seller, "nft-cancel-listing", {
      seller: seller.toLowerCase(), listingId: req.params.id,
    })) return;
    const [listing] = await db.select().from(nftListingsTable).where(eq(nftListingsTable.id, req.params.id));
    if (!listing) { res.status(404).json({ error: "Listing not found" }); return; }
    if (listing.seller.toLowerCase() !== seller.toLowerCase()) {
      res.status(403).json({ error: "Only the seller can cancel this listing" }); return;
    }
    const cancelled = await db.update(nftListingsTable)
      .set({ status: "cancelled" })
      .where(and(eq(nftListingsTable.id, req.params.id), eq(nftListingsTable.status, "active")))
      .returning({ id: nftListingsTable.id });
    if (!cancelled.length) { res.status(409).json({ error: "Listing is no longer active" }); return; }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/bids — NFT05: a bid is a purchase intent; with paid
   settlement hard-disabled it must not be created (accepting it could
   never deliver). Refused before signature; no payment is taken. */
router.post("/nft/bids", async (req, res) => {
  // Hard stop for the wallet-to-wallet spot-only pilot; no environment override.
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "This financial product is disabled during spot-only rollout." }); return; }
  try {
    const { nftId, collectionId } = req.body as Record<string, string>;
    const bidBlock = nftTradeBlockReason({ nftId, collectionId });
    if (bidBlock) {
      res.status(403).json({ error: bidBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    if (nftId) {
      const [nft] = await db.select().from(nftsTable).where(eq(nftsTable.id, nftId));
      const [col] = nft
        ? await db.select().from(nftCollectionsTable).where(eq(nftCollectionsTable.id, nft.collectionId))
        : [undefined];
      const registryBlock = verifiedOnChainRegistryBlockReason(nft, col);
      if (registryBlock) {
        res.status(403).json({ error: registryBlock, code: "UNVERIFIED_REGISTRY" }); return;
      }
    }
    sendPaidDisabled(res, "marketplace bidding");
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* GET /nft/portfolio/:address — owned NFTs */
router.get("/nft/portfolio/:address", async (req, res) => {
  await ensureSeeded();
  try {
    const { address } = req.params;
    const owned = await db.select().from(nftsTable)
      .where(eq(nftsTable.owner, address.toLowerCase()))
      .orderBy(desc(nftsTable.createdAt))
      .limit(200);

    const myListings = await db.select().from(nftListingsTable)
      .where(and(eq(nftListingsTable.seller, address.toLowerCase()), eq(nftListingsTable.status, "active")))
      .limit(50);

    const myBids = await db.select().from(nftBidsTable)
      .where(and(eq(nftBidsTable.bidder, address.toLowerCase()), eq(nftBidsTable.status, "active")))
      .limit(50);

    res.json({
      owned: owned.filter(r => !isMockNft(r)),
      myListings: myListings.filter(r => !isSeededMockListing(r)),
      myBids: myBids.filter(r => !isMockBid(r)),
    }); // NFT10
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/listings/:id/buy — NFT01 hard-disable + NFT02 recovery.
   A new paid buy refuses before payment verification. If this exact
   payment tx already recorded the sale (response lost after commit),
   a signed retry returns the original result idempotently instead of
   "already used"/"already sold". */
router.post("/nft/listings/:id/buy", async (req, res) => {
  // N3: no head hard stop here — signed recovery retrieval below must
  // run first. A retry that matches a recorded sale returns that result
  // without executing any payment/transfer; a non-matching (new) buy
  // still refuses 503 PAID_NFT_DISABLED after the lookup.
  try {
    const { buyer, tx_hash } = req.body as Record<string, string>;
    if (!buyer) { res.status(400).json({ error: "buyer address required" }); return; }
    if (!tx_hash || !VALID_TX_HASH.test(tx_hash)) {
      res.status(400).json({ error: "tx_hash (payment transaction hash) is required" }); return;
    }
    const [listing] = await db.select().from(nftListingsTable)
      .where(eq(nftListingsTable.id, req.params.id));
    if (!listing) { res.status(404).json({ error: "Listing not found" }); return; }
    if (!requireSocialMutationAuth(req, res, buyer, "nft-buy", {
      buyer: buyer.toLowerCase(), listingId: listing.id, nftId: listing.nftId,
      seller: listing.seller.toLowerCase(), price: String(listing.price),
      currency: listing.currency, chain: listing.chain, tx_hash: tx_hash.toLowerCase(),
    })) return;
    const { rows: sales } = await pool.query(
      // F-02: bind recovery to immutable sale fields (seller, buyer,
      // price, currency, chain, tx) so an earlier sale cannot satisfy a
      // different listing; return historical price/currency/chain.
      `SELECT id, price, currency, chain, created_at FROM nft_activity
        WHERE type = 'sale' AND nft_id = $1
          AND LOWER(from_address) = $2 AND LOWER(to_address) = $3
          AND LOWER(tx_hash) = $4 AND price = $5::numeric
          AND LOWER(currency) = LOWER($6) AND LOWER(chain) = LOWER($7)
        ORDER BY created_at ASC LIMIT 1`,
      [listing.nftId, listing.seller.toLowerCase(), buyer.toLowerCase(),
       tx_hash.toLowerCase(), String(listing.price), listing.currency, listing.chain],
    ).catch(() => ({ rows: [] as any[] }));
    if (sales.length) {
      res.json({
        success: true, idempotent: true, listing,
        buyer: buyer.toLowerCase(), price: sales[0].price,
        currency: sales[0].currency, chain: sales[0].chain,
        tx_hash: tx_hash.toLowerCase(),
      }); return;
    }
    // No recorded sale for this signer + tx: this would be a new paid
    // purchase, which stays hard-disabled (503) before any payment.
    sendPaidDisabled(res, "marketplace purchase");
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/bids/:id/accept — NFT01 hard-disable + NFT02 recovery,
   mirroring buy: signed retry of an already-recorded sale returns the
   original result; any new paid accept refuses before payment. */
router.post("/nft/bids/:id/accept", async (req, res) => {
  // N3: signed recovery retrieval first (see buy); a non-matching
  // (new) accept still refuses 503 PAID_NFT_DISABLED after the lookup.
  try {
    const { seller, tx_hash } = req.body as Record<string, string>;
    if (!seller) { res.status(400).json({ error: "seller address required" }); return; }
    if (!tx_hash || !VALID_TX_HASH.test(tx_hash)) {
      res.status(400).json({ error: "tx_hash (bidder payment transaction hash) is required" }); return;
    }
    const [bid] = await db.select().from(nftBidsTable)
      .where(eq(nftBidsTable.id, req.params.id));
    if (!bid) { res.status(404).json({ error: "Bid not found" }); return; }
    if (!requireSocialMutationAuth(req, res, seller, "nft-accept-bid", {
      seller: seller.toLowerCase(), bidId: bid.id, nftId: bid.nftId,
      bidder: bid.bidder.toLowerCase(), price: String(bid.price),
      currency: bid.currency, chain: bid.chain, tx_hash: tx_hash.toLowerCase(),
    })) return;
    const { rows: sales } = await pool.query(
      // F-02: as buy — immutable sale fields must match this bid.
      `SELECT id, price, currency, chain FROM nft_activity
        WHERE type = 'sale' AND nft_id = $1
          AND LOWER(from_address) = $2 AND LOWER(to_address) = $3
          AND LOWER(tx_hash) = $4 AND price = $5::numeric
          AND LOWER(currency) = LOWER($6) AND LOWER(chain) = LOWER($7)
        ORDER BY created_at ASC LIMIT 1`,
      [bid.nftId, seller.toLowerCase(), bid.bidder.toLowerCase(),
       tx_hash.toLowerCase(), String(bid.price), bid.currency, bid.chain],
    ).catch(() => ({ rows: [] as any[] }));
    if (sales.length) {
      res.json({
        success: true, idempotent: true, bid,
        seller: seller.toLowerCase(), buyer: bid.bidder,
        price: sales[0].price, currency: sales[0].currency, chain: sales[0].chain,
        tx_hash: tx_hash.toLowerCase(),
      }); return;
    }
    // No recorded sale for this signer + tx: new paid accept, 503.
    sendPaidDisabled(res, "bid acceptance");
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* GET /nft/activity — global activity feed */
router.get("/nft/activity", async (req, res) => {
  await ensureSeeded();
  try {
    const { type, collectionId } = req.query as Record<string, string>;
    let rows = await db.select().from(nftActivityTable)
      .orderBy(desc(nftActivityTable.createdAt))
      .limit(50);
    rows = rows.filter(r => !isMockActivity(r)); // NFT10

    if (type)         rows = rows.filter(r => r.type === type);
    if (collectionId) rows = rows.filter(r => r.collectionId === collectionId);

    res.json({ activity: rows, total: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
