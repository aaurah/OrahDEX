import { Router } from "express";
import rateLimit from "express-rate-limit";
import { pool } from "@workspace/db";
import {
  CANONICAL_ASSETS,
  getProviderQuoteDepth,
  getUniversalProviderRegistry,
} from "../lib/universalLiquidity.js";

const router = Router();
const quoteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many quote requests. Please wait before requesting more provider quotes." },
});

router.get("/universal-liquidity/providers", async (_req, res) => {
  res.json({
    providers: await getUniversalProviderRegistry(),
    executionStatus: "disabled",
  });
});

router.get("/universal-liquidity/assets", (_req, res) => {
  res.json({
    assets: CANONICAL_ASSETS.map((asset) => ({
      ...asset,
      providerIds: undefined,
      providerNetworks: undefined,
      tokenAddress: asset.tokenAddress ?? null,
    })),
  });
});

router.post("/universal-liquidity/quote-depth", quoteLimiter, async (req, res) => {
  const fromAssetId = typeof req.body?.fromAssetId === "string" ? req.body.fromAssetId : "";
  const toAssetId = typeof req.body?.toAssetId === "string" ? req.body.toAssetId : "";
  const amountInAtomic = typeof req.body?.amountInAtomic === "string" ? req.body.amountInAtomic : "";

  if (!fromAssetId || !toAssetId || !amountInAtomic) {
    res.status(400).json({ error: "fromAssetId, toAssetId, and amountInAtomic are required." });
    return;
  }
  if (amountInAtomic.length > 78 || !/^[1-9]\d*$/.test(amountInAtomic)) {
    res.status(400).json({ error: "amountInAtomic must be a positive base-10 integer within the supported precision." });
    return;
  }

  try {
    const result = await getProviderQuoteDepth({ fromAssetId, toAssetId, amountInAtomic });
    // Compare-quotes is a read-only sample: journaling is audit evidence,
    // never an order/deposit, and a journal outage must not hide valid
    // quote-only samples or imply they became actionable.
    let quoteJournal: { status: string; actionable: false; note: string } = {
      status: "recorded", actionable: false,
      note: "Quote samples may be recorded for audit. No provider order, deposit or wallet transaction was created.",
    };
    try {
    await Promise.all(result.quotes.map((quote) => pool.query(
      `INSERT INTO universal_liquidity_quotes
        (quote_id, provider_id, from_asset_id, to_asset_id, from_amount_atomic,
         to_amount_atomic, quoted_at, expires_at, provenance, quote_payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
       ON CONFLICT (quote_id) DO NOTHING`,
      [
        quote.quoteId,
        quote.providerId,
        quote.fromAssetId,
        quote.toAssetId,
        quote.fromAmountAtomic,
        quote.toAmountAtomic,
        quote.quotedAt,
        quote.expiresAt,
        quote.provenance,
        JSON.stringify(quote),
      ],
    )));
    } catch {
      quoteJournal = {
        status: "unavailable", actionable: false,
        note: "Quote journal unavailable; samples are display-only and not actionable. No provider order, deposit or wallet transaction was created.",
      };
    }
    res.json({
      ...result,
      quoteJournal,
      quoteDepthType: "provider_amount_samples",
      orderbookIncluded: false,
      liveExecutionEnabled: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Quote request could not be validated.";
    res.status(400).json({ error: message });
  }
});

router.post("/universal-liquidity/execute", (_req, res) => {
  res.status(503).json({
    code: "ROUTE_EXECUTION_NOT_VERIFIED",
    error: "No provider route has passed end-to-end wallet authorization, funded settlement, on-chain confirmation, refund, and recovery checks.",
    orderCreated: false,
    retrySafe: true,
  });
});

export default router;
