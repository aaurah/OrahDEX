/**
 * swap.ts — provider-backed swap routes and legacy ledger AMM routes.
 *
 * Legacy internal routes priced only from market references are disabled.
 * Provider-backed flows stay separate and must use their own live quote and
 * provider settlement; neither route is order-book depth.
 */

import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { marketsTable } from "@workspace/db/schema";
import { or, eq, and, ne, desc } from "drizzle-orm";
import { getHybridRoute } from "../lib/hybridRouter.js";
import { leRequest, AFFILIATE_ID } from "../lib/lePriceCache.js";
import { issueExchangeChallenge } from "../lib/walletAuth.js";
import { logger } from "../lib/logger.js";
import { getBestExternalQuote, type ExternalVenue } from "../lib/metaRouter.js";
import { createCNExchange, getCNExchange } from "../lib/changenow.js";
import { createSXExchange, getSXExchange }  from "../lib/stealthex.js";
import { createChangellyExchange, getChangellyExchange } from "../lib/changelly.js";
import { providerSwapExecutionDecision } from "../lib/spotTradingFlags.mjs";

const router: IRouter = Router();

function isUnverifiedInternalSwapSource(source: string): boolean {
  return source === "internal" || source === "split";
}

// ── POST /swap/challenge ───────────────────────────────────────────────────────
// Issues a single-use nonce/message that an EVM wallet must sign before
// calling POST /swap or POST /swap/execute when an internal ledger leg is used.
router.post("/swap/challenge", (req, res) => {
  const { walletAddress, assetIn, assetOut, amountIn } = req.body ?? {};
  if (!walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(String(walletAddress))) {
    res.status(400).json({ error: "Valid EVM address required (0x…)" });
    return;
  }
  if (!assetIn || !assetOut || amountIn == null) {
    res.status(400).json({ error: "assetIn, assetOut, amountIn are required" });
    return;
  }
  const amt = parseFloat(String(amountIn));
  if (!Number.isFinite(amt) || amt <= 0) {
    res.status(400).json({ error: "amountIn must be a positive finite number" });
    return;
  }

  const challenge = issueExchangeChallenge({
    walletAddress: String(walletAddress),
    assetIn: String(assetIn).toUpperCase(),
    assetOut: String(assetOut).toUpperCase(),
    amountIn: String(amt),
  });
  res.json(challenge);
});

// ── POST /swap/quote ───────────────────────────────────────────────────────────
// Returns an estimated output amount without mutating any state.
router.post("/swap/quote", (_req, res) => {
  res.status(503).json({
    code: "UNVERIFIED_INTERNAL_LIQUIDITY",
    error: "Reference-price estimates are not executable swap quotes. Use a separate provider route with a fresh live quote.",
  });
});

// ── POST /swap ─────────────────────────────────────────────────────────────────
// Executes a swap and settles the balances atomically.
// NOTE: This endpoint trusts walletAddress from the body.  For internal (OrahDEX)
// balances the ledger enforces that the address has sufficient funds, which prevents
// funds-theft but does NOT prevent a user from submitting swaps under a different
// address to observe balance/rate data.  External (on-chain) wallets with zero
// internal balance are safe; on-chain funds are never touched here.
router.post("/swap", (_req, res) => {
  res.status(503).json({
    code: "UNVERIFIED_INTERNAL_LIQUIDITY",
    error: "Internal ledger swaps are disabled until funded reserves or matched customer orders can back output settlement.",
  });
});

// ── POST /swap/route ──────────────────────────────────────────────────────────
// Read-only: returns which source (internal / letsexchange / split) would be
// used to execute a swap, plus quotes, fee breakdown, and pair config.
// Pass allowSplit=true to see whether a split-route would be used.
router.post("/swap/route", async (req, res) => {
  const { assetIn, assetOut, amountIn, allowSplit } = req.body ?? {};
  if (!assetIn || !assetOut || !amountIn) {
    res.status(400).json({ error: "assetIn, assetOut, amountIn are required" }); return;
  }
  const amt = parseFloat(String(amountIn));
  if (!isFinite(amt) || amt <= 0) {
    res.status(400).json({ error: "amountIn must be a positive number" }); return;
  }

  try {
    const [a, b]   = [String(assetIn).toUpperCase(), String(assetOut).toUpperCase()];
    const splitOpt = allowSplit === true || allowSplit === "true";
    const decision = await getHybridRoute(a, b, amt, splitOpt);
    if (isUnverifiedInternalSwapSource(decision.source)) {
      res.status(503).json({
        code: "UNVERIFIED_INTERNAL_LIQUIDITY",
        error: "The available orderbook route is not wired to matching settlement for this swap endpoint. No internal or split fill was executed.",
      });
      return;
    }

    res.json({
      source:                decision.source,
      executable:            false,
      executionStatus:       "quote_only",
      providerQuoteRequired: true,
      fillBehavior:          decision.fillBehavior,
      reason:                decision.reason,
      routeVersion:          decision.routeVersion,
      oracleFallbackApplied: decision.oracleFallbackApplied,
      liquidity:             decision.liquidity,
      pairConfig:            decision.pairConfig,
      splitLegs:             decision.splitLegs,
      internalQuote:         null,
      internalRate:          null,
      fees:                  null,
      effectiveRate:         null,
      slippageEstimate:      null,
    });
  } catch (err: any) {
    logger.error({ err }, "swap/route failed");
    res.status(500).json({ error: "Routing check failed" });
  }
});

// ── POST /swap/multi-quote ────────────────────────────────────────────────────
// Read-only: query all configured external swap providers in parallel and
// return scored quotes so the caller can compare prices before executing.
//
// Body: assetIn, assetOut, amountIn
//
// Response:
//   best      — highest-scoring RouteQuote (or null if none succeed)
//   all       — all RouteQuote objects, sorted descending by score
//   errors    — per-venue error messages (null = no error)
router.post("/swap/multi-quote", async (req, res) => {
  const { assetIn, assetOut, amountIn, networkFrom, networkTo } = req.body ?? {};
  if (!assetIn || !assetOut || !amountIn || typeof networkFrom !== "string" || !networkFrom.trim() ||
      typeof networkTo !== "string" || !networkTo.trim()) {
    res.status(400).json({ error: "assetIn, assetOut, amountIn, networkFrom, and networkTo are required" });
    return;
  }
  const amt = parseFloat(String(amountIn));
  if (!isFinite(amt) || amt <= 0) {
    res.status(400).json({ error: "amountIn must be a positive number" });
    return;
  }
  const [a, b] = [String(assetIn).toUpperCase(), String(assetOut).toUpperCase()];

  try {
    // Resolve USD prices for both tokens using the oracle (best-effort)
    const [inUsd, outUsd] = await Promise.all([
      resolveRate(a, "USDT").catch(() => null),
      resolveRate(b, "USDT").catch(() => null),
    ]);
    if (!(inUsd && inUsd > 0) || !(outUsd && outUsd > 0)) {
      res.status(503).json({ error: "Verified USD reference prices are unavailable." });
      return;
    }
    const inputUsdPrice  = inUsd;
    const outputUsdPrice = outUsd;

    const result = await getBestExternalQuote(a, b, amt, inputUsdPrice, outputUsdPrice, {
      networkFrom: networkFrom.trim(),
      networkTo: networkTo.trim(),
    });

    res.set("Cache-Control", "no-store");
    res.json({
      assetIn:  a,
      assetOut: b,
      amountIn: amt,
      networkFrom: networkFrom.trim(),
      networkTo: networkTo.trim(),
      inputUsdPrice,
      outputUsdPrice,
      best:   result.best ? { ...result.best, canExecute: false } : null,
      all:    result.all.map((quote) => ({ ...quote, canExecute: false })),
      executionStatus: "quote_only",
      canExecute: false,
      errors: result.errors,
    });
  } catch (err: any) {
    logger.error({ err }, "swap/multi-quote failed");
    res.status(500).json({ error: "Multi-quote failed" });
  }
});

// ── POST /swap/execute ────────────────────────────────────────────────────────
// Unified dispatcher: auto-routes to internal / letsexchange / split.
// Body:
//   assetIn, assetOut, amountIn    — required for all paths
//   walletAddress                  — required for internal leg
//   withdrawal, networkFrom, networkTo — required for LE/CN/SX/CL leg
//   allowSplit                     — boolean; opt in to split routing
//   forceSource                    — "internal"|"letsexchange" (trusted callers only)
//   minAmountOut                   — slippage guard for internal leg
//   externalVenue                  — "letsexchange"|"changenow"|"stealthex"|"changelly"
//                                    (overrides meta-router selection for external leg)
//   withdrawal_extra_id, return, rate_id, email — forwarded to LE
//
// Response shape:
//   source: "internal" | "letsexchange" | "split"
//   For split: { internal: { ... }, external: { ... } }
router.post("/swap/execute", async (req, res) => {
  const providerDecision = providerSwapExecutionDecision();
  if (!providerDecision.allowed) {
    res.status(503).json({
      code: providerDecision.code,
      error: providerDecision.error,
      orderCreated: providerDecision.orderCreated,
      retrySafe: providerDecision.retrySafe,
    });
    return;
  }
  const {
    assetIn, assetOut, amountIn,
    withdrawal, networkFrom, networkTo, withdrawal_extra_id,
    return: refund, rate_id, email, forceSource, allowSplit,
    externalVenue: rawExternalVenue,
  } = req.body ?? {};
  const externalVenue: ExternalVenue | null =
    typeof rawExternalVenue === "string" ? (rawExternalVenue as ExternalVenue) : null;

  if (!assetIn || !assetOut || !amountIn) {
    res.status(400).json({ error: "assetIn, assetOut, amountIn are required" }); return;
  }
  const amt = parseFloat(String(amountIn));
  if (!isFinite(amt) || amt <= 0) {
    res.status(400).json({ error: "amountIn must be a positive finite number" }); return;
  }
  if (amt > 1_000_000) {
    res.status(400).json({ error: "amountIn exceeds maximum swap size (1,000,000)" }); return;
  }
  const [a, b]   = [String(assetIn).toUpperCase(), String(assetOut).toUpperCase()];
  const splitOpt = allowSplit === true || allowSplit === "true";

  try {
    // forceSource: only accepted from trusted server-side callers (X-Internal-Token header).
    const INTERNAL_TOKEN  = process.env.INTERNAL_API_TOKEN;
    const callerToken     = req.headers["x-internal-token"];
    const isTrustedCaller = INTERNAL_TOKEN && callerToken && callerToken === INTERNAL_TOKEN;

    // Route decision is always re-evaluated at execution time (never stale).
    let decision = await getHybridRoute(a, b, amt, splitOpt);

    if (isTrustedCaller && (forceSource === "internal" || forceSource === "letsexchange")) {
      logger.info({ a, b, forceSource }, "swap/execute: trusted caller override");
      // Rebuild decision with forced source — reuse liquidity data but override
      decision = { ...decision, source: forceSource, fillBehavior: "reject_partial", splitLegs: null };
    } else if (forceSource) {
      logger.warn({ a, b, forceSource }, "swap/execute: forceSource ignored (missing/invalid token)");
    }

    const source = decision.source;
    if (isUnverifiedInternalSwapSource(source)) {
      res.status(503).json({
        code: "UNVERIFIED_INTERNAL_LIQUIDITY",
        error: "Internal and split swaps are disabled because the ledger settlement is not backed by verified funded reserves or a matched orderbook fill. Use the separate provider route with a fresh quote.",
      });
      return;
    }

    // ── External-only execution (LetsExchange / ChangeNOW / StealthEX / Changelly) ──
    if (!withdrawal) {
      res.status(400).json({ error: "withdrawal address is required for external routing" }); return;
    }
    const withdrawalStr = String(withdrawal).trim();
    if (withdrawalStr.length < 10 || withdrawalStr.length > 200) {
      res.status(400).json({ error: "Invalid withdrawal address" }); return;
    }

    // Determine which venue to use.
    // Priority: explicit externalVenue param > meta-router selection > letsexchange fallback.
    let chosenVenue: ExternalVenue = externalVenue ?? "letsexchange";
    if (!externalVenue) {
      // Auto-select best venue via meta-router (best-effort; falls back to LE on error)
      try {
        const [inUsd, outUsd] = await Promise.all([
          resolveRate(a, "USDT").catch(() => null),
          resolveRate(b, "USDT").catch(() => null),
        ]);
        const { best } = await getBestExternalQuote(a, b, amt, inUsd ?? 1, outUsd ?? 1);
        if (best) chosenVenue = best.venue;
      } catch (metaErr) {
        logger.warn({ metaErr }, "swap/execute: meta-router selection failed, defaulting to letsexchange");
      }
    }

    if (chosenVenue === "simpleswap" || chosenVenue === "swapzone") {
      res.status(503).json({
        code: "UNVERIFIED_PROVIDER_EXECUTOR",
        error: `The ${chosenVenue} quote has no matching execution adapter on this endpoint. No provider transaction was created.`,
      });
      return;
    }

    logger.info({ a, b, amt, chosenVenue }, "hybrid swap: external leg executing");

    // ── ChangeNOW ─────────────────────────────────────────────────────────────
    if (chosenVenue === "changenow") {
      const result = await createCNExchange({
        from:     a,
        to:       b,
        amount:   amt,
        address:  withdrawalStr,
        extraId:  withdrawal_extra_id ? String(withdrawal_extra_id) : undefined,
        refundAddress: refund ? String(refund) : undefined,
        // Forward the rate_id returned by GET /swap/quote so ChangeNOW honours
        // the locked rate the user was shown, rather than re-pricing at execution.
        rateId:   rate_id ? String(rate_id) : undefined,
      });
      if (!result.ok) {
        res.status(422).json({ error: result.error, venue: "changenow" }); return;
      }
      logger.info({ a, b, amt, id: result.exchange.id, venue: "changenow" }, "hybrid swap: ChangeNOW routed");
      return res.json({
        success: true,
        source:  "changenow",
        id:      result.exchange.id,
        depositAddress:  result.exchange.depositAddress,
        depositExtraId:  result.exchange.depositExtraId,
        estimatedAmount: result.exchange.estimatedAmount,
      });
    }

    // ── StealthEX ─────────────────────────────────────────────────────────────
    if (chosenVenue === "stealthex") {
      const result = await createSXExchange({
        from:     a,
        to:       b,
        amount:   amt,
        address:  withdrawalStr,
        extraId:  withdrawal_extra_id ? String(withdrawal_extra_id) : undefined,
      });
      if (!result.ok) {
        res.status(422).json({ error: result.error, venue: "stealthex" }); return;
      }
      logger.info({ a, b, amt, id: result.exchange.id, venue: "stealthex" }, "hybrid swap: StealthEX routed");
      return res.json({
        success: true,
        source:  "stealthex",
        id:      result.exchange.id,
        depositAddress:  result.exchange.depositAddress,
        depositExtraId:  result.exchange.depositExtraId,
        estimatedAmount: result.exchange.estimatedAmount,
      });
    }

    // ── Changelly ─────────────────────────────────────────────────────────────
    if (chosenVenue === "changelly") {
      const result = await createChangellyExchange({
        from:           a,
        to:             b,
        amount:         amt,
        address:        withdrawalStr,
        extraId:        withdrawal_extra_id ? String(withdrawal_extra_id) : undefined,
        refundAddress:  refund ? String(refund) : undefined,
      });
      if (!result.ok) {
        res.status(422).json({ error: result.error, venue: "changelly" }); return;
      }
      logger.info({ a, b, amt, id: result.exchange.id, venue: "changelly" }, "hybrid swap: Changelly routed");
      return res.json({
        success: true,
        source:  "changelly",
        id:      result.exchange.id,
        depositAddress:  result.exchange.depositAddress,
        depositExtraId:  result.exchange.depositExtraId,
        estimatedAmount: result.exchange.estimatedAmount,
      });
    }

    // ── LetsExchange (default) ────────────────────────────────────────────────
    if (!networkFrom || !networkTo) {
      res.status(400).json({ error: "networkFrom and networkTo are required for LetsExchange routing" }); return;
    }

    const leBody: Record<string, unknown> = {
      float:               false,
      coin_from:           a,
      coin_to:             b,
      network_from:        String(networkFrom),
      network_to:          String(networkTo),
      deposit_amount:      amt,
      withdrawal:          withdrawalStr,
      withdrawal_extra_id: withdrawal_extra_id != null ? String(withdrawal_extra_id) : "",
      affiliate_id:        AFFILIATE_ID,
    };
    if (refund)  leBody["return"]    = String(refund);
    if (rate_id) leBody["rate_id"]   = String(rate_id);
    if (email)   leBody["email"]     = String(email);

    const { ok, data, status } = await leRequest("/v1/transaction", "POST", leBody);
    if (status === 403) { res.status(403).json({ error: "Invalid API key" }); return; }
    if (status === 422) {
      logger.warn({ leData: data }, "swap: LetsExchange 422 validation error (LE-only path)");
      res.status(422).json({ error: "Validation error" }); return;
    }
    if (!ok) {
      logger.warn({ leStatus: status, leData: data }, "swap: LetsExchange error (LE-only path)");
      res.status(status > 0 && status < 600 ? status : 502).json({ error: "Exchange provider error" }); return;
    }

    logger.info({ a, b, amt, withdrawal: withdrawalStr, venue: "letsexchange" }, "hybrid swap: LE routed");
    return res.json({ success: true, source: "letsexchange", ...(data as object) });

  } catch (err: any) {
    if (err?.message?.startsWith("INSUFFICIENT_FUNDS")) {
      const asset = err.message.split(":")[1] ?? assetIn;
      res.status(422).json({ error: "Insufficient balance", asset }); return;
    }
    logger.error({ err }, "swap/execute failed");
    res.status(500).json({ error: "Internal server error" });
    return;
  }
});
// ── GET /swap/exchange/:venue/:id ─────────────────────────────────────────────
// Unified exchange status endpoint for all external swap venues.
// venue: "changenow" | "stealthex" | "changelly"
// Returns: { status, txTo }
router.get("/swap/exchange/:venue/:id", async (req, res) => {
  const { venue, id } = req.params;
  if (!id) { res.status(400).json({ error: "id is required" }); return; }

  try {
    let result: { status: string; txTo: string | null } | null = null;

    switch (venue) {
      case "changenow":
        result = await getCNExchange(id);
        break;
      case "stealthex":
        result = await getSXExchange(id);
        break;
      case "changelly":
        result = await getChangellyExchange(id);
        break;
      default:
        res.status(400).json({ error: `Unknown venue: ${venue}. Use changenow, stealthex, or changelly.` });
        return;
    }

    if (!result) {
      res.status(404).json({ error: "Exchange not found or provider unavailable" });
      return;
    }

    res.json({ venue, id, ...result });
  } catch (err: any) {
    logger.error({ err, venue, id }, "swap/exchange status failed");
    res.status(500).json({ error: "Status check failed" });
  }
});

async function resolveRate(assetIn: string, assetOut: string): Promise<number | null> {
  const STABLES = new Set(["USDT", "USDC", "BUSD", "TUSD"]);

  // Direct pair A/B
  const direct = `${assetIn}/${assetOut}`;
  // Inverse pair B/A
  const inverse = `${assetOut}/${assetIn}`;

  try {
    const [mkt] = await db
      .select({ symbol: marketsTable.symbol, lastPrice: marketsTable.lastPrice })
      .from(marketsTable)
      .where(and(
        or(eq(marketsTable.symbol, direct), eq(marketsTable.symbol, inverse)),
        ne(marketsTable.type, "letsexchange"),
      ))
      .orderBy(desc(marketsTable.updatedAt))
      .limit(1);

    if (!mkt) {
      // Try routing via USDT if neither is stablecoin
      if (!STABLES.has(assetIn) && !STABLES.has(assetOut)) {
        const [inMkt]  = await db.select({ lastPrice: marketsTable.lastPrice })
          .from(marketsTable)
          .where(and(eq(marketsTable.symbol, `${assetIn}/USDT`), ne(marketsTable.type, "letsexchange")))
          .orderBy(desc(marketsTable.updatedAt)).limit(1);
        const [outMkt] = await db.select({ lastPrice: marketsTable.lastPrice })
          .from(marketsTable)
          .where(and(eq(marketsTable.symbol, `${assetOut}/USDT`), ne(marketsTable.type, "letsexchange")))
          .orderBy(desc(marketsTable.updatedAt)).limit(1);
        if (inMkt && outMkt) {
          const inPrice  = parseFloat(inMkt.lastPrice);
          const outPrice = parseFloat(outMkt.lastPrice);
          if (outPrice > 0) return inPrice / outPrice;
        }
      }
      return null;
    }

    const price = parseFloat(mkt.lastPrice);
    if (!price || !Number.isFinite(price)) return null;

    // If we got the inverse, flip it
    if (mkt.symbol === inverse) return 1 / price;
    return price;
  } catch {
    return null;
  }
}

export default router;
