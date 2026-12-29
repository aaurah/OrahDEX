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
import { eq, and, ne, desc } from "drizzle-orm";
import { getHybridRoute } from "../lib/hybridRouter.js";
import { issueExchangeChallenge } from "../lib/walletAuth.js";
import { logger } from "../lib/logger.js";
import { getBestExternalQuote } from "../lib/metaRouter.js";
import { providerSwapExecutionDecision } from "../lib/spotTradingFlags.mjs";
import { fetchMarketUsdPrices } from "../lib/priceUpdater.js";
import { pickUsdPrice, stableUsdPrice, withTimeout, USD_REFERENCE_STALE_MS } from "../lib/catalogUsdSync.mjs";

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
    // Resolve USD reference prices (scoring only) with a hard deadline:
    // stablecoin = 1, fresh DB market, Binance mirror, Gate/CoinGecko.
    // Previously USDT->USDT resolved null and DB hangs held quotes ~50s.
    const [inRef, outRef] = await withTimeout(Promise.all([
      resolveUsdReference(a), resolveUsdReference(b),
    ]), 6_000, "USD reference resolution").catch(() => [null, null] as const);
    if (!inRef || !outRef) {
      res.status(503).json({ error: "Verified USD reference prices are unavailable." });
      return;
    }
    const inputUsdPrice  = inRef.price;
    const outputUsdPrice = outRef.price;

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
      usdReference: {
        input: { source: inRef.source, stale: inRef.stale, ageMs: inRef.ageMs, nominal: inRef.nominal ?? false, observed: inRef.observed ?? true },
        output: { source: outRef.source, stale: outRef.stale, ageMs: outRef.ageMs, nominal: outRef.nominal ?? false, observed: outRef.observed ?? true },
      },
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
router.post("/swap/execute", (_req, res) => {
  // F1: pre-journal latent handler deleted. Permanently disabled; the only
  // provider creation path is journal-wired POST /letsexchange/exchange.
  res.status(503).json({ code: "PROVIDER_SWAP_ROUTE_DISABLED",
    error: "This provider execution route is permanently disabled.",
    orderCreated: false, retrySafe: true });
});
// ── GET /swap/exchange/:venue/:id ─────────────────────────────────────────────
// Unified exchange status endpoint for all external swap venues.
// venue: "changenow" | "stealthex" | "changelly"
// Returns: { status, txTo }
router.get("/swap/exchange/:venue/:id", (_req, res) => {
  // F8: legacy unbound status deleted; use owner-bound intent-status.
  res.status(410).json({ code: "PROVIDER_SWAP_LEGACY_STATUS_DISABLED",
    error: "Legacy provider status is disabled; use intent-status." });
});

type UsdReference = { price: number; source: string; stale: boolean; ageMs: number | null; nominal?: boolean; observed?: boolean; observedAt?: number | null; derivedFromNominalQuote?: boolean };

async function fetchBinanceUsd(symbol: string): Promise<UsdReference | null> {
  if (stableUsdPrice(symbol)) return null; // Binance has no USDT/USDT; observed stable comes from market map
  try {
    // data-api.binance.vision is the public mirror (not geo-restricted).
    const res = await fetch(
      `https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}USDT`,
      { signal: AbortSignal.timeout(2_500) },
    );
    if (!res.ok) return null;
    const d = await res.json() as { price?: string };
    const price = Number(d.price);
    return Number.isFinite(price) && price > 0
      ? { price, source: "binance", stale: false, ageMs: 0, nominal: false, observed: true, observedAt: Date.now(), derivedFromNominalQuote: true } : null;
  } catch { return null; }
}

async function resolveUsdReference(symbol: string): Promise<UsdReference | null> {
  // Observed prices first (depeg must show); nominal peg only as a labelled
  // stale scoring fallback, never as a fresh market observation.

  // 1) Fresh DB market row (bounded; stale rows are not verified references).
  try {
    const [mkt] = await withTimeout(db
      .select({ lastPrice: marketsTable.lastPrice, updatedAt: marketsTable.updatedAt, priceObserved: marketsTable.priceObserved, priceObservedAt: marketsTable.priceObservedAt, priceSource: marketsTable.priceSource })
      .from(marketsTable)
      .where(and(eq(marketsTable.symbol, `${symbol}/USDT`), ne(marketsTable.type, "letsexchange")))
      .orderBy(desc(marketsTable.updatedAt))
      .limit(1), 3_000, "USD reference DB lookup");
    const price = Number(mkt?.lastPrice);
    // High-6: DB lastPrice is observed only when provenance says so;
    // nominal/static/simulated rows never relabel as observed.
    const observedAtMs = mkt?.priceObservedAt ? new Date(mkt.priceObservedAt).getTime() : null;
    const ageMs = observedAtMs !== null ? Date.now() - observedAtMs : null;
    if (mkt?.priceObserved === true && Number.isFinite(price) && price > 0 && ageMs !== null && ageMs <= USD_REFERENCE_STALE_MS) {
      return { price, source: mkt.priceSource ?? "markets-db", stale: false, ageMs, nominal: false, observed: true,
        observedAt: observedAtMs };
    }
  } catch { /* fall through to live feeds */ }

  // 2) Binance mirror, then Gate/CoinGecko market map — in parallel, bounded.
  const [binance, market] = await Promise.all([
    fetchBinanceUsd(symbol),
    withTimeout(fetchMarketUsdPrices(), 4_000, "USD reference market fetch")
      .catch(() => ({} as Record<string, { usd: number }>)),
  ]);
  if (binance) return binance;
  // CT-11: cached entries keep observedAt/source; no fresh re-dating.
  return pickUsdPrice(symbol, [{ source: "gate/coingecko", prices: market }]);
}

export default router;
