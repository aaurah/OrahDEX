import { Router, type Request, type Response } from "express";
import { pool } from "@workspace/db";
import { getUncachableStripeClient, getStripePublishableKey } from "../stripeClient.js";
import { logger } from "../lib/logger.js";
import { requireAdminToken } from "../middleware/adminAuth.js";
import { leRequest, AFFILIATE_ID } from "../lib/lePriceCache.js";
import { quoteFromSS, getSsRange, isSimpleSwapConfigured, SS_COIN_TICKER } from "../lib/simpleswap.js";
import { getLeCoinNetwork } from "../lib/leCoinNetwork.js";
import { FALLBACK_PRICES } from "../lib/priceUpdater.js";
import { ensureStripeOrdersSchema } from "../lib/stripeOrdersSchema.js";
import { executionSurfaceUnavailable, isExecutionSurfaceAvailable } from "../lib/executionSurfacePolicy.mjs";
import { verifyWalletRequestProof } from "../lib/walletRequestAuth.js";
import { verifyWalletReadProof, type WalletReadScope } from "../lib/walletReadAccess.js";
import {
  stripeOrderBelongsToWallet,
  stripeOrderCancellationBlocker,
  stripeOrderStatusView,
} from "../lib/stripeOrderAccess.mjs";

/* Small-order threshold: orders with net USDT under this amount route to
   SimpleSwap (≈$10 min). At/above, they route to LetsExchange ($120 min after fee). */
const LE_THRESHOLD_USD = 122;
const SS_FLOOR_USD     = 10;
void ensureStripeOrdersSchema().catch((error) =>
  logger.warn({ err: error?.message }, "crypto_orders schema setup failed"),
);

function requireStripeWalletRead(
  req: Request,
  res: Response,
  scope: WalletReadScope,
): string | null {
  const walletAddress = typeof req.query?.walletAddress === "string"
    ? req.query.walletAddress.trim()
    : "";
  if (!walletAddress || walletAddress.includes(",") || walletAddress.length > 128) {
    res.status(400).json({ error: "A single walletAddress is required." });
    return null;
  }
  try {
    const nonce = typeof req.query.nonce === "string" ? req.query.nonce : "";
    const signature = typeof req.query.sig === "string" ? req.query.sig : "";
    const expiresAt = typeof req.query.expiresAt === "string" ? Number(req.query.expiresAt) : NaN;
    verifyWalletReadProof({
      walletAddress,
      scope,
      nonce,
      expiresAt,
      signature,
    });
    return walletAddress;
  } catch {
    res.status(401).json({ error: "A current wallet signature is required for this account read." });
    return null;
  }
}

async function requireStripeWalletDeleteProof(
  req: Request,
  res: Response,
  resourceId: string,
): Promise<string | null> {
  const walletAddress = typeof req.query?.walletAddress === "string"
    ? req.query.walletAddress.trim()
    : "";
  if (!walletAddress || walletAddress.includes(",") || walletAddress.length > 128) {
    res.status(400).json({ error: "A single walletAddress is required." });
    return null;
  }
  try {
    await verifyWalletRequestProof({
      walletAddress,
      resource: "stripe-order-delete",
      method: "DELETE",
      resourceId,
      challengeId: req.get("X-Wallet-Auth-Challenge"),
      signature: req.get("X-Wallet-Auth-Signature"),
    });
    return walletAddress;
  } catch {
    res.status(401).json({ error: "A matching, unused wallet signature is required." });
    return null;
  }
}

function stripeWalletSql(walletAddress: string, userParam: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(walletAddress)
    ? `(LOWER(user_wallet) = LOWER(${userParam}) OR LOWER(wallet_address) = LOWER(${userParam}))`
    : `(user_wallet = ${userParam} OR wallet_address = ${userParam})`;
}

/* Ask LE: "for `netUsdt` USDT (ERC-20), how much TARGET coin do we get?"
   Returns { coinAmount, ratePerCoin } where ratePerCoin = USD price the
   customer effectively pays per unit (so the UI's "rate" matches reality). */
async function quoteFromLE(coinSymbol: string, netUsdt: number): Promise<{ coinAmount: number; ratePerCoin: number } | null> {
  let meta: ReturnType<typeof getLeCoinNetwork>;
  try {
    meta = getLeCoinNetwork(coinSymbol);
  } catch (err: any) {
    logger.warn({ coinSymbol, err: err?.message }, "LE price quote skipped for unsupported coin");
    return null;
  }
  try {
    const body = {
      from:         "USDT",
      to:           meta.coin,
      network_from: "ERC20",
      network_to:   meta.network,
      amount:       parseFloat(netUsdt.toFixed(4)),
      affiliate_id: AFFILIATE_ID,
    };
    const res = await leRequest("/v1/info", "POST", body);
    if (!res.ok || !res.data) return null;
    const d = res.data as Record<string, unknown>;
    // LE returns either `amount` (coin out) or `rate` (coin per 1 USDT)
    const coinAmount = parseFloat(String(d.amount ?? "")) || 0;
    const rate       = parseFloat(String(d.rate   ?? "")) || 0;
    if (coinAmount > 0) {
      return { coinAmount, ratePerCoin: netUsdt / coinAmount };
    }
    if (rate > 0) {
      return { coinAmount: netUsdt * rate, ratePerCoin: 1 / rate };
    }
    return null;
  } catch (e: any) {
    logger.warn({ err: e?.message, coinSymbol }, "LE price quote failed");
    return null;
  }
}

async function getFallbackUsdPrice(coinSymbol: string): Promise<{
  price: number;
  source: "markets" | "fallback_prices";
}> {
  try {
    const priceRes = await pool.query(
      `SELECT last_price FROM markets WHERE symbol = $1 LIMIT 1`,
      [`${coinSymbol}/USDT`]
    );
    if (priceRes.rows.length > 0) {
      const price = parseFloat(priceRes.rows[0].last_price ?? "0");
      if (price > 0) {
        return { price, source: "markets" };
      }
    }
  } catch (err: any) {
    logger.warn({ coinSymbol, err: err?.message }, "Stripe checkout market fallback lookup failed");
  }

  return {
    price: FALLBACK_PRICES[coinSymbol.toUpperCase()] ?? 0,
    source: "fallback_prices",
  };
}

const router = Router();

/* ── GET /api/stripe/config — return publishable key (safe to expose) ────── */
router.get("/stripe/config", async (_req, res) => {
  try {
    const publishableKey = await getStripePublishableKey();
    const buy = executionSurfaceUnavailable("stripePaymentIntents");
    const fulfillment = executionSurfaceUnavailable("stripeProviderFulfillment");
    res.json({
      publishableKey,
      availability: {
        buy: { allowed: false, code: buy.code, error: buy.error },
        sell: { allowed: false, code: buy.code, error: buy.error },
        fulfillment: { allowed: false, code: fulfillment.code, error: fulfillment.error },
      },
    });
  } catch (err: any) {
    logger.warn({ err: err?.message }, "Stripe config unavailable");
    res.status(503).json({ error: "Stripe not connected", publishableKey: null, availability: { buy: { allowed: false }, sell: { allowed: false }, fulfillment: { allowed: false } } });
  }
});

/* ── POST /api/stripe/create-payment-intent ─────────────────────────────── */
router.post("/stripe/create-payment-intent", async (req, res) => {
  if (!isExecutionSurfaceAvailable("stripePaymentIntents")) {
    const decision = executionSurfaceUnavailable("stripePaymentIntents");
    res.status(503).json({ code: decision.code, error: decision.error, orderCreated: false });
    return;
  }
  try {
    const { coinSymbol, fiatAmountUsd, walletAddress, userWallet } = req.body as {
      coinSymbol?: string;
      fiatAmountUsd?: number;
      walletAddress?: string;
      userWallet?: string;
    };

    if (!coinSymbol || typeof coinSymbol !== "string") {
      res.status(400).json({ error: "coinSymbol is required" });
      return;
    }
    /* Two-tier fulfillment:
         - Orders ≥ $122 USD route to LetsExchange (its $120 USDT deposit min).
         - Orders $10–$121 route to SimpleSwap (≈$10 USDT min, varies per coin).
       Effective floor depends on whether SimpleSwap is configured. */
    const ssAvailable = isSimpleSwapConfigured() && !!SS_COIN_TICKER[(coinSymbol ?? "").toUpperCase()];
    const minAllowed = ssAvailable ? SS_FLOOR_USD : LE_THRESHOLD_USD;
    if (!fiatAmountUsd || fiatAmountUsd < minAllowed) {
      res.status(400).json({
        error: `Minimum purchase amount is $${minAllowed} USD.`,
        minUsd: minAllowed,
      });
      return;
    }
    if (!walletAddress || walletAddress.trim().length < 15) {
      res.status(400).json({ error: "A valid wallet address is required to receive crypto" });
      return;
    }

    const FEE_RATE = 0.015; // 1.5% OrahDEX fee
    const fee = fiatAmountUsd * FEE_RATE;
    const netUsd = fiatAmountUsd - fee;
    const fiatAmountCents = Math.round(fiatAmountUsd * 100);

    /* Pick fulfillment provider by order size, then quote from that provider so
       the customer is shown the exact amount they'll actually receive. */
    let provider: "letsexchange" | "simpleswap" =
      ssAvailable && fiatAmountUsd < LE_THRESHOLD_USD ? "simpleswap" : "letsexchange";

    /* Enforce SimpleSwap's per-coin range BEFORE creating a Stripe PI.
       SS min varies by coin and can exceed our $10 floor. If the order is too
       small for SS but big enough for LE, fall through to LE; otherwise reject
       so the customer is never charged for an unfillable swap. */
    if (provider === "simpleswap") {
      const range = await getSsRange(coinSymbol);
      if (range && range.min > 0 && netUsd < range.min) {
        const grossNeeded = Math.ceil(range.min / (1 - FEE_RATE));
        if (grossNeeded < LE_THRESHOLD_USD) {
          res.status(400).json({
            error: `Minimum for ${coinSymbol} is $${grossNeeded} USD.`,
            minUsd: grossNeeded,
          });
          return;
        }
        // SS min is high enough that LE is the only viable backend.
        provider = "letsexchange";
        if (fiatAmountUsd < LE_THRESHOLD_USD) {
          res.status(400).json({
            error: `Minimum for ${coinSymbol} is $${LE_THRESHOLD_USD} USD.`,
            minUsd: LE_THRESHOLD_USD,
          });
          return;
        }
      }
      if (range?.max && netUsd > range.max) {
        // Order exceeds SS max — promote to LE if it fits the LE floor.
        if (fiatAmountUsd >= LE_THRESHOLD_USD) provider = "letsexchange";
      }
    }

    let price = 0;
    let cryptoAmount = 0;
    let priceSource: "letsexchange" | "simpleswap" | "markets" | "fallback_prices" = provider as "letsexchange" | "simpleswap";

    const primaryQuote = provider === "simpleswap"
      ? await quoteFromSS(coinSymbol, netUsd)
      : await quoteFromLE(coinSymbol, netUsd);

    if (primaryQuote && primaryQuote.coinAmount > 0 && primaryQuote.ratePerCoin > 0) {
      price = primaryQuote.ratePerCoin;
      cryptoAmount = primaryQuote.coinAmount;
    } else {
      const fallback = await getFallbackUsdPrice(coinSymbol);
      price = fallback.price;
      if (price > 0) priceSource = fallback.source;

      if (!price || price <= 0) {
        res.status(422).json({ error: `Price unavailable for ${coinSymbol} — try again shortly` });
        return;
      }
      cryptoAmount = netUsd / price;
    }
    logger.info({ coinSymbol, fiatAmountUsd, netUsd, price, cryptoAmount, priceSource }, "Stripe checkout price quote");

    await ensureStripeOrdersSchema();
    const stripe = await getUncachableStripeClient();

    /* Create Stripe Payment Intent */
    const orderId = crypto.randomUUID();
    const paymentIntent = await stripe.paymentIntents.create({
      amount: fiatAmountCents,
      currency: "usd",
      payment_method_types: ["card"],
      description: `OrahDEX: Buy ${cryptoAmount.toFixed(6)} ${coinSymbol}`,
      metadata: {
        orderId,
        coinSymbol,
        walletAddress: walletAddress.trim(),
        cryptoAmount: cryptoAmount.toFixed(8),
        exchangeRate: price.toString(),
        feeUsd: fee.toFixed(2),
      },
    });

    /* Persist order record (with provider so the webhook routes correctly) */
    const effectiveUserWallet = userWallet?.trim() || walletAddress.trim();
    await pool.query(
      `INSERT INTO crypto_orders
         (id, stripe_payment_intent_id, wallet_address, user_wallet, coin_symbol,
          fiat_amount_cents, fiat_currency, crypto_amount, exchange_rate, fee_usd, status, provider)
       VALUES ($1, $2, $3, $4, $5, $6, 'usd', $7, $8, $9, 'pending', $10)`,
      [
        orderId,
        paymentIntent.id,
        walletAddress.trim(),
        effectiveUserWallet,
        coinSymbol,
        fiatAmountCents,
        cryptoAmount.toFixed(8),
        price.toString(),
        fee.toFixed(2),
        provider,
      ]
    );

    logger.info({ orderId, coinSymbol, fiatAmountUsd, walletAddress: walletAddress.slice(0, 8) }, "Crypto order created");

    res.json({
      clientSecret: paymentIntent.client_secret,
      orderId,
      cryptoAmount: cryptoAmount.toFixed(8),
      exchangeRate: price.toString(),
      feeUsd: fee.toFixed(2),
      netUsd: netUsd.toFixed(2),
      priceSource,
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "Failed to create payment intent");
    res.status(500).json({ error: err?.message || "Failed to create order — please try again." });
  }
});

/* ── GET /api/stripe/le-quote — live LE rate for a coin+fiat amount ────────
   Query params: coin (e.g. ETH), fiatUsd (e.g. 50)
   Returns: { coinAmount, ratePerCoin, source }
   Max wait: 6 s — falls through to DB/fallback prices on timeout ──────────── */
router.get("/stripe/le-quote", async (req, res) => {
  try {
    const coin    = (req.query.coin    as string ?? "").toUpperCase();
    const fiatUsd = parseFloat(req.query.fiatUsd as string ?? "0");
    if (!coin || !(fiatUsd > 0)) {
      res.status(400).json({ error: "coin and fiatUsd required" });
      return;
    }
    const FEE_RATE = 0.015;
    const netUsd   = fiatUsd * (1 - FEE_RATE);

    // Race LE quote against a 6-second fallback so the modal never waits too long
    const quote = await Promise.race([
      quoteFromLE(coin, netUsd),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 6000)),
    ]);

    if (quote && quote.coinAmount > 0) {
      res.json({ coinAmount: quote.coinAmount.toFixed(8), ratePerCoin: quote.ratePerCoin, source: "letsexchange" });
      return;
    }
    const fallback = await getFallbackUsdPrice(coin);
    if (fallback.price > 0) {
      res.json({ coinAmount: (netUsd / fallback.price).toFixed(8), ratePerCoin: fallback.price, source: fallback.source });
      return;
    }
    res.status(422).json({ error: `Rate unavailable for ${coin}` });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "Quote failed" });
  }
});

/* ── GET /api/stripe/order/:id — signed, status-only account read ─────────── */
router.get("/stripe/order/:id", async (req, res) => {
  const walletAddress = requireStripeWalletRead(req, res, "stripe-order-status");
  if (!walletAddress) return;
  try {
    const result = await pool.query(
      `SELECT id, coin_symbol, fiat_amount_cents, fiat_currency,
              crypto_amount, exchange_rate, fee_usd, status, payment_method,
              error_message, provider, le_status, ss_status,
              le_transaction_id, le_deposit_address, le_deposit_extra_id,
              ss_transaction_id, ss_deposit_address, ss_deposit_extra_id,
              fulfilled_at, created_at, updated_at
       FROM crypto_orders
       WHERE id = $1 AND ${stripeWalletSql(walletAddress, "$2")}`,
      [req.params.id, walletAddress],
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Order not found" });
      return;
    }
    res.json(stripeOrderStatusView(result.rows[0]));
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch order" });
  }
});

/* ── GET /api/stripe/orders — signed, single-wallet purchase history ─────── */
router.get("/stripe/orders", async (req, res) => {
  const walletAddress = requireStripeWalletRead(req, res, "stripe-orders");
  if (!walletAddress) return;
  try {
    const result = await pool.query(
      `SELECT id, coin_symbol, fiat_amount_cents, crypto_amount, status, created_at
       FROM crypto_orders
       WHERE ${stripeWalletSql(walletAddress, "$1")}
       ORDER BY created_at DESC LIMIT 50`,
      [walletAddress]
    );
    return res.json(result.rows);
  } catch (err: any) {
    return res.status(500).json({ error: "Failed to fetch orders" });
  }
});

/* ── DELETE /api/stripe/orders/:id — signed cancellation; retain audit row ── */
router.delete("/stripe/orders/:id", async (req, res) => {
  const walletAddress = await requireStripeWalletDeleteProof(req, res, req.params.id);
  if (!walletAddress) return;

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;
    const { rows } = await client.query(
      `SELECT id, stripe_payment_intent_id, status, user_wallet, wallet_address,
              fulfillment_state, fulfillment_event_id, le_transaction_id,
              le_deposit_address, ss_transaction_id, ss_deposit_address
         FROM crypto_orders WHERE id = $1 FOR UPDATE`,
      [req.params.id],
    );
    const order = rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return res.status(404).json({ error: "Order not found" });
    }

    if (!stripeOrderBelongsToWallet(order, walletAddress)) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return res.status(404).json({ error: "Order not found" });
    }

    /* Only a never-fulfilled, unambiguous payment may be canceled. */
    const status = String(order.status ?? "").toLowerCase();
    const cancellationBlocker = stripeOrderCancellationBlocker(order);
    if (cancellationBlocker) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return res.status(409).json({ error: cancellationBlocker });
    }

    /* Confirm Stripe cancellation before recording it locally. */
    if (status === "pending" && order.stripe_payment_intent_id) {
      try {
        const stripe = await getUncachableStripeClient();
        await stripe.paymentIntents.cancel(order.stripe_payment_intent_id);
      } catch (e: any) {
        logger.warn({ err: e?.message, orderId: order.id }, "user delete: stripe cancel failed");
        await client.query("ROLLBACK");
        inTransaction = false;
        return res.status(409).json({
          error: "Stripe could not confirm cancellation. Keep the order record and reconcile its payment status.",
        });
      }
    }

    const canceled = await client.query(
      `UPDATE crypto_orders
          SET status = 'cancelled', updated_at = NOW()
        WHERE id = $1
          AND LOWER(status) = $2
          AND COALESCE(fulfillment_state, 'idle') IN ('idle', 'rejected')
          AND le_transaction_id IS NULL
          AND le_deposit_address IS NULL
          AND ss_transaction_id IS NULL
          AND ss_deposit_address IS NULL
          AND (COALESCE(fulfillment_state, 'idle') <> 'idle' OR fulfillment_event_id IS NULL)
        RETURNING id, status`,
      [order.id, status],
    );
    if (!canceled.rowCount) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return res.status(409).json({
        error: "Order state changed while canceling. Refresh and reconcile the order before trying again.",
      });
    }
    await client.query("COMMIT");
    inTransaction = false;
    return res.json({ ok: true, order: canceled.rows[0] });
  } catch (err: any) {
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
    logger.error({ err: err?.message }, "user delete stripe order failed");
    return res.status(500).json({ error: "Cancel failed" });
  } finally {
    client.release();
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
   ADMIN endpoints (require admin token)
   List, refund, cancel and delete Stripe crypto orders.
   ────────────────────────────────────────────────────────────────────────── */

/* GET /api/admin/stripe-orders?status=&q=&limit= */
router.get("/admin/stripe-orders", requireAdminToken, async (req, res) => {
  try {
    await ensureStripeOrdersSchema();
    const status = String(req.query.status ?? "").trim().toLowerCase();
    const q = String(req.query.q ?? "").trim().toLowerCase();
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit ?? "100"), 10) || 100));

    const where: string[] = [];
    const params: any[] = [];
    if (status && status !== "all") { params.push(status); where.push(`LOWER(co.status) = $${params.length}`); }
    if (q) {
      params.push(`%${q}%`);
      const i = params.length;
      where.push(`(LOWER(co.id) LIKE $${i} OR LOWER(co.stripe_payment_intent_id) LIKE $${i} OR LOWER(co.wallet_address) LIKE $${i} OR LOWER(co.user_wallet) LIKE $${i} OR LOWER(co.coin_symbol) LIKE $${i})`);
    }
    params.push(limit);
    const sql = `
      SELECT co.id, co.stripe_payment_intent_id, co.wallet_address, co.user_wallet,
             co.coin_symbol, co.fiat_amount_cents, co.fiat_currency, co.crypto_amount,
             co.exchange_rate, co.fee_usd, co.status, co.payment_method, co.provider,
             co.fulfillment_state, co.fulfillment_event_id, co.fulfillment_attempt_id,
             co.fulfillment_started_at, co.le_transaction_id, co.le_deposit_address,
             co.le_deposit_extra_id, co.ss_transaction_id, co.ss_deposit_address,
             co.ss_deposit_extra_id, co.error_message, co.created_at, co.updated_at
        FROM crypto_orders co
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY co.created_at DESC
        LIMIT $${params.length}
    `;
    const result = await pool.query(sql, params);

    const stats = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending')   AS pending,
        COUNT(*) FILTER (WHERE status = 'paid')      AS paid,
        COUNT(*) FILTER (WHERE status = 'failed')    AS failed,
        COUNT(*) FILTER (WHERE status = 'refunded')  AS refunded,
        COUNT(*) FILTER (WHERE status = 'canceled')  AS canceled,
        COUNT(*) AS total,
        COALESCE(SUM(fiat_amount_cents) FILTER (WHERE status = 'paid'), 0) AS paid_cents
      FROM crypto_orders
    `);

    res.json({ orders: result.rows, stats: stats.rows[0] ?? {} });
  } catch (err: any) {
    logger.error({ err: err?.message }, "admin: list stripe orders failed");
    res.status(500).json({ error: "Failed to list orders" });
  }
});

/* POST /api/admin/stripe-orders/:id/refund — refund the underlying PaymentIntent */
router.post("/admin/stripe-orders/:id/refund", requireAdminToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id, stripe_payment_intent_id, status, fulfillment_state,
              le_transaction_id, le_deposit_address, ss_transaction_id, ss_deposit_address
         FROM crypto_orders WHERE id = $1 FOR UPDATE`,
      [req.params.id]
    );
    const order = rows[0];
    if (!order) {
      await client.query("COMMIT");
      res.status(404).json({ error: "Order not found" });
      return;
    }
    if (!order.stripe_payment_intent_id) {
      await client.query("COMMIT");
      res.status(400).json({ error: "Order has no Stripe payment intent" });
      return;
    }
    const hasProviderTransaction = Boolean(
      order.le_transaction_id || order.le_deposit_address ||
      order.ss_transaction_id || order.ss_deposit_address
    );
    if (
      hasProviderTransaction ||
      !["pending", "paid_review"].includes(String(order.status)) ||
      !["idle", "review"].includes(String(order.fulfillment_state ?? "idle"))
    ) {
      await client.query("COMMIT");
      res.status(409).json({
        code: "STRIPE_REFUND_REQUIRES_RECONCILIATION",
        error: "This order may already have provider activity or a competing payment transition. Reconcile it before refunding.",
      });
      return;
    }
    const reserved = await client.query(
      `UPDATE crypto_orders
          SET status = 'refund_pending', fulfillment_state = 'review', updated_at = NOW()
        WHERE id = $1 AND status = $2 AND COALESCE(fulfillment_state, 'idle') = $3
        RETURNING id`,
      [order.id, order.status, order.fulfillment_state ?? "idle"],
    );
    if (!reserved.rows.length) {
      await client.query("ROLLBACK");
      res.status(409).json({ code: "STRIPE_REFUND_RACE", error: "Order state changed. Refresh and reconcile before retrying." });
      return;
    }
    await client.query("COMMIT");

    const stripe = await getUncachableStripeClient();
    const refund = await stripe.refunds.create(
      { payment_intent: order.stripe_payment_intent_id },
      { idempotencyKey: `orahdex-refund-${order.id}` },
    );
    await pool.query(
      `UPDATE crypto_orders
          SET status = 'refunded', fulfillment_state = 'review', updated_at = NOW()
        WHERE id = $1 AND status IN ('refund_pending', 'refunded')`,
      [order.id]
    );
    logger.info({ orderId: order.id, refundId: refund.id }, "admin: stripe order refunded");
    res.json({ ok: true, refundId: refund.id });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    logger.error({ err: err?.message }, "admin: refund stripe order failed");
    res.status(500).json({ error: "Refund failed" });
  } finally {
    client.release();
  }
});

/* POST /api/admin/stripe-orders/:id/cancel — cancel a pending PaymentIntent */
router.post("/admin/stripe-orders/:id/cancel", requireAdminToken, async (req, res) => {
  try {
    await ensureStripeOrdersSchema();
    const { rows } = await pool.query(
      `SELECT id, stripe_payment_intent_id, status, fulfillment_state,
              fulfillment_event_id, le_transaction_id, le_deposit_address,
              ss_transaction_id, ss_deposit_address
         FROM crypto_orders WHERE id = $1`,
      [req.params.id]
    );
    const order = rows[0];
    if (!order) { res.status(404).json({ error: "Order not found" }); return; }
    if (
      order.status !== "pending" ||
      (order.fulfillment_state ?? "idle") !== "idle" ||
      order.fulfillment_event_id ||
      order.le_transaction_id ||
      order.le_deposit_address ||
      order.ss_transaction_id ||
      order.ss_deposit_address
    ) {
      return res.status(409).json({ error: "Only untouched pending orders can be canceled." });
    }

    if (order.stripe_payment_intent_id) {
      try {
        const stripe = await getUncachableStripeClient();
        await stripe.paymentIntents.cancel(order.stripe_payment_intent_id);
      } catch (e: any) {
        logger.warn({ err: e?.message, orderId: order.id }, "stripe cancel returned error");
        return res.status(409).json({
          error: "Stripe could not confirm cancellation. Keep the order record and reconcile its payment status.",
        });
      }
    }
    const update = await pool.query(
      `UPDATE crypto_orders
          SET status = 'canceled', updated_at = NOW()
        WHERE id = $1
          AND status = 'pending'
          AND COALESCE(fulfillment_state, 'idle') = 'idle'
          AND fulfillment_event_id IS NULL
          AND le_transaction_id IS NULL
          AND le_deposit_address IS NULL
          AND ss_transaction_id IS NULL
          AND ss_deposit_address IS NULL
        RETURNING id`,
      [order.id]
    );
    if (!update.rowCount) {
      return res.status(409).json({ error: "Order state changed while cancellation was in progress." });
    }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: "Cancel failed" });
  }
});

/* DELETE /api/admin/stripe-orders/:id — delete the local DB row (does NOT touch Stripe) */
router.delete("/admin/stripe-orders/:id", requireAdminToken, async (req, res) => {
  try {
    await ensureStripeOrdersSchema();
    const r = await pool.query(
      `DELETE FROM crypto_orders
        WHERE id = $1
          AND LOWER(status) IN ('pending', 'failed', 'canceled', 'cancelled')
          AND COALESCE(fulfillment_state, 'idle') IN ('idle', 'rejected')
          AND (COALESCE(fulfillment_state, 'idle') <> 'idle' OR fulfillment_event_id IS NULL)
          AND le_transaction_id IS NULL
          AND le_deposit_address IS NULL
          AND ss_transaction_id IS NULL
          AND ss_deposit_address IS NULL
        RETURNING id`,
      [req.params.id],
    );
    if (r.rowCount) return res.json({ ok: true, deleted: r.rowCount });
    const { rows } = await pool.query(`SELECT id FROM crypto_orders WHERE id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Order not found" });
    return res.status(409).json({ error: "Only unfulfilled orders without unresolved provider attempts can be deleted." });
  } catch (err: any) {
    res.status(500).json({ error: "Delete failed" });
  }
});

/* POST /api/admin/stripe-orders/:id/fulfill — verify payment and claim an
   untouched order or a provider rejection explicitly eligible for retry. */
router.post("/admin/stripe-orders/:id/fulfill", requireAdminToken, async (req, res) => {
  if (!isExecutionSurfaceAvailable("stripeProviderFulfillment")) {
    const decision = executionSurfaceUnavailable("stripeProviderFulfillment");
    return res.status(503).json({ code: decision.code, error: decision.error, orderCreated: false });
  }
  try {
    await ensureStripeOrdersSchema();
    const { rows } = await pool.query(
      `SELECT id, stripe_payment_intent_id, wallet_address, coin_symbol, status,
              le_transaction_id, le_deposit_address, ss_transaction_id,
              ss_deposit_address, fulfillment_state,
              fulfillment_event_id, fiat_amount_cents
         FROM crypto_orders WHERE id = $1`,
      [req.params.id]
    );
    const order = rows[0];
    if (!order) { res.status(404).json({ error: "Order not found" }); return; }
    if (!order.stripe_payment_intent_id) {
      return res.status(400).json({ error: "Order has no Stripe payment intent" });
    }
    const paidAmountCents = Number(order.fiat_amount_cents);
    if (!Number.isSafeInteger(paidAmountCents) || paidAmountCents <= 0) {
      return res.status(400).json({ error: "Order fiat amount is missing or invalid" });
    }
    const hasProviderTransaction = Boolean(
      order.le_transaction_id ||
      order.le_deposit_address ||
      order.ss_transaction_id ||
      order.ss_deposit_address
    );
    const isInitialAttempt =
      order.status === "pending" &&
      (order.fulfillment_state ?? "idle") === "idle" &&
      !order.fulfillment_event_id &&
      !hasProviderTransaction;
    const isSafeRetry =
      order.status === "failed" &&
      order.fulfillment_state === "rejected" &&
      !hasProviderTransaction;
    if (!isInitialAttempt && !isSafeRetry) {
      return res.status(409).json({
        error: "This order is not eligible for fulfillment retry. Review its existing provider outcome first.",
        fulfillmentState: order.fulfillment_state ?? "idle",
      });
    }

    const stripe = await getUncachableStripeClient();
    const paymentIntent = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
    if (paymentIntent.status !== "succeeded" || paymentIntent.amount !== paidAmountCents) {
      return res.status(409).json({
        error: "Stripe does not confirm a successful payment for this order and amount.",
      });
    }

    const { fulfillOrder } = await import("../webhookHandlers.js");
    const outcome = await fulfillOrder(paymentIntent.id, order.id, paymentIntent.amount, {
      source: "admin",
      retryRejected: isSafeRetry,
    });
    if (["ineligible", "not_found", "amount_mismatch", "duplicate_event"].includes(outcome.action)) {
      return res.status(409).json({
        error: "Another fulfillment attempt owns this order or its state changed.",
        outcome,
      });
    }

    const { rows: updated } = await pool.query(
      `SELECT id, status, provider, fulfillment_state, fulfillment_event_id, fulfillment_attempt_id,
              fulfillment_started_at, le_transaction_id, le_deposit_address,
              le_deposit_extra_id, le_status, ss_transaction_id, ss_deposit_address,
              ss_deposit_extra_id, ss_status, error_message, crypto_amount
         FROM crypto_orders WHERE id = $1`,
      [order.id]
    );
    logger.info({ orderId: order.id, action: outcome.action }, "admin: manual fulfillment processed");
    return res.json({ ok: true, outcome, order: updated[0] });
  } catch (err: any) {
    logger.error({ err: err?.message }, "admin: manual fulfillment review failed");
    return res.status(500).json({ error: "Could not verify and claim fulfillment" });
  }
});

/* POST /api/admin/stripe-orders/:id/mark-paid — force-set status (e.g. for manual reconciliation) */
router.post("/admin/stripe-orders/:id/mark", requireAdminToken, async (req, res) => {
  try {
    await ensureStripeOrdersSchema();
    const newStatus = String(req.body?.status ?? "").trim().toLowerCase();
    const allowed = ["paid", "failed", "refunded", "canceled", "completed"];
    if (!allowed.includes(newStatus)) { res.status(400).json({ error: `status must be one of ${allowed.join(", ")}` }); return; }
    const r = await pool.query(
      `UPDATE crypto_orders
          SET status = $1, updated_at = NOW()
        WHERE id = $2
          AND COALESCE(fulfillment_state, 'idle') = 'idle'
          AND fulfillment_event_id IS NULL
          AND le_transaction_id IS NULL
          AND le_deposit_address IS NULL
          AND ss_transaction_id IS NULL
          AND ss_deposit_address IS NULL
        RETURNING id, status`,
      [newStatus, req.params.id]
    );
    if (!r.rowCount) {
      const { rows } = await pool.query(
        `SELECT id FROM crypto_orders WHERE id = $1`,
        [req.params.id],
      );
      if (!rows.length) { res.status(404).json({ error: "Order not found" }); return; }
      return res.status(409).json({ error: "Orders with an active, completed, or provider-backed fulfillment cannot be manually reset." });
    }
    res.json({ ok: true, order: r.rows[0] });
  } catch (err: any) {
    res.status(500).json({ error: "Update failed" });
  }
});

/* POST /api/admin/stripe-orders/bulk-delete — body: { status?: string, olderThanDays?: number } */
router.post("/admin/stripe-orders/bulk-delete", requireAdminToken, async (req, res) => {
  try {
    await ensureStripeOrdersSchema();
    const { status, olderThanDays } = req.body ?? {};
    const where: string[] = [];
    const params: any[] = [];
    if (typeof status === "string" && status.trim() && status !== "all") {
      params.push(status.trim().toLowerCase());
      where.push(`LOWER(status) = $${params.length}`);
    }
    if (typeof olderThanDays === "number" && olderThanDays > 0) {
      params.push(olderThanDays);
      where.push(`created_at < NOW() - ($${params.length} || ' days')::interval`);
    }
    if (!where.length) { res.status(400).json({ error: "Refusing to wipe all orders without a filter (status or olderThanDays required)" }); return; }
    const r = await pool.query(
      `DELETE FROM crypto_orders
        WHERE ${where.join(" AND ")}
          AND LOWER(status) IN ('pending', 'failed', 'canceled', 'cancelled')
          AND COALESCE(fulfillment_state, 'idle') IN ('idle', 'rejected')
          AND (COALESCE(fulfillment_state, 'idle') <> 'idle' OR fulfillment_event_id IS NULL)
          AND le_transaction_id IS NULL
          AND le_deposit_address IS NULL
          AND ss_transaction_id IS NULL
          AND ss_deposit_address IS NULL`,
      params,
    );
    res.json({ ok: true, deleted: r.rowCount ?? 0 });
  } catch (err: any) {
    res.status(500).json({ error: "Bulk delete failed" });
  }
});

export default router;
