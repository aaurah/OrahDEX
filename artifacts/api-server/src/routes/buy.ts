/**
 * buy.ts — Provider-backed BUY routing
 *
 * Routing decision:
 *  1. A market reference price alone is not executable liquidity; the legacy
 *     internal-ledger route now returns 503.
 *  2. Provider execution is available only through its own live quote flow.
 *
 * Endpoints:
 *   POST /api/buy/quote   — provider quote when the provider route applies
 *   POST /api/buy/execute — creates a provider transaction when supported
 *
 * Body fields (both endpoints):
 *   coinToSpend   {string}  Asset the user pays with        (e.g. "BSV")
 *   coinToBuy     {string}  Asset the user wants to receive (e.g. "ETH")
 *   amountToSpend {number}  How much of coinToSpend to send
 *
 * Additional fields for /execute:
 *   withdrawal           {string}  Required for LE route (destination address)
 *   networkFrom          {string}  Required for LE route
 *   networkTo            {string}  Required for LE route
 *   withdrawal_extra_id  {string?} LE optional (XRP tag, XMR payment ID, …)
 *   return               {string?} LE optional refund address
 *   rate_id              {string?} LE optional locked-rate ID from quote
 *   email                {string?} LE optional notification email
 *
 * Additional fields for /quote (provider path only):
 *   networkFrom  {string}  Required for the LetsExchange quote
 *   networkTo    {string}  Required when not native
 */

import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { marketsTable, leSwapsTable } from "@workspace/db/schema";
import { or, eq, and } from "drizzle-orm";
import { leRequest, AFFILIATE_ID, getCachedLEPrices } from "../lib/lePriceCache.js";
import { logger } from "../lib/logger.js";
import { providerSwapExecutionDecision } from "../lib/spotTradingFlags.mjs";

const router: IRouter = Router();

// ── Constants ──────────────────────────────────────────────────────────────────
const SYMBOL_RE      = /^[A-Z0-9][A-Z0-9._-]{0,23}$/;
const MAX_SPEND      = 1_000_000; // hard cap — prevents overflow attacks

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Look up the oracle price for spending `from` to receive `to`.
 * Returns the rate (1 `from` = N `to`) if the pair is natively listed,
 * or null if not found / price is unavailable.
 *
 * Checks direct pair (FROM/TO) and inverse (TO/FROM) in marketsTable.
 * Only considers rows with type = "spot" so LE-mirrored rows are excluded.
 */
async function resolveNativeRate(from: string, to: string): Promise<number | null> {
  const direct  = `${from}/${to}`;
  const inverse = `${to}/${from}`;

  try {
    const [mkt] = await db
      .select({ symbol: marketsTable.symbol, lastPrice: marketsTable.lastPrice })
      .from(marketsTable)
      .where(
        and(
          or(eq(marketsTable.symbol, direct), eq(marketsTable.symbol, inverse)),
          eq(marketsTable.type, "spot"),
        ),
      )
      .limit(1);

    if (!mkt) return null;

    const price = parseFloat(String(mkt.lastPrice));
    if (!price || !Number.isFinite(price) || price <= 0) return null;

    return mkt.symbol === inverse ? 1 / price : price;
  } catch {
    return null;
  }
}

/** Validate and upper-case coin symbol; returns null on invalid input. */
function cleanSymbol(raw: unknown): string | null {
  const s = String(raw ?? "").trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

// ── POST /api/buy/quote ────────────────────────────────────────────────────────
/**
 * Read-only price estimate.
 * Always safe to call repeatedly — no state is mutated.
 *
 * Response shape (native):
 *   { route:"native", coinToSpend, coinToBuy, amountToSpend,
 *     estimatedAmountOut, fee, feePct, rate }
 *
 * Response shape (letsexchange):
 *   { route:"letsexchange", coinToSpend, coinToBuy, amountToSpend,
 *     estimatedAmountOut, rate, minAmount, maxAmount, rate_id,
 *     networkFrom, networkTo }
 */
router.post("/buy/quote", async (req, res) => {
  const {
    coinToSpend, coinToBuy, amountToSpend,
    networkFrom, networkTo,
  } = req.body ?? {};

  // ── Input validation ───────────────────────────────────────────────────────
  const from = cleanSymbol(coinToSpend);
  const to   = cleanSymbol(coinToBuy);
  if (!from || !to) {
    res.status(400).json({ error: "coinToSpend and coinToBuy are required valid symbols" });
    return;
  }
  if (from === to) {
    res.status(400).json({ error: "coinToSpend and coinToBuy must be different assets" });
    return;
  }
  const amt = parseFloat(String(amountToSpend));
  if (!Number.isFinite(amt) || amt <= 0) {
    res.status(400).json({ error: "amountToSpend must be a positive number" });
    return;
  }
  if (amt > MAX_SPEND) {
    res.status(400).json({ error: "amountToSpend exceeds maximum allowed size" });
    return;
  }

  try {
    // ── Step 1: check native support ──────────────────────────────────────────
    const rate = await resolveNativeRate(from, to);

    if (rate !== null) {
      res.status(503).json({
        code: "UNVERIFIED_INTERNAL_LIQUIDITY",
        error: "Reference prices do not establish executable liquidity. Use the separate provider flow with a fresh live quote.",
      });
      return;
    }

    // ── Step 2: fall back to LetsExchange ────────────────────────────────────
    // networkFrom and networkTo are required to call /v1/info.
    if (!networkFrom || !networkTo) {
      res.status(422).json({
        error:   "Pair not natively supported — networkFrom and networkTo are required for a LetsExchange quote",
        route:   "letsexchange",
        coinToSpend: from,
        coinToBuy:   to,
      });
      return;
    }

    if (!process.env.LETSEXCHANGE_API_KEY) {
      res.status(503).json({
        error: "LetsExchange is not configured — an administrator must set the LETSEXCHANGE_API_KEY secret to enable cross-chain exchange.",
        code: "LE_KEY_NOT_CONFIGURED",
        route: "letsexchange",
      });
      return;
    }

    const leBody = {
      from:         from,
      to:           to,
      network_from: String(networkFrom),
      network_to:   String(networkTo),
      amount:       amt,
      affiliate_id: AFFILIATE_ID,
      float:        false,
    };

    const { ok, data, status } = await leRequest("/v1/info", "POST", leBody);

    if (status === 403) { res.status(403).json({ error: "LetsExchange API key invalid" }); return; }
    if (status === 404) {
      const msg = ((data as any)?.error as string) ?? "Pair not available on LetsExchange";
      res.status(404).json({ error: msg, route: "letsexchange", coinToSpend: from, coinToBuy: to });
      return;
    }
    if (status === 422) {
      logger.warn({ leData: data }, "buy/quote: LetsExchange 422 validation error");
      res.status(422).json({ error: "LetsExchange validation error" }); return;
    }
    if (!ok) {
      logger.warn({ leStatus: status, leData: data }, "buy/quote: LetsExchange error");
      res.status(status > 0 && status < 600 ? status : 502).json({ error: "Exchange provider error" }); return;
    }

    const d = data as Record<string, unknown>;

    res.json({
      route:              "letsexchange",
      coinToSpend:        from,
      coinToBuy:          to,
      amountToSpend:      amt.toFixed(8),
      estimatedAmountOut: d.amount  != null ? String(d.amount)  : null,
      rate:               d.rate    != null ? String(d.rate)    : null,
      minAmount:          d.min_amount != null ? String(d.min_amount) : null,
      maxAmount:          d.max_amount != null ? String(d.max_amount) : null,
      rate_id:            d.rate_id != null ? String(d.rate_id) : null,
      rateIdExpiresAt:    d.rate_id_expired_at ?? null,
      withdrawalFee:      d.withdrawal_fee ?? null,
      networkFrom:        String(networkFrom),
      networkTo:          String(networkTo),
    });
  } catch (err) {
    logger.error({ err }, "buy/quote failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /api/buy/execute ──────────────────────────────────────────────────────
/**
 * Execute the buy.
 *
 * Native response:
 *   { success:true, route:"native", coinToSpend, coinToBuy,
 *     amountSpent, amountReceived, fee, feePct, rate, timestamp }
 *
 * LetsExchange response (pass-through from LE + route tag):
 *   { success:true, route:"letsexchange", ...leTransactionObject }
 *   The LE object includes: transaction_id, status, deposit (address),
 *   deposit_extra_id, withdrawal_amount, expiration_time, etc.
 */
router.post("/buy/execute", async (req, res) => {
  const providerDecision = providerSwapExecutionDecision(req.body);
  if (!providerDecision.allowed) {
    res.status(503).json({
      code: providerDecision.code,
      error: providerDecision.error,
      orderCreated: providerDecision.orderCreated,
      retrySafe: providerDecision.retrySafe,
      executionStatus: providerDecision.executionStatus,
      route: providerDecision.route,
    });
    return;
  }
  const {
    coinToSpend, coinToBuy, amountToSpend,
    // Native-only
    // LE-only
    withdrawal, networkFrom, networkTo,
    withdrawal_extra_id, return: refund, rate_id, email,
  } = req.body ?? {};

  // ── Input validation ───────────────────────────────────────────────────────
  const from = cleanSymbol(coinToSpend);
  const to   = cleanSymbol(coinToBuy);
  if (!from || !to) {
    res.status(400).json({ error: "coinToSpend and coinToBuy are required valid symbols" });
    return;
  }
  if (from === to) {
    res.status(400).json({ error: "coinToSpend and coinToBuy must be different assets" });
    return;
  }
  const amt = parseFloat(String(amountToSpend));
  if (!Number.isFinite(amt) || amt <= 0) {
    res.status(400).json({ error: "amountToSpend must be a positive finite number" });
    return;
  }
  if (amt > MAX_SPEND) {
    res.status(400).json({ error: "amountToSpend exceeds maximum allowed size" });
    return;
  }

  try {
    // ── Step 1: routing decision ───────────────────────────────────────────────
    const rate = await resolveNativeRate(from, to);

    // ════════════════════════════════════════════════════════════════════════════
    // NATIVE PATH
    // ════════════════════════════════════════════════════════════════════════════
    if (rate !== null) {
      res.status(503).json({
        code: "UNVERIFIED_INTERNAL_LIQUIDITY",
        error: "Reference-price ledger buys are disabled until verified funded reserves or matched customer orders can back settlement. Use the separate provider flow with a fresh quote.",
      });
      return;
    }

    // ════════════════════════════════════════════════════════════════════════════
    // LETSEXCHANGE PATH
    // ════════════════════════════════════════════════════════════════════════════

    // Validate LE-required fields
    if (!withdrawal) {
      res.status(400).json({
        error: "withdrawal address is required for LetsExchange routing",
        route: "letsexchange",
      });
      return;
    }
    if (!networkFrom || !networkTo) {
      res.status(400).json({
        error: "networkFrom and networkTo are required for LetsExchange routing",
        route: "letsexchange",
      });
      return;
    }

    const withdrawalStr = String(withdrawal).trim();
    if (withdrawalStr.length < 10 || withdrawalStr.length > 200) {
      res.status(400).json({ error: "Invalid withdrawal address" });
      return;
    }

    if (!process.env.LETSEXCHANGE_API_KEY) {
      res.status(503).json({
        error: "LetsExchange is not configured — an administrator must set the LETSEXCHANGE_API_KEY secret to enable cross-chain exchange.",
        code: "LE_KEY_NOT_CONFIGURED",
        route: "letsexchange",
      });
      return;
    }

    const leBody: Record<string, unknown> = {
      float:               false,
      coin_from:           from,
      coin_to:             to,
      network_from:        String(networkFrom),
      network_to:          String(networkTo),
      deposit_amount:      amt,
      withdrawal:          withdrawalStr,
      withdrawal_extra_id: withdrawal_extra_id != null ? String(withdrawal_extra_id) : "",
      affiliate_id:        AFFILIATE_ID,
    };
    if (refund)  leBody["return"]  = String(refund);
    if (rate_id) leBody["rate_id"] = String(rate_id);
    if (email)   leBody["email"]   = String(email);

    const { ok, data, status } = await leRequest("/v1/transaction", "POST", leBody);

    if (status === 403) { res.status(403).json({ error: "LetsExchange API key invalid" }); return; }
    if (status === 422) {
      logger.warn({ leData: data }, "buy/execute: LetsExchange 422 validation error");
      res.status(422).json({ error: "LetsExchange validation error" }); return;
    }
    if (!ok) {
      logger.warn({ leStatus: status, leData: data }, "buy/execute: LetsExchange error");
      res.status(status > 0 && status < 600 ? status : 502).json({ error: "Exchange provider error" }); return;
    }

    // Persist the swap record for admin tracking + revenue attribution
    const d = data as Record<string, unknown>;
    if (d?.transaction_id) {
      const leUsd     = getCachedLEPrices();
      const fromUsd   = leUsd[from] ?? 0;
      const depositUsd = fromUsd > 0 ? (amt * fromUsd).toFixed(4) : null;

      db.insert(leSwapsTable).values({
        id:               String(d.transaction_id),
        coinFrom:         from,
        coinTo:           to,
        networkFrom:      String(networkFrom),
        networkTo:        String(networkTo),
        depositAmount:    String(amt),
        withdrawalAmount: d.withdrawal_amount ? String(d.withdrawal_amount) : null,
        depositAmountUsd: depositUsd,
        status:           String(d.status ?? "waiting"),
        withdrawal:       withdrawalStr,
      }).onConflictDoNothing()
        .catch(e => logger.warn({ err: e }, "buy/execute: le_swaps insert failed"));
    }

    logger.info({
      from, to, amt,
      txId: d.transaction_id ?? null,
      route: "letsexchange",
    }, "buy/execute: LE transaction created");

    res.json({ success: true, route: "letsexchange", ...d });

  } catch (err: any) {
    if (err?.message?.startsWith("INSUFFICIENT_FUNDS")) {
      const asset = err.message.split(":")[1] ?? from;
      res.status(422).json({ error: "Insufficient balance", asset });
      return;
    }
    logger.error({ err }, "buy/execute failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
