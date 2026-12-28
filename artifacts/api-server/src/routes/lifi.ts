/**
 * lifi.ts — LI.FI cross-chain DEX aggregator routes
 *
 * GET  /api/lifi/quote        — best route for a swap (returns signed tx)
 * GET  /api/lifi/routes       — multiple routes for comparison
 * GET  /api/lifi/chains       — all 69 supported chains
 * GET  /api/lifi/tokens       — tokens for a chain (?chain=eth)
 * GET  /api/lifi/status       — tx status (?txHash=0x...&fromChainId=1)
 * GET  /api/lifi/supported    — check if a coin pair is supported
 */

import { Router } from "express";
import {
  getLifiQuote,
  getLifiRoutes,
  getLifiChains,
  getLifiTokensByChain,
  getLifiTxStatus,
  resolveLifiToken,
  TOKEN_REGISTRY,
  LIFI_CHAINS,
} from "../lib/lifi.js";

import { toAtomicAmount } from "../lib/exactTokenAmount.js";

const router = Router();

function quoteOnlyDisplay(quote: Awaited<ReturnType<typeof getLifiQuote>>) {
  if (!quote) return null;
  return {
    id: quote.id,
    tool: quote.tool,
    toolDetails: quote.toolDetails,
    fromChain: quote.fromChain,
    toChain: quote.toChain,
    fromSymbol: quote.fromSymbol,
    toSymbol: quote.toSymbol,
    fromAmount: quote.fromAmount,
    fromAmountAtomic: quote.fromAmountAtomic,
    toAmount: quote.toAmount,
    toAmountMin: quote.toAmountMin,
    gasCostUsd: quote.gasCostUsd,
    feeCostUsd: quote.feeCostUsd,
    executionTime: quote.executionTime,
    steps: quote.steps,
    quoteOnly: true,
    canExecute: false,
    executionReady: false,
  };
}
function validAmount(amount: string, decimals: number): boolean {
  if (amount.length > 110 || !/^(0|[1-9]\d*)(?:\.\d+)?$/.test(amount)) return false;
  try { toAtomicAmount(amount, decimals); return true; } catch { return false; }
}

// ── GET /api/lifi/quote ───────────────────────────────────────────────────────
router.get("/lifi/quote", async (req, res) => {
  const fromSymbol  = String(req.query.from        ?? "").toUpperCase();
  const toSymbol    = String(req.query.to          ?? "").toUpperCase();
  const amtRaw      = String(req.query.amount ?? "");
  const fromAddress = String(req.query.fromAddress ?? "");
  const fromChain   = String(req.query.fromChain   ?? "").toLowerCase() || undefined;
  const toChain     = String(req.query.toChain     ?? "").toLowerCase() || undefined;
  const fromToken   = fromSymbol ? resolveLifiToken(fromSymbol, fromChain) : null;
  const toToken     = toSymbol ? resolveLifiToken(toSymbol, toChain) : null;
  const slippage    = parseFloat(String(req.query.slippage ?? "0.005"));

  if (!fromSymbol || !toSymbol || !fromToken || !toToken) {
    res.status(400).json({ error: "from/to must identify supported tokens on the requested chains" });
    return;
  }
  if (fromSymbol === toSymbol && fromToken.chain === toToken.chain) {
    res.status(400).json({ error: "Input and output must represent different chain assets" });
    return;
  }
  if (!validAmount(amtRaw, fromToken.decimals)) {
    res.status(400).json({ error: "amount must be a positive number" });
    return;
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(fromAddress) || /^0x0{40}$/.test(fromAddress)) {
    // LI.FI quote needs a real sender; without it the old code returned a
    // misleading 404 "no route" for registry-supported pairs like ETH/USDT.
    res.status(400).json({ code: "LIFI_FROM_ADDRESS_REQUIRED",
      error: "fromAddress (connected EVM wallet) is required for a LI.FI quote" });
    return;
  }

  try {
    const quote = await getLifiQuote({
      fromSymbol, toSymbol,
      fromAmount:  amtRaw,
      fromAddress,
      fromChain,
      toChain,
      slippage:    isFinite(slippage) ? slippage : 0.005,
    });

    if (!quote) {
      res.status(404).json({
        error:    "No LI.FI route found for this pair",
        fromSymbol, toSymbol,
        hint:     "Pair may not be supported. Try /api/lifi/supported to check.",
      });
      return;
    }

    res.json({
      ...quoteOnlyDisplay(quote),
      source: "lifi",
      executionType: "quote_only",
      fromChain: fromToken.chain,
      toChain: toToken.chain,
      quoteOnly: true,
      executionVerified: false,
      note: "Comparison estimate only. Transaction calldata and approval instructions are not returned.",
    });
  } catch (err: any) {
    res.status(502).json({ error: "LI.FI API unavailable", detail: err?.message });
  }
});

// ── GET /api/lifi/routes ──────────────────────────────────────────────────────
router.get("/lifi/routes", async (req, res) => {
  const fromSymbol  = String(req.query.from        ?? "").toUpperCase();
  const toSymbol    = String(req.query.to          ?? "").toUpperCase();
  const amtRaw      = String(req.query.amount ?? "");
  const fromAddress = String(req.query.fromAddress ?? "") || undefined;
  const fromChain   = String(req.query.fromChain   ?? "").toLowerCase() || undefined;
  const toChain     = String(req.query.toChain     ?? "").toLowerCase() || undefined;
  const fromToken   = fromSymbol ? resolveLifiToken(fromSymbol, fromChain) : null;
  const toToken     = toSymbol ? resolveLifiToken(toSymbol, toChain) : null;
  const maxRoutes   = Math.min(parseInt(String(req.query.maxRoutes ?? "5"), 10), 10);

  if (!fromToken || !toToken || !validAmount(amtRaw, fromToken.decimals)) {
    res.status(400).json({ error: "Supported chain-specific from/to assets and a positive amount are required" });
    return;
  }
  if (fromSymbol === toSymbol && fromToken.chain === toToken.chain) {
    res.status(400).json({ error: "Input and output must represent different chain assets" });
    return;
  }

  try {
    const routes = await getLifiRoutes({
      fromSymbol, toSymbol, fromAmount: amtRaw,
      fromAddress, fromChain, toChain, maxRoutes,
    });

    res.json({
      routes: routes.map(quoteOnlyDisplay).filter(Boolean),
      count:         routes.length,
      fromSymbol,
      toSymbol,
      fromAmount:    Number(amtRaw),
      source:        "lifi",
      executionType: "quote_only",
      quoteOnly: true,
      executionVerified: false,
      fromChain: fromToken.chain,
      toChain: toToken.chain,
    });
  } catch (err: any) {
    res.status(502).json({ error: "LI.FI API unavailable", detail: err?.message });
  }
});

// ── GET /api/lifi/chains ──────────────────────────────────────────────────────
router.get("/lifi/chains", async (_req, res) => {
  try {
    const chains = await getLifiChains();
    res.json({ chains, count: chains.length, source: "lifi" });
  } catch (err: any) {
    res.status(502).json({ error: "LI.FI API unavailable", detail: err?.message });
  }
});

// ── GET /api/lifi/tokens ──────────────────────────────────────────────────────
router.get("/lifi/tokens", async (req, res) => {
  const chain = String(req.query.chain ?? "eth").toLowerCase();
  try {
    const tokens = await getLifiTokensByChain(chain);
    res.json({ tokens, count: tokens.length, chain, source: "lifi" });
  } catch (err: any) {
    res.status(502).json({ error: "LI.FI API unavailable", detail: err?.message });
  }
});

// ── GET /api/lifi/status ──────────────────────────────────────────────────────
router.get("/lifi/status", async (req, res) => {
  const txHash      = String(req.query.txHash      ?? "");
  const fromChainId = parseInt(String(req.query.fromChainId ?? "1"), 10);

  if (!txHash || !txHash.startsWith("0x")) {
    res.status(400).json({ error: "txHash required (must start with 0x)" });
    return;
  }

  try {
    const status = await getLifiTxStatus(txHash, fromChainId);
    if (!status) {
      res.status(404).json({ error: "Transaction not found" });
      return;
    }
    res.json(status);
  } catch (err: any) {
    res.status(502).json({ error: "LI.FI API unavailable", detail: err?.message });
  }
});

// ── GET /api/lifi/supported ───────────────────────────────────────────────────
// Registry eligibility is not a live price, available bridge or executable swap.
// Exact source/destination chain identity must be resolved before quote discovery.
router.get("/lifi/supported", (req, res) => {
  const from = String(req.query.from ?? "").trim().toUpperCase();
  const to   = String(req.query.to ?? "").trim().toUpperCase();
  const fromChain = String(req.query.fromChain ?? "").trim() || undefined;
  const toChain = String(req.query.toChain ?? "").trim() || undefined;

  const fromInfo = from ? resolveLifiToken(from, fromChain) : null;
  const toInfo = to ? resolveLifiToken(to, toChain) : null;
  const distinctAssets = Boolean(fromInfo && toInfo &&
    (from !== to || fromInfo.chain !== toInfo.chain));
  const pairEligible = Boolean(fromInfo && toInfo && distinctAssets);

  res.setHeader("Cache-Control", "no-store");
  res.json({
    from: from || undefined,
    to: to || undefined,
    fromSupported: fromInfo !== null,
    toSupported: toInfo !== null,
    // Preserve the local fail-closed meaning. Registry eligibility is separate.
    pairSupported: false,
    assetsListed: fromInfo !== null && toInfo !== null,
    executableQuoteRequired: true,
    registryEligible: pairEligible,
    fromChain: fromInfo?.chain ?? null,
    toChain: toInfo?.chain ?? null,
    crossChain: fromInfo && toInfo ? fromInfo.chain !== toInfo.chain : null,
    executionVerified: false,
    state: pairEligible ? "quote_required" : "unavailable",
    knownCoins: Object.keys(TOKEN_REGISTRY).length,
    knownChains: Object.keys(LIFI_CHAINS).length,
    note: pairEligible
      ? "Registry match only. Request a fresh provider quote and verify wallet chain, fees, slippage and settlement before trading."
      : "Exact chain-specific asset identity unavailable or source and destination are identical. No trade is implied.",
  });
});

export default router;
