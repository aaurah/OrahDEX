import { Router, type IRouter } from "express";
import { creditBalanceCanonical } from "../lib/canonicalCredit.js";
import crypto from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";
import {
  issueTradeChallenge, verifyTradeSignature,
  issueCreatorProfileChallenge, verifyCreatorProfileSignature,
} from "../lib/walletAuth.js";
import { handleSocialChallenge, requireSocialMutationAuth } from "../lib/socialMutationAuth.js";
import { calcBuy, calcSell, assertReserveInvariant, createKeyedMutex } from "../lib/creatorCoinReserve.mjs";
import { validateImageUrl } from "../lib/socialPostValidation.mjs";
import { rejectUnverifiedMoneyPath } from "../lib/unverifiedMoneyPaths.mjs";
import {
  creatorProfileFieldsError, creatorProfileUpdateContext, creatorProfileDeleteContext,
  creatorProfileContextError,
} from "../lib/creatorProfileContext.mjs";
import rateLimit from "express-rate-limit";

// Challenge issuance is unauthenticated; throttle it (re-audit 14 F-6).
const challengeLimiter = rateLimit({
  windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "Too many challenge requests — please wait a minute." }),
});

// Per-coin trade serialisation (F-3 defence in depth; the DB row lock
// below is the cross-instance guard).
const coinTradeMutex = createKeyedMutex();

function isEvmAddress(s: unknown): s is string {
  return typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
}

const router: IRouter = Router();
function uid() { return crypto.randomUUID(); }

/* ── Constants ──────────────────────────────────────────────────────────────── */
const BSV_USD = 16; // rough peg for display
const INIT_VIRTUAL_BSV = 30;
// Bonding-curve virtual reserve: TOTAL_SUPPLY + 73_000_191 buffer
// (matches pump.fun-style initialisation — this is NOT a credential)
const TOTAL_SUPPLY = 1_000_000_000;
const INIT_VIRTUAL_TOKENS = TOTAL_SUPPLY + 73_000_191;
const POSTGRES_UNDEFINED_COLUMN_ERROR = "42703";


/* ── Multi-asset payment helpers ───────────────────────────────────────────── */
/**
 * Look up live USD price for an asset symbol from the markets table.
 * Returns null if the asset has no USD pair (caller should reject the trade).
 * BSV always returns the rough peg used elsewhere in this module.
 */
async function getAssetUsdPrice(symbol: string): Promise<number | null> {
  const s = symbol.toUpperCase();
  if (s === "USDT" || s === "USDC" || s === "USD") return 1;
  // Prefer USDT pair, fall back to USDC.
  const { rows } = await pool.query(
    `SELECT last_price FROM markets
     WHERE base_asset = $1 AND quote_asset IN ('USDT','USDC')
     ORDER BY CASE quote_asset WHEN 'USDT' THEN 0 ELSE 1 END
     LIMIT 1`,
    [s],
  );
  const px = parseFloat(rows[0]?.last_price ?? "0");
  return Number.isFinite(px) && px > 0 ? px : null;
}

type SqlClient = {
  query: (sql: string, params?: any[]) => Promise<{ rows: any[] }>;
  release: () => void;
};

async function resolveColumn(
  client: SqlClient,
  table: string,
  candidates: string[],
): Promise<string | null> {
  const { rows } = await client.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = $1
        AND column_name = ANY($2::text[])`,
    [table, candidates],
  );
  const available = new Set((rows as Array<{ column_name: string }>).map((r) => r.column_name));
  for (const col of candidates) {
    if (available.has(col)) return col;
  }
  return null;
}

/* ── GET /social/creators ─────────────────────────────────────────────────── */
router.get("/social/creators", async (req, res) => {

  try {
    const { q, sort = "market_cap" } = req.query as Record<string, string>;
    const offset = parseInt((req.query.offset as string) ?? "0", 10);
    const limit  = Math.min(parseInt((req.query.limit  as string) ?? "20", 10), 50);

    let where = "WHERE 1=1";
    const params: any[] = [];
    if (q) {
      params.push(`%${q}%`);
      where += ` AND (cp.username ILIKE $${params.length} OR cp.bio ILIKE $${params.length})`;
    }

    const orderBy = sort === "newest" ? "cp.created_at DESC" : sort === "followers" ? "cp.follower_count DESC" : "cc.market_cap_usd DESC";
    params.push(limit, offset);

    const { rows } = await pool.query(
      `SELECT cp.*, cc.symbol, cc.name as coin_name, cc.price_usd, cc.market_cap_usd, cc.ath_usd, cc.volume_24h_usd, cc.holder_count, cc.circulating_supply, cc.virtual_bsv, cc.virtual_tokens, cc.price_bsv
       FROM creator_profiles cp
       LEFT JOIN creator_coins cc ON cp.address = cc.creator_address
       ${where} ORDER BY ${orderBy} LIMIT $${params.length-1} OFFSET $${params.length}`,
      params,
    );
    res.json({ creators: rows });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/creators/:address ───────────────────────────────────────── */
router.get("/social/creators/:address", async (req, res) => {

  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { rows: profiles } = await pool.query(
      `SELECT cp.*, cc.symbol, cc.name as coin_name, cc.price_usd, cc.market_cap_usd, cc.ath_usd, cc.volume_24h_usd, cc.holder_count, cc.trade_count, cc.circulating_supply, cc.virtual_bsv, cc.virtual_tokens, cc.price_bsv, cc.total_supply
       FROM creator_profiles cp
       LEFT JOIN creator_coins cc ON LOWER(cp.address) = LOWER(cc.creator_address)
       WHERE LOWER(cp.address) = $1`, [address],
    );

    if (!profiles.length) {
      // auto-create profile
      await pool.query(
        `INSERT INTO creator_profiles (address, username) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [address, address.slice(0, 10)],
      );
      const symbol = address.slice(2, 7).toUpperCase();
      await pool.query(
        `INSERT INTO creator_coins (creator_address, symbol, name, virtual_bsv, virtual_tokens) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [address, symbol, `${symbol} Creator Coin`, INIT_VIRTUAL_BSV, INIT_VIRTUAL_TOKENS],
      );
      const { rows: newProfile } = await pool.query(
        `SELECT cp.*, cc.symbol, cc.name as coin_name, cc.price_usd, cc.market_cap_usd, cc.ath_usd, cc.virtual_bsv, cc.virtual_tokens, cc.price_bsv, cc.holder_count, cc.circulating_supply, cc.total_supply
         FROM creator_profiles cp LEFT JOIN creator_coins cc ON LOWER(cp.address) = LOWER(cc.creator_address) WHERE LOWER(cp.address) = $1`, [address],
      );
      const { rows: posts } = await pool.query("SELECT * FROM social_posts WHERE LOWER(creator) = $1 AND COALESCE(status,'active') <> 'deleted' ORDER BY created_at DESC LIMIT 100", [address]);
      const profile = newProfile[0] ?? null;
      if (profile) profile.post_count = posts.length;
      res.json({ profile, posts: posts.map((r: any) => { const { inscription_id, ...rest } = r; return rest; }), topHolders: [], trades: [] });
      return;
    }

    const [{ rows: posts }, { rows: topHolders }, { rows: trades }, { rows: nftStats }, { rows: nftHolders }, { rows: holdingsRows }] = await Promise.all([
      pool.query("SELECT * FROM social_posts WHERE LOWER(creator) = $1 AND COALESCE(status,'active') <> 'deleted' ORDER BY created_at DESC LIMIT 100", [address]),
      pool.query(
        `SELECT ch.holder, ch.amount, cp.username, cp.avatar_url
         FROM coin_holdings ch
         LEFT JOIN creator_profiles cp ON LOWER(cp.address) = LOWER(ch.holder)
         WHERE LOWER(ch.coin_creator) = $1 AND ch.amount > 0
         ORDER BY ch.amount DESC LIMIT 50`, [address],
      ),
      pool.query("SELECT * FROM coin_trades WHERE LOWER(coin_creator) = $1 ORDER BY created_at DESC LIMIT 20", [address]),
      // NFT market cap: sum of (mint_count * mint_price_usd) across all posts
      pool.query(
        `SELECT COALESCE(SUM(mint_count * mint_price_usd), 0) AS nft_market_cap_usd
         FROM social_posts WHERE LOWER(creator) = $1`, [address],
      ),
      // NFT holders: distinct minters across all creator's posts
      pool.query(
        `SELECT COUNT(DISTINCT pm.minter) AS nft_holder_count
         FROM post_mints pm
         JOIN social_posts sp ON pm.post_id = sp.id
         WHERE LOWER(sp.creator) = $1`, [address],
      ),
      // Coins this user is holding (excluding their own coin)
      pool.query(
        `SELECT ch.coin_creator, ch.amount, cc.symbol, cc.price_usd, cp.username, cp.avatar_url
         FROM coin_holdings ch
         LEFT JOIN creator_coins cc ON LOWER(cc.creator_address) = LOWER(ch.coin_creator)
         LEFT JOIN creator_profiles cp ON LOWER(cp.address) = LOWER(ch.coin_creator)
         WHERE LOWER(ch.holder) = $1 AND ch.amount > 0
         ORDER BY ch.amount DESC`, [address],
      ),
    ]);

    const nftMarketCap = parseFloat(nftStats[0]?.nft_market_cap_usd ?? 0);
    const nftHolderCount = parseInt(nftHolders[0]?.nft_holder_count ?? 0, 10);
    const realHolderCount = topHolders.length;
    const holdingCount = holdingsRows.length;

    const raw = profiles[0];
    const profile = {
      ...raw,
      post_count: posts.length,
      // If DEX coin has no market cap yet, use NFT mint value instead
      market_cap_usd: (raw.market_cap_usd > 0 ? raw.market_cap_usd : 0) + nftMarketCap,
      ath_usd: Math.max(raw.ath_usd ?? 0, nftMarketCap),
      // Use the real live count from coin_holdings, falling back to NFT buyers
      holder_count: Math.max(realHolderCount, nftHolderCount),
      holding_count: holdingCount,
    };
    res.json({ profile, posts: posts.map((r: any) => { const { inscription_id, ...rest } = r; return rest; }), topHolders, trades, holdings: holdingsRows });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── POST /social/creators/:address/challenge ─────────────────────────────── */
// Signed challenge for profile update/delete. Non-EVM creator addresses have
// no signed flow and fail closed until one exists.
router.post("/social/creators/:address/challenge", challengeLimiter, (req, res) => {
  const address = req.params.address ?? "";
  const action = (req.body as any)?.action;
  if (!isEvmAddress(address)) {
    res.status(400).json({ error: "address must be an EVM (0x…) address", code: "UNSUPPORTED_WALLET_FORMAT" });
    return;
  }
  if (action !== "update" && action !== "delete") {
    res.status(400).json({ error: "action must be 'update' or 'delete'" });
    return;
  }
  // B4: the challenge binds the exact fields being updated (or the delete
  // confirmation), so a signature cannot be replayed with other fields.
  if (action === "update") {
    // NFT09: challenge issuance takes only the hash+length context —
    // raw avatar/cover data-URLs must not be uploaded to get a challenge.
    if ((req.body as any)?.fields !== undefined) {
      res.status(400).json({ error: "send context (sha256+length per field), not raw fields" }); return;
    }
    const contextError = creatorProfileContextError((req.body as any)?.context);
    if (contextError) { res.status(400).json({ error: contextError }); return; }
    res.json(issueCreatorProfileChallenge({
      walletAddress: address, action,
      context: (req.body as any).context,
    }));
    return;
  }
  res.json(issueCreatorProfileChallenge({
    walletAddress: address, action,
    context: creatorProfileDeleteContext((req.body as any)?.confirm),
  }));
});

function requireCreatorProfileAuth(
  req: any, res: any, address: string, action: "update" | "delete", context: unknown,
): boolean {
  if (!isEvmAddress(address)) {
    res.status(403).json({
      error: "Creator profile changes require a signed EVM challenge; non-EVM creators are not supported yet.",
      code: "UNSUPPORTED_WALLET_FORMAT",
    });
    return false;
  }
  const nonce = req.body?.nonce;
  const signature = req.body?.signature;
  if (typeof nonce !== "string" || typeof signature !== "string") {
    res.status(401).json({ error: "Signed challenge required. Call POST /api/social/creators/:address/challenge first." });
    return false;
  }
  try {
    verifyCreatorProfileSignature({ walletAddress: address, nonce, signature, action, context });
    return true;
  } catch (e: any) {
    res.status(401).json({ error: e?.message ?? "Invalid signature" });
    return false;
  }
}

/* ── POST /social/creators/:address/update ────────────────────────────────── */
router.post("/social/creators/:address/update", async (req, res) => {
  try {
    const addr = (req.params.address ?? "").toLowerCase();
    if (!isEvmAddress(addr)) { res.status(400).json({ error: "valid EVM address required" }); return; }
    const body = req.body as Record<string, string | null | undefined>;
    const fieldsError = creatorProfileFieldsError(body);
    if (fieldsError) { res.status(400).json({ error: fieldsError }); return; }
    // B4: recompute the signed context from the actual mutation fields.
    if (!requireCreatorProfileAuth(
      req, res, req.params.address ?? "", "update", creatorProfileUpdateContext(body),
    )) return;
    // Treat undefined as "leave alone"; treat empty string / null as "explicit clear".
    const norm = (v: string | null | undefined) =>
      v === undefined ? undefined : (v === null || v === "" ? null : v);
    for (const key of ["avatar_url", "cover_url"] as const) {
      const v = norm(body[key]);
      if (v != null) {
        const check = validateImageUrl(v);
        if (!check.ok) { res.status(400).json({ error: `${key}: ${check.error}` }); return; }
      }
    }
    const fields = {
      username:  norm(body.username),
      bio:       norm(body.bio),
      avatar_url:norm(body.avatar_url),
      cover_url: norm(body.cover_url),
      website:   norm(body.website),
      twitter:   norm(body.twitter),
      instagram: norm(body.instagram),
    };
    // Update by lowercased address (canonical) — collapses any case-variant rows.
    const sets: string[] = []; const vals: unknown[] = [addr]; let i = 2;
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      sets.push(`${k} = $${i++}`);
      vals.push(v);
    }
    if (sets.length === 0) { res.json({ success: true }); return; }
    sets.push("updated_at = NOW()");

    const { rowCount } = await pool.query(
      `UPDATE creator_profiles SET ${sets.join(", ")} WHERE LOWER(address) = $1`,
      vals,
    );
    if (rowCount === 0) {
      // First-time profile create
      await pool.query(
        `INSERT INTO creator_profiles (address, username, bio, avatar_url, cover_url, website, twitter, instagram)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (address) DO NOTHING`,
        [addr, fields.username, fields.bio, fields.avatar_url, fields.cover_url, fields.website, fields.twitter, fields.instagram],
      );
    }
    res.json({ success: true });
  } catch (err: any) {
    console.error("creator update failed:", err);
    res.status(500).json({ error: "Update failed" });
  }
});

/* ── POST /social/trade/challenge ─────────────────────────────────────────── */
// Mint a single-use, 5-minute signing challenge for a creator-coin trade.
// External EVM wallets must sign this and pass nonce+signature to /trade.
router.post("/social/trade/challenge", challengeLimiter, (req, res) => {
  // Re-audit 15 A1 hard disable: do not mint a nonce for a dead trade path.
  if (rejectUnverifiedMoneyPath(res, "creator-trade")) return;
  try {
    const { walletAddress, creator, side, amount, asset } = req.body as Record<string, any>;
    if (!isEvmAddress(walletAddress)) { res.status(400).json({ error: "walletAddress must be a 0x… EVM address" }); return; }
    if (!isEvmAddress(creator) && typeof creator !== "string") { res.status(400).json({ error: "creator is required" }); return; }
    if (side !== "buy" && side !== "sell") { res.status(400).json({ error: "side must be buy or sell" }); return; }
    const amt = String(amount ?? "");
    if (!amt || !Number.isFinite(parseFloat(amt))) { res.status(400).json({ error: "amount is required" }); return; }
    const a = String(asset ?? "BSV").toUpperCase();
    const challenge = issueTradeChallenge({ walletAddress, creator: String(creator), side, amount: amt, asset: a });
    res.json(challenge);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to issue challenge" });
  }
});

/* ── POST /social/creators/:address/trade ─────────────────────────────────── */
router.post("/social/creators/:address/trade", async (req, res) => {
  // Re-audit 15 A1 hard disable (virtual, unfunded reserves): refuse before
  // signature verification consumes the single-use nonce or any ledger write.
  if (rejectUnverifiedMoneyPath(res, "creator-trade")) return;
  // Serialise per coin so concurrent trades cannot price off the same
  // reserve snapshot (F-3); DB FOR UPDATE + CAS below guard cross-instance.
  return coinTradeMutex.run((req.params.address ?? "").toLowerCase(), async () => {
  try {
    // ── Require a signed challenge for every trader ─────────────────────
    // Non-EVM identifiers (incl. reserved system rows) have no signed flow
    // and are rejected; internal/custodial EVM wallets get no exemption —
    // existence in the registry is not proof the caller owns the row.
    const reqTrader = (req.body as any)?.trader;
    if (!isEvmAddress(reqTrader)) {
      res.status(400).json({ error: "trader must be an EVM (0x…) address", code: "UNSUPPORTED_WALLET_FORMAT" });
      return;
    }
    {
      const sig   = (req.body as any)?.signature;
      const nonce = (req.body as any)?.nonce;
      if (typeof sig !== "string" || typeof nonce !== "string") {
        res.status(401).json({ error: "Signed challenge required. Call POST /api/social/trade/challenge first." });
        return;
      }
      const side = (req.body as any)?.trade_type;
      const amount = side === "buy"
        ? String((req.body as any)?.bsv_amount ?? "")
        : String((req.body as any)?.token_amount ?? "");
      const asset = String((req.body as any)?.payment_asset ?? "BSV").toUpperCase();
      try {
        verifyTradeSignature({
          walletAddress: reqTrader, nonce, signature: sig,
          creator: req.params.address, side, amount, asset,
        });
      } catch (e: any) {
        res.status(401).json({ error: e?.message ?? "Invalid signature" });
        return;
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const address = (req.params.address ?? "").toLowerCase();
      const rawBody = req.body as Record<string, any>;
      const trader = String(rawBody.trader ?? "").toLowerCase();
      const { trade_type, bsv_amount, token_amount, payment_asset } = rawBody;
      const payAsset = String(payment_asset ?? "BSV").toUpperCase();
      // Conversion ratio: 1 unit of payAsset = `payAssetPerBsv` BSV.
      // For payAsset = BSV this is 1. For others we use live USD prices.
      let payAssetPerBsv = 1;
      if (payAsset !== "BSV") {
        const [payUsd, bsvUsd] = await Promise.all([getAssetUsdPrice(payAsset), getAssetUsdPrice("BSV")]);
        if (!payUsd || !bsvUsd) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: `No live price for ${payAsset} or BSV` });
          return;
        }
        payAssetPerBsv = payUsd / bsvUsd;
      }
      if (!trader || !trade_type) {
        await client.query("ROLLBACK");
        res.status(400).json({ error: "trader and trade_type required" });
        return;
      }
      if (trade_type !== "buy" && trade_type !== "sell") {
        await client.query("ROLLBACK");
        res.status(400).json({ error: "Invalid trade_type" });
        return;
      }

      // Lock the coin row FIRST (consistent order: coin → balance/holding)
      // so reserve read-modify-write is atomic against concurrent trades.
      const { rows: coins } = await client.query(
        "SELECT * FROM creator_coins WHERE LOWER(creator_address) = $1 FOR UPDATE", [address]);
      if (!coins.length) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "Coin not found" });
        return;
      }
      if (coins.length > 1) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Duplicate coin rows for this creator; contact support.", code: "DUPLICATE_COIN_ROWS" });
        return;
      }
      const coin = coins[0];

      const vBsv = parseFloat(coin.virtual_bsv);
      const vTok = parseFloat(coin.virtual_tokens);
      const circulating = parseFloat(coin.circulating_supply);

      let newVBsv: number, newVTok: number, tokensExchanged: number, bsvExchanged: number, pricePerToken: number;

      if (trade_type === "buy") {
        // Client sends `bsv_amount` as the amount in payAsset units (named for legacy reasons).
        const payIn = parseFloat(String(bsv_amount));
        if (!Number.isFinite(payIn) || payIn <= 0) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: "amount must be greater than 0" });
          return;
        }
        const bsvIn = payIn * payAssetPerBsv;

        const { rows: bsvRows } = await client.query(
          // Seeded funds are demo liquidity and should not be spendable by users.
          `SELECT wallet_address, GREATEST(0, available - COALESCE(seeded, 0)) AS available
           FROM user_balances
           WHERE LOWER(wallet_address) = $1 AND asset_symbol = $2
          FOR UPDATE`,
          [trader, payAsset],
        );
        if (!bsvRows.length) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: `Insufficient ${payAsset} balance` });
          return;
        }
        if (bsvRows.length > 1) {
          // Case-variant duplicate rows: debiting WHERE LOWER(...) would hit
          // every row. Refuse until duplicates are quarantined/canonicalised.
          await client.query("ROLLBACK");
          res.status(409).json({ error: "Duplicate balance rows for this wallet; contact support.", code: "DUPLICATE_BALANCE_ROWS" });
          return;
        }
        const availablePay = parseFloat((bsvRows[0] as { available?: string } | undefined)?.available ?? "0");
        if (availablePay < payIn) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: `Insufficient ${payAsset} balance` });
          return;
        }

        const calc = calcBuy(vBsv, vTok, bsvIn);
        assertReserveInvariant({ vBsv, vTok, newVBsv: calc.newVBsv, newVTok: calc.newVTok });
        newVBsv = calc.newVBsv; newVTok = calc.newVTok;
        tokensExchanged = calc.tokensOut; bsvExchanged = bsvIn;
        pricePerToken = calc.pricePerToken;

        await client.query(
          `UPDATE user_balances
           SET available = available - $1, updated_at = NOW()
           WHERE wallet_address = $2 AND asset_symbol = $3`,
          [payIn.toFixed(18), (bsvRows[0] as any).wallet_address, payAsset],
        );

        // update holding
        await client.query(
          `INSERT INTO coin_holdings (id, coin_creator, holder, amount, avg_buy_price_bsv)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (coin_creator, holder) DO UPDATE SET
             amount = coin_holdings.amount + EXCLUDED.amount,
             avg_buy_price_bsv = (coin_holdings.avg_buy_price_bsv * coin_holdings.amount + EXCLUDED.avg_buy_price_bsv * EXCLUDED.amount) / (coin_holdings.amount + EXCLUDED.amount),
             updated_at = NOW()`,
          [uid(), address, trader, tokensExchanged, pricePerToken.toFixed(12)],
        );
      } else {
        const tokensIn = parseFloat(String(token_amount));
        if (!Number.isFinite(tokensIn) || tokensIn <= 0) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: "token_amount must be greater than 0" });
          return;
        }

        const { rows: holdingRows } = await client.query(
          `SELECT coin_creator, holder, amount
           FROM coin_holdings
           WHERE LOWER(coin_creator) = $1 AND LOWER(holder) = $2
          FOR UPDATE`,
          [address, trader],
        );
        if (!holdingRows.length) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: "Insufficient token balance" });
          return;
        }
        if (holdingRows.length > 1) {
          await client.query("ROLLBACK");
          res.status(409).json({ error: "Duplicate holdings rows for this wallet; contact support.", code: "DUPLICATE_HOLDINGS_ROWS" });
          return;
        }
        const held = parseFloat((holdingRows[0] as { amount?: string } | undefined)?.amount ?? "0");
        if (held < tokensIn) {
          await client.query("ROLLBACK");
          res.status(400).json({ error: "Insufficient token balance" });
          return;
        }

        const calc = calcSell(vBsv, vTok, tokensIn);
        assertReserveInvariant({ vBsv, vTok, newVBsv: calc.newVBsv, newVTok: calc.newVTok, bsvOut: calc.bsvOut });
        newVBsv = calc.newVBsv; newVTok = calc.newVTok;
        tokensExchanged = tokensIn; bsvExchanged = calc.bsvOut;
        pricePerToken = calc.pricePerToken;

        await client.query(
          `UPDATE coin_holdings SET amount = amount - $1, updated_at = NOW()
            WHERE coin_creator = $2 AND holder = $3`,
          [tokensExchanged, (holdingRows[0] as any).coin_creator, (holdingRows[0] as any).holder],
        );

        // Credit proceeds in the same payment asset the user is trading with.
        const payOut = bsvExchanged / payAssetPerBsv;
        await creditBalanceCanonical(client, trader, payAsset, payOut.toFixed(18));
      }

      const newPrice = newVBsv / newVTok;
      const newPriceUsd = newPrice * BSV_USD;
      const newCirculating = trade_type === "buy" ? circulating + tokensExchanged : circulating - tokensExchanged;
      const newMcap = (newPriceUsd * newCirculating).toFixed(2);
      const newAth = Math.max(parseFloat(coin.ath_usd ?? "0"), newPriceUsd);

      const { rows: holdersCount } = await client.query(
        "SELECT COUNT(*) as cnt FROM coin_holdings WHERE LOWER(coin_creator) = $1 AND amount > 0", [address],
      );

      // Compare-and-swap on the reserve snapshot we priced from: if the
      // row moved under us despite the lock, refuse rather than overwrite.
      const reserveUpdate = await client.query(
        `UPDATE creator_coins SET virtual_bsv = $1, virtual_tokens = $2, price_bsv = $3, price_usd = $4,
         market_cap_usd = $5, ath_usd = $6, circulating_supply = $7,
         volume_24h_usd = volume_24h_usd + $8, trade_count = trade_count + 1,
         holder_count = $9
         WHERE LOWER(creator_address) = $10 AND virtual_bsv = $11 AND virtual_tokens = $12`,
        [newVBsv.toFixed(8), Math.floor(newVTok), newPrice.toFixed(12), newPriceUsd.toFixed(8),
         newMcap, newAth.toFixed(8), Math.max(0, newCirculating), (bsvExchanged * BSV_USD).toFixed(2),
         holdersCount[0].cnt, address, coin.virtual_bsv, coin.virtual_tokens],
      );
      if (!reserveUpdate.rowCount) {
        throw new Error("RESERVE_CAS_CONFLICT: coin reserve changed concurrently; trade refused");
      }

      await client.query(
        `INSERT INTO coin_trades (id, coin_creator, trader, trade_type, bsv_amount, token_amount, price_bsv, price_usd)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [uid(), address, trader, trade_type, bsvExchanged.toFixed(8), tokensExchanged, newPrice.toFixed(12), newPriceUsd.toFixed(8)],
      );

      await client.query("COMMIT");
      res.json({
        success: true,
        tokensExchanged,
        bsvExchanged: bsvExchanged.toFixed(8),
        newPrice: newPriceUsd,
        newMarketCap: newMcap,
      });
    } catch (err: any) {
      await client.query("ROLLBACK");
      logger.error({ err, address: req.params.address }, "Creator coin trade failed");
      res.status(500).json({ error: "Trade failed" });
    } finally {
      client.release();
    }
  } catch (err: any) {
    logger.error({ err, address: req.params.address }, "Creator coin trade connection failed");
    res.status(500).json({ error: "Trade failed" });
  }
  });
});

/* ── GET /social/quote/:address ───────────────────────────────────────────── */
router.get("/social/quote/:address", async (req, res) => {
  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { type = "buy", bsv_amount, token_amount } = req.query as Record<string, string>;
    const { rows: coins } = await pool.query("SELECT * FROM creator_coins WHERE LOWER(creator_address) = $1", [address]);
    if (!coins.length) { res.status(404).json({ error: "Coin not found" }); return; }
    const coin = coins[0];
    const vBsv = parseFloat(coin.virtual_bsv);
    const vTok = parseFloat(coin.virtual_tokens);

    const payAsset = String((req.query.payment_asset as string) ?? "BSV").toUpperCase();
    let payAssetPerBsv = 1;
    if (payAsset !== "BSV") {
      const [payUsd, bsvUsd] = await Promise.all([getAssetUsdPrice(payAsset), getAssetUsdPrice("BSV")]);
      if (!payUsd || !bsvUsd) { res.status(400).json({ error: `No live price for ${payAsset}` }); return; }
      payAssetPerBsv = payUsd / bsvUsd;
    }

    if (type === "buy") {
      const payIn = parseFloat(bsv_amount ?? "0.01");
      const bsvIn = payIn * payAssetPerBsv;
      const calc = calcBuy(vBsv, vTok, bsvIn);
      res.json({ tokensOut: calc.tokensOut, fee: calc.fee, priceImpact: (bsvIn / vBsv * 100).toFixed(2) });
    } else {
      const tokensIn = parseFloat(token_amount ?? "1000000");
      const calc = calcSell(vBsv, vTok, tokensIn);
      const payOut = calc.bsvOut / payAssetPerBsv;
      res.json({ bsvOut: payOut.toFixed(18), fee: calc.fee, priceImpact: (tokensIn / vTok * 100).toFixed(2) });
    }
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── POST /social/challenge ───────────────────────────────────────────────── */
// Signed single-use challenge for social mutations (follow/post/like/comment/
// follow-official). Context binds target + payload essentials.
router.post("/social/challenge", challengeLimiter, handleSocialChallenge);

/* ── POST /social/follow ──────────────────────────────────────────────────── */
router.post("/social/follow", async (req, res) => {
  try {
    const body = req.body as Record<string, string>;
    const follower = (body.follower ?? "").toLowerCase();
    const following = (body.following ?? "").toLowerCase();
    if (!follower || !following) { res.status(400).json({ error: "follower and following required" }); return; }
    if (follower === following) { res.status(400).json({ error: "cannot follow yourself" }); return; }
    if (!requireSocialMutationAuth(req, res, body.follower, "follow", { follower, following })) return;

    const { rows: existing } = await pool.query(
      "SELECT id FROM social_follows WHERE LOWER(follower) = $1 AND LOWER(following) = $2", [follower, following],
    );
    if (existing.length > 0) {
      await pool.query("DELETE FROM social_follows WHERE LOWER(follower) = $1 AND LOWER(following) = $2", [follower, following]);
      await pool.query("UPDATE creator_profiles SET follower_count = GREATEST(0, follower_count - 1) WHERE LOWER(address) = $1", [following]);
      await pool.query("UPDATE creator_profiles SET following_count = GREATEST(0, following_count - 1) WHERE LOWER(address) = $1", [follower]);
      res.json({ following: false });
    } else {
      await pool.query("INSERT INTO social_follows (id, follower, following) VALUES ($1,$2,$3)", [uid(), follower, following]);
      await pool.query("UPDATE creator_profiles SET follower_count = follower_count + 1 WHERE LOWER(address) = $1", [following]);
      await pool.query("UPDATE creator_profiles SET following_count = following_count + 1 WHERE LOWER(address) = $1", [follower]);
      res.json({ following: true });
    }
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/creators/:address/holders ──────────────────────────────── */
router.get("/social/creators/:address/holders", async (req, res) => {
  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { rows } = await pool.query(
      `SELECT ch.holder, ch.amount, cp.username, cp.avatar_url
       FROM coin_holdings ch
       LEFT JOIN creator_profiles cp ON LOWER(cp.address) = LOWER(ch.holder)
       WHERE LOWER(ch.coin_creator) = $1 AND ch.amount > 0
       ORDER BY ch.amount DESC LIMIT 50`, [address],
    );
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/creators/:address/followers ─────────────────────────────── */
router.get("/social/creators/:address/followers", async (req, res) => {
  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { rows } = await pool.query(
      `SELECT sf.follower as address, cp.username, cp.avatar_url, cp.is_verified
       FROM social_follows sf
       LEFT JOIN creator_profiles cp ON LOWER(cp.address) = LOWER(sf.follower)
       WHERE LOWER(sf.following) = $1
       ORDER BY sf.created_at DESC LIMIT 100`, [address],
    );
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/creators/:address/following ─────────────────────────────── */
router.get("/social/creators/:address/following", async (req, res) => {
  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { rows } = await pool.query(
      `SELECT sf.following as address, cp.username, cp.avatar_url, cp.is_verified
       FROM social_follows sf
       LEFT JOIN creator_profiles cp ON LOWER(cp.address) = LOWER(sf.following)
       WHERE LOWER(sf.follower) = $1
       ORDER BY sf.created_at DESC LIMIT 100`, [address],
    );
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/holdings/:address ───────────────────────────────────────── */
router.get("/social/holdings/:address", async (req, res) => {
  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { rows } = await pool.query(
      `SELECT ch.*, cp.username, cp.avatar_url, cc.symbol, cc.price_usd, cc.market_cap_usd
       FROM coin_holdings ch
       LEFT JOIN creator_profiles cp ON LOWER(cp.address) = LOWER(ch.coin_creator)
       LEFT JOIN creator_coins cc ON LOWER(cc.creator_address) = LOWER(ch.coin_creator)
       WHERE LOWER(ch.holder) = $1 AND ch.amount > 0
       ORDER BY (ch.amount::numeric * COALESCE(cc.price_usd::numeric, 0)) DESC`, [address],
    );
    res.json({ holdings: rows });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/holdings/:holderAddress/coin/:creatorAddress ─────────────── */
router.get("/social/holdings/:holderAddress/coin/:creatorAddress", async (req, res) => {
  try {
    const holderAddress = (req.params.holderAddress ?? "").toLowerCase();
    const creatorAddress = (req.params.creatorAddress ?? "").toLowerCase();
    const { rows } = await pool.query(
      "SELECT amount FROM coin_holdings WHERE LOWER(holder) = $1 AND LOWER(coin_creator) = $2",
      [holderAddress, creatorAddress],
    );
    res.json({ amount: parseFloat(rows[0]?.amount ?? "0") });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/search ───────────────────────────────────────────────────── */
router.get("/social/search", async (req, res) => {

  try {
    const { q = "" } = req.query as Record<string, string>;
    const term = `%${q}%`;
    const [{ rows: creators }, { rows: posts }] = await Promise.all([
      pool.query(
        `SELECT cp.address, cp.username, cp.avatar_url, cp.is_verified, cp.follower_count,
                cc.symbol, cc.price_usd, cc.market_cap_usd
         FROM creator_profiles cp LEFT JOIN creator_coins cc ON cp.address = cc.creator_address
         WHERE cp.username ILIKE $1 OR cp.bio ILIKE $1 LIMIT 10`, [term],
      ),
      pool.query(
        `SELECT id, title, image_url, mint_price, mint_currency, creator_name, is_verified, mint_count
         FROM social_posts WHERE COALESCE(status,'active') <> 'deleted'
           AND (title ILIKE $1 OR description ILIKE $1 OR creator_name ILIKE $1)
         ORDER BY mint_count DESC LIMIT 10`, [term],
      ),
    ]);
    res.json({ creators, posts });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /social/trending-coins ──────────────────────────────────────────── */
router.get("/social/trending-coins", async (req, res) => {

  try {
    const { rows } = await pool.query(
      `SELECT cp.address, cp.username, cp.avatar_url, cp.is_verified,
              cc.symbol, cc.price_usd, cc.market_cap_usd, cc.volume_24h_usd, cc.holder_count, cc.trade_count
       FROM creator_profiles cp JOIN creator_coins cc ON cp.address = cc.creator_address
       ORDER BY cc.volume_24h_usd DESC LIMIT 20`,
    );
    res.json({ coins: rows });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── DELETE /social/creators/:address ────────────────────────────────────── */
// NFT07: soft-delete only. Anonymize the profile and mark posts deleted;
// never hard-delete rows other people rely on — post_mints (third-party
// mint records), coin_holdings (third-party holdings), creator_coins,
// comments/likes by others all survive. The creator's own active
// listings/bids are cancelled so nothing remains purchasable.
router.delete("/social/creators/:address", async (req, res) => {
  // Hard stop for the wallet-to-wallet spot-only pilot; no environment override.
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "This financial product is disabled during spot-only rollout." }); return; }
  let client: SqlClient | null = null;
  try {
    const address = (req.params.address ?? "").toLowerCase();
    const { confirm } = req.body as Record<string, string>;
    // Reject non-EVM/unsigned creators before acquiring a DB client.
    if (!requireCreatorProfileAuth(
      req, res, req.params.address ?? "", "delete", creatorProfileDeleteContext(confirm),
    )) return;
    if (confirm !== "DELETE") {
      res.status(400).json({ error: "Confirmation required — send { confirm: 'DELETE' }" });
      return;
    }
    client = await pool.connect() as SqlClient;
    await client.query("BEGIN");
    await client.query(
      `UPDATE creator_profiles
          SET username = NULL, bio = NULL, avatar_url = NULL, cover_url = NULL,
              website = NULL, twitter = NULL, instagram = NULL,
              is_verified = FALSE, updated_at = NOW()
        WHERE LOWER(address) = $1`,
      [address],
    );
    const postOwnerColumn = await resolveColumn(client, "social_posts", ["creator", "author"]);
    if (postOwnerColumn) {
      await client.query(
        `UPDATE social_posts SET status = 'deleted', updated_at = NOW()
          WHERE LOWER(${postOwnerColumn}) = $1`,
        [address],
      );
    }
    // NFT07 rollback: cancellation failures must abort the whole
    // soft-delete (outer catch ROLLBACKs) — never commit a deleted
    // profile while its listings/bids remain purchasable.
    await client.query(
      "UPDATE nft_listings SET status = 'cancelled' WHERE LOWER(seller) = $1 AND status = 'active'",
      [address],
    );
    await client.query(
      "UPDATE nft_bids SET status = 'cancelled' WHERE LOWER(bidder) = $1 AND status = 'active'",
      [address],
    );
    await client.query("COMMIT");
    res.json({ ok: true, softDeleted: true });
  } catch (err: any) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    logger.error({ err }, "delete creator profile failed");
    res.status(500).json({ error: "Internal server error" });
  } finally {
    client?.release();
  }
});

export default router;
