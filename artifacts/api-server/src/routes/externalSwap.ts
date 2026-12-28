/**
 * externalSwap.ts — All-venue swap backend: LE, SimpleSwap, Swapzone, ChangeNow, StealthEx.
 *
 * GET  /api/external-swap/quote?from=BTC&to=ETH&amount=0.1
 *      → best rate across ALL configured swap venues (parallel race)
 *
 * POST /api/external-swap/execute
 *      → fail-closed until exact-route authorization and idempotent recovery are verified
 *
 * GET  /api/external-swap/:swapId
 *      → live status (polls venue API, updates DB)
 */

import { Router } from "express";
import { fetchMarketUsdPrices } from "../lib/priceUpdater.js";
import { pickUsdPrice, withTimeout } from "../lib/catalogUsdSync.mjs";
import { getBestExternalQuote } from "../lib/metaRouter.js";
import { logger } from "../lib/logger.js";
import { providerSwapExecutionDecision } from "../lib/spotTradingFlags.mjs";

const router = Router();

// ── GET /external-swap/quote ──────────────────────────────────────────────────
router.get("/external-swap/quote", async (req, res) => {
  const from   = String(req.query.from   ?? "").toUpperCase();
  const to     = String(req.query.to     ?? "").toUpperCase();
  const amount = parseFloat(String(req.query.amount ?? ""));
  const networkFrom = String(req.query.networkFrom ?? "").trim();
  const networkTo = String(req.query.networkTo ?? "").trim();

  if (!from || !to || from === to) {
    res.status(400).json({ error: "from and to required and must differ" });
    return;
  }
  if (!Number.isFinite(amount) || amount <= 0 || !networkFrom || !networkTo) {
    res.status(400).json({ error: "A positive amount and exact networkFrom/networkTo are required." });
    return;
  }

  try {
    const market = await withTimeout(fetchMarketUsdPrices(), 4_000, "USD reference fetch")
      .catch(() => ({} as Record<string, { usd: number }>));
    // CT-11: preserve cached entries' observedAt/source; do not re-date.
    const inRef  = pickUsdPrice(from, [{ source: "gate/coingecko", prices: market }]);
    const outRef = pickUsdPrice(to, [{ source: "gate/coingecko", prices: market }]);
    const inUsd  = inRef?.price ?? 0;
    const outUsd = outRef?.price ?? 0;
    if (!(inUsd > 0) || !(outUsd > 0)) {
      res.status(503).json({ error: "Verified USD reference prices are unavailable." });
      return;
    }
    const { best, lowestMin } = await getBestExternalQuote(from, to, amount, inUsd, outUsd, {
      networkFrom,
      networkTo,
    });

    if (best && best.expectedOutput > 0) {
      res.json({
        venue:           best.venue,
        from,
        to,
        amount,
        estimatedOutput: best.expectedOutput,
        rate:            best.expectedOutput / amount,
        minAmount:       best.minAmount,
        maxAmount:       best.maxAmount,
        canExecute:      false,
        executionStatus: "quote_only",
        networkFrom,
        networkTo,
        usdReference: { from: inRef, to: outRef },
      });
      return;
    }

    if (lowestMin && lowestMin > 0) {
      res.status(422).json({
        error:     `Amount too small. Minimum is ${lowestMin} ${from}`,
        minAmount: lowestMin,
      });
      return;
    }
  } catch (e: any) {
    logger.warn({ err: e?.message, from, to }, "external-swap/quote: metaRouter error");
  }

  res.status(404).json({ error: `No quote available for ${from}→${to}` });
});

// ── POST /external-swap/execute ───────────────────────────────────────────────
router.post("/external-swap/execute", (_req, res) => {
  const decision = providerSwapExecutionDecision(process.env);
  res.status(503).json({
    code: decision.code,
    error: decision.error,
    orderCreated: decision.orderCreated,
    retrySafe: decision.retrySafe,
  });
});

// Historical external-swap status rows are not wallet-bound and have no safe
// provider reconciliation contract. Keep the route closed instead of polling
// an arbitrary upstream ID or mutating state from a GET.
router.get("/external-swap/:swapId", (_req, res) => {
  res.status(503).json({
    code: "UNVERIFIED_EXTERNAL_SWAP_STATUS",
    error: "External swap status lookup is unavailable until wallet ownership and venue binding are verified.",
  });
});

export default router;
