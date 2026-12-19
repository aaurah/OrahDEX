import { Router, type IRouter } from "express";
import { db, pool } from "@workspace/db";
import {
  nftCollectionsTable, nftsTable, nftListingsTable, nftBidsTable, nftActivityTable,
} from "@workspace/db/schema";
import { eq, and, desc, asc } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import { FALLBACK_PRICES } from "../lib/priceUpdater.js";
import { requireSocialMutationAuth } from "../lib/socialMutationAuth.js";
import { verifyNativeEvmPayment } from "../lib/evmPaymentVerify.js";
import { claimPaymentTx, ensurePaymentTxClaimTable } from "../lib/paymentTxClaim.js";
import {
  listingDeliveryBlockReason, nftTradeBlockReason,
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

const router: IRouter = Router();
const USD_PEGGED_CURRENCIES = new Set(["USD", "USDT", "USDC", "USDB", "USDBC", "USDC.E", "USDBE", "BUSD", "TUSD", "USDD"]);

const VALID_EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const VALID_BSV_ADDR = /^[1-9A-HJ-NP-Za-km-z]{25,34}$/;
function isValidAddress(addr: string): boolean {
  return VALID_EVM_ADDR.test(addr) || VALID_BSV_ADDR.test(addr);
}

// Scope the "not available" guard to /nft/* paths only.
// A blanket router.use() without a path prefix intercepts every request that
// reaches this router (e.g. /bsv-status, /staking/providers) because Express
// walks sub-routers in registration order.
router.use((req, res, next) => {
  // NFT features are enabled by default; set NFT_ENABLED=false to disable
  if (process.env.NFT_ENABLED === "false" && req.path.startsWith("/nft")) {
    return res.status(503).json({ error: "NFT features are temporarily disabled." });
  }
  return next();
});

function uid(): string {
  return crypto.randomUUID();
}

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

    if (chain)    rows = rows.filter(r => r.chain.toUpperCase() === chain.toUpperCase());
    if (category) rows = rows.filter(r => r.category === category);
    if (q)        rows = rows.filter(r => r.name.toLowerCase().includes(q.toLowerCase()));

    res.json({
      collections: rows,
      total: rows.length,
      dataSource: "seeded",
      dataSourceNote: "Collection metadata is seeded from a curated static list. Prices, volumes, and floor values are illustrative and not live market data.",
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
    if (!col) { res.status(404).json({ error: "Collection not found" }); return; }

    const nfts = await db.select().from(nftsTable)
      .where(eq(nftsTable.collectionId, col.id))
      .orderBy(asc(nftsTable.rarityRank))
      .limit(50);

    const listings = await db.select().from(nftListingsTable)
      .where(and(eq(nftListingsTable.collectionId, col.id), eq(nftListingsTable.status, "active")))
      .orderBy(asc(nftListingsTable.price))
      .limit(20);

    const activity = await db.select().from(nftActivityTable)
      .where(eq(nftActivityTable.collectionId, col.id))
      .orderBy(desc(nftActivityTable.createdAt))
      .limit(20);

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
    if (!nft) { res.status(404).json({ error: "NFT not found" }); return; }

    const [col] = await db.select().from(nftCollectionsTable)
      .where(eq(nftCollectionsTable.id, nft.collectionId));

    const listings = await db.select().from(nftListingsTable)
      .where(and(eq(nftListingsTable.nftId, nft.id), eq(nftListingsTable.status, "active")))
      .orderBy(asc(nftListingsTable.price))
      .limit(20);

    const bids = await db.select().from(nftBidsTable)
      .where(and(eq(nftBidsTable.nftId, nft.id), eq(nftBidsTable.status, "active")))
      .orderBy(desc(nftBidsTable.price))
      .limit(20);

    const activity = await db.select().from(nftActivityTable)
      .where(eq(nftActivityTable.nftId, nft.id))
      .orderBy(desc(nftActivityTable.createdAt))
      .limit(20);

    res.json({ nft, collection: col ?? null, listings, bids, activity });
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
    rows = rows.filter(r => !listingDeliveryBlockReason(r, true));
    if (chain)        rows = rows.filter(r => r.chain.toUpperCase() === chain.toUpperCase());
    if (collectionId) rows = rows.filter(r => r.collectionId === collectionId);

    res.json({ listings: rows, total: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/listings — create listing (signed seller, must own a real,
   deliverable NFT row; seeded/post listings refused, B2) */
router.post("/nft/listings", async (req, res) => {
  try {
    const {
      nftId, post_id, collectionId, seller, chain, price, price_bsv, currency, mint_currency,
    } = req.body as Record<string, string>;
    const normalizedNftId = nftId ?? post_id;
    const normalizedCollectionId = collectionId ?? (post_id ? "social-posts" : undefined);
    const normalizedPrice = price ?? price_bsv;
    const normalizedCurrency = (currency ?? mint_currency ?? "BSV").toUpperCase();
    const normalizedChain = (chain ?? "BSV").toUpperCase();
    if (!normalizedNftId || !seller || !normalizedPrice) {
      res.status(400).json({ error: "seller plus (nftId or post_id) and (price or price_bsv) are required" }); return;
    }
    const parsedPrice = parseFloat(normalizedPrice);
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      res.status(400).json({ error: "price must be a positive number" }); return;
    }
    // B2: refuse undeliverable listings before asking for a signature —
    // a social post has no ownership record a sale can transfer, and a
    // seeded mock NFT has no real asset behind it.
    const earlyBlock = nftTradeBlockReason({
      nftId: normalizedNftId, collectionId: normalizedCollectionId,
    });
    if (earlyBlock) {
      res.status(403).json({ error: earlyBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    if (!requireSocialMutationAuth(req, res, seller, "nft-list", {
      seller: seller.toLowerCase(), nftId: normalizedNftId,
      collectionId: normalizedCollectionId ?? "uncategorized",
      chain: normalizedChain, price: String(normalizedPrice), currency: normalizedCurrency,
    })) return;

    const quoteUsd = FALLBACK_PRICES[normalizedCurrency]
      ?? (USD_PEGGED_CURRENCIES.has(normalizedCurrency) ? 1 : null);
    if (!quoteUsd) {
      res.status(400).json({ error: `Unsupported listing currency: ${normalizedCurrency}` }); return;
    }
    const priceUsd = String((parsedPrice * quoteUsd).toFixed(2));
    const effectiveCollectionId = normalizedCollectionId ?? "uncategorized";
    const listingId = uid();

    // One active listing per NFT, enforced under the NFT row lock: two
    // live listings would let two buyers pay for one asset and strand
    // the second payment with no delivery (B2 repeat-sale).
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: nftRows } = await client.query(
        "SELECT owner, collection_id FROM nfts WHERE id = $1 FOR UPDATE",
        [normalizedNftId],
      );
      if (!nftRows.length) {
        await client.query("ROLLBACK");
        res.status(404).json({
          error: "NFT not found — only NFTs with a transferable ownership record can be listed. Social-post listings are disabled.",
          code: "UNDELIVERABLE_LISTING",
        }); return;
      }
      const block = nftTradeBlockReason({
        nftId: normalizedNftId,
        collectionId: nftRows[0].collection_id,
        owner: nftRows[0].owner,
      });
      if (block) {
        await client.query("ROLLBACK");
        res.status(403).json({ error: block, code: "UNDELIVERABLE_LISTING" }); return;
      }
      if (String(nftRows[0].owner ?? "").toLowerCase() !== seller.toLowerCase()) {
        await client.query("ROLLBACK");
        res.status(403).json({ error: "Only the NFT owner can list it" }); return;
      }
      const { rows: active } = await client.query(
        "SELECT id FROM nft_listings WHERE nft_id = $1 AND status = 'active' LIMIT 1",
        [normalizedNftId],
      );
      if (active.length) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "This NFT already has an active listing" }); return;
      }
      const { rows: inserted } = await client.query(
        `INSERT INTO nft_listings (id, nft_id, collection_id, seller, chain, price, currency, price_usd, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active')
         RETURNING id, nft_id AS "nftId", collection_id AS "collectionId", seller, chain,
                   price, currency, price_usd AS "priceUsd", status`,
        [listingId, normalizedNftId, effectiveCollectionId, seller.toLowerCase(),
         normalizedChain, String(normalizedPrice), normalizedCurrency, priceUsd],
      );
      await client.query(
        `INSERT INTO nft_activity (id, nft_id, collection_id, type, from_address, price, currency, price_usd, chain)
         VALUES ($1,$2,$3,'listing',$4,$5,$6,$7,$8)`,
        [uid(), normalizedNftId, effectiveCollectionId, seller.toLowerCase(),
         String(normalizedPrice), normalizedCurrency, priceUsd, normalizedChain],
      );
      await client.query("COMMIT");
      res.json({ success: true, listing: inserted[0] });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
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

/* POST /nft/bids — place bid (signed bidder; bid is an intent, accept
   requires the bidder's verified payment tx — see accept handler) */
router.post("/nft/bids", async (req, res) => {
  try {
    const { nftId, collectionId, bidder, chain, price, currency } = req.body as Record<string, string>;
    if (!nftId || !bidder || !price) {
      res.status(400).json({ error: "nftId, bidder, price are required" }); return;
    }
    const parsedBidPrice = parseFloat(price);
    if (!Number.isFinite(parsedBidPrice) || parsedBidPrice <= 0) {
      res.status(400).json({ error: "price must be a positive number" }); return;
    }
    const normalizedCurrency = (currency ?? "ETH").toUpperCase();
    const normalizedChain = (chain ?? "ETH").toUpperCase();
    // B2: no bids on seeded/post assets — accepting one could never deliver.
    const bidBlock = nftTradeBlockReason({ nftId, collectionId });
    if (bidBlock) {
      res.status(403).json({ error: bidBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    const [bidNft] = await db.select().from(nftsTable).where(eq(nftsTable.id, nftId));
    if (!bidNft) {
      res.status(404).json({
        error: "NFT not found — only NFTs with a transferable ownership record can be bid on.",
        code: "UNDELIVERABLE_LISTING",
      }); return;
    }
    const bidNftBlock = nftTradeBlockReason({
      nftId, collectionId: bidNft.collectionId, owner: bidNft.owner,
    });
    if (bidNftBlock) {
      res.status(403).json({ error: bidNftBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    if (!requireSocialMutationAuth(req, res, bidder, "nft-bid", {
      bidder: bidder.toLowerCase(), nftId, collectionId: collectionId ?? null,
      chain: normalizedChain, price: String(price), currency: normalizedCurrency,
    })) return;

    const quoteUsd = FALLBACK_PRICES[normalizedCurrency]
      ?? (USD_PEGGED_CURRENCIES.has(normalizedCurrency) ? 1 : null)
      ?? 1;
    const priceUsd = String((parsedBidPrice * quoteUsd).toFixed(2));

    const [bid] = await db.insert(nftBidsTable).values({
      id: uid(), nftId, collectionId, bidder: bidder.toLowerCase(), chain: normalizedChain,
      price: String(price), currency: normalizedCurrency, priceUsd, status: "active",
    }).returning();

    await db.insert(nftActivityTable).values({
      id: uid(), nftId, collectionId, type: "bid", fromAddress: bidder.toLowerCase(),
      price: String(price), currency: normalizedCurrency, priceUsd, chain: normalizedChain,
    });

    res.json({ success: true, bid });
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

    res.json({ owned, myListings, myBids });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/listings/:id/buy — signed buyer + verified payment tx;
   ownership moves only inside the claim transaction */
router.post("/nft/listings/:id/buy", async (req, res) => {
  try {
    const { buyer, tx_hash } = req.body as Record<string, string>;
    if (!buyer) { res.status(400).json({ error: "buyer address required" }); return; }
    if (!tx_hash || !VALID_TX_HASH.test(tx_hash)) {
      res.status(400).json({ error: "tx_hash (payment transaction hash) is required" }); return;
    }
    const [listing] = await db.select().from(nftListingsTable)
      .where(and(eq(nftListingsTable.id, req.params.id), eq(nftListingsTable.status, "active")));
    if (!listing) { res.status(404).json({ error: "Listing not found or already sold" }); return; }
    // B2: refuse seeded/post listings before signature or payment
    // verification, and purge the dead row so it cannot be re-presented.
    const [buyNft] = await db.select().from(nftsTable).where(eq(nftsTable.id, listing.nftId));
    const buyBlock = listingDeliveryBlockReason(listing, !!buyNft);
    if (buyBlock) {
      await db.update(nftListingsTable).set({ status: "cancelled" })
        .where(and(eq(nftListingsTable.id, listing.id), eq(nftListingsTable.status, "active")))
        .catch(() => undefined);
      res.status(403).json({ error: buyBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    if (listing.seller.toLowerCase() === buyer.toLowerCase()) {
      res.status(400).json({ error: "Cannot buy your own listing" }); return;
    }
    if (!requireSocialMutationAuth(req, res, buyer, "nft-buy", {
      buyer: buyer.toLowerCase(), listingId: listing.id, nftId: listing.nftId,
      seller: listing.seller.toLowerCase(), price: String(listing.price),
      currency: listing.currency, chain: listing.chain, tx_hash: tx_hash.toLowerCase(),
    })) return;

    const payment = await verifyNativeEvmPayment({
      chain: listing.chain, currency: listing.currency, txHash: tx_hash,
      expectedFrom: buyer, expectedTo: listing.seller, minAmount: String(listing.price),
    });
    if (!payment.ok) { res.status(402).json({ error: payment.reason }); return; }

    await ensurePaymentTxClaimTable(pool as any);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (!(await claimPaymentTx(client as any, tx_hash, "nft-buy"))) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "This payment transaction has already been used" }); return;
      }
      const sold = await client.query(
        "UPDATE nft_listings SET status = 'sold' WHERE id = $1 AND status = 'active' RETURNING id",
        [listing.id],
      );
      if (!sold.rows.length) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Listing is no longer active" }); return;
      }
      // Delivery is bound to the ownership transfer: no NFT row (or the
      // seller no longer owning it) means no sale, payment claim rolled
      // back with everything else. The old social-post path recorded a
      // paid sale with no transfer at all (B2).
      const { rows: nftRows } = await client.query(
        "SELECT owner FROM nfts WHERE id = $1 FOR UPDATE", [listing.nftId],
      );
      if (!nftRows.length) {
        await client.query("ROLLBACK");
        res.status(409).json({
          error: "This listing has no NFT record to transfer; sale refused.",
          code: "UNDELIVERABLE_LISTING",
        }); return;
      }
      if (String(nftRows[0].owner ?? "").toLowerCase() !== listing.seller.toLowerCase()) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Seller no longer owns this NFT" }); return;
      }
      await client.query("UPDATE nfts SET owner = $1 WHERE id = $2",
        [buyer.toLowerCase(), listing.nftId]);
      await client.query(
        `INSERT INTO nft_activity (id, nft_id, collection_id, type, from_address, to_address, price, currency, price_usd, tx_hash, chain)
         VALUES ($1,$2,$3,'sale',$4,$5,$6,$7,$8,$9,$10)`,
        [uid(), listing.nftId, listing.collectionId, listing.seller, buyer.toLowerCase(),
         listing.price, listing.currency, listing.priceUsd ?? "0", tx_hash.toLowerCase(), listing.chain],
      );
      await client.query(
        "UPDATE nft_bids SET status = 'cancelled' WHERE nft_id = $1 AND status = 'active'",
        [listing.nftId],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    res.json({ success: true, listing, buyer: buyer.toLowerCase(), price: listing.price, currency: listing.currency, tx_hash: tx_hash.toLowerCase() });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* POST /nft/bids/:id/accept — signed owner accepts; requires the
   bidder's verified payment tx to the seller before ownership moves */
router.post("/nft/bids/:id/accept", async (req, res) => {
  try {
    const { seller, tx_hash } = req.body as Record<string, string>;
    if (!seller) { res.status(400).json({ error: "seller address required" }); return; }
    if (!tx_hash || !VALID_TX_HASH.test(tx_hash)) {
      res.status(400).json({ error: "tx_hash (bidder payment transaction hash) is required" }); return;
    }
    const [bid] = await db.select().from(nftBidsTable)
      .where(and(eq(nftBidsTable.id, req.params.id), eq(nftBidsTable.status, "active")));
    if (!bid) { res.status(404).json({ error: "Bid not found or no longer active" }); return; }
    const [nft] = await db.select().from(nftsTable).where(eq(nftsTable.id, bid.nftId));
    if (!nft) { res.status(404).json({ error: "NFT not found" }); return; }
    const acceptBlock = nftTradeBlockReason({
      nftId: bid.nftId, collectionId: nft.collectionId, owner: nft.owner,
    });
    if (acceptBlock) {
      res.status(403).json({ error: acceptBlock, code: "UNDELIVERABLE_LISTING" }); return;
    }
    if ((nft.owner ?? "").toLowerCase() !== seller.toLowerCase()) {
      res.status(403).json({ error: "Only the NFT owner can accept bids" }); return;
    }
    if (!requireSocialMutationAuth(req, res, seller, "nft-accept-bid", {
      seller: seller.toLowerCase(), bidId: bid.id, nftId: bid.nftId,
      bidder: bid.bidder.toLowerCase(), price: String(bid.price),
      currency: bid.currency, chain: bid.chain, tx_hash: tx_hash.toLowerCase(),
    })) return;

    const payment = await verifyNativeEvmPayment({
      chain: bid.chain, currency: bid.currency, txHash: tx_hash,
      expectedFrom: bid.bidder, expectedTo: seller, minAmount: String(bid.price),
    });
    if (!payment.ok) { res.status(402).json({ error: payment.reason }); return; }

    await ensurePaymentTxClaimTable(pool as any);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (!(await claimPaymentTx(client as any, tx_hash, "nft-accept-bid"))) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "This payment transaction has already been used" }); return;
      }
      const { rows: nftRows } = await client.query(
        "SELECT owner FROM nfts WHERE id = $1 FOR UPDATE", [bid.nftId],
      );
      if (!nftRows.length || String(nftRows[0].owner ?? "").toLowerCase() !== seller.toLowerCase()) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Seller no longer owns this NFT" }); return;
      }
      const accepted = await client.query(
        "UPDATE nft_bids SET status = 'accepted' WHERE id = $1 AND status = 'active' RETURNING id",
        [bid.id],
      );
      if (!accepted.rows.length) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Bid is no longer active" }); return;
      }
      await client.query(
        "UPDATE nft_bids SET status = 'cancelled' WHERE nft_id = $1 AND status = 'active'",
        [bid.nftId],
      );
      await client.query("UPDATE nfts SET owner = $1 WHERE id = $2",
        [bid.bidder.toLowerCase(), bid.nftId]);
      await client.query(
        "UPDATE nft_listings SET status = 'sold' WHERE nft_id = $1 AND status = 'active'",
        [bid.nftId],
      );
      await client.query(
        `INSERT INTO nft_activity (id, nft_id, collection_id, type, from_address, to_address, price, currency, price_usd, tx_hash, chain)
         VALUES ($1,$2,$3,'sale',$4,$5,$6,$7,$8,$9,$10)`,
        [uid(), bid.nftId, bid.collectionId ?? "uncategorized", seller.toLowerCase(),
         bid.bidder.toLowerCase(), bid.price, bid.currency, bid.priceUsd ?? "0",
         tx_hash.toLowerCase(), bid.chain],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    res.json({ success: true, bid, seller: seller.toLowerCase(), buyer: bid.bidder, price: bid.price, currency: bid.currency, tx_hash: tx_hash.toLowerCase() });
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

    if (type)         rows = rows.filter(r => r.type === type);
    if (collectionId) rows = rows.filter(r => r.collectionId === collectionId);

    res.json({ activity: rows, total: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
