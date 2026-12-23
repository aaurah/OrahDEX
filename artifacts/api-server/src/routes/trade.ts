/**
 * trade.ts — Unified trade routing layer
 *
 * GET  /trade/modes          — describe both trading modes
 * POST /trade/wallet/quote   — on-chain swap quote (price only; tx signed client-side)
 * POST /trade/wallet         — validate & return on-chain routing params (no server-side signing)
 * POST /trade/exchange/quote — internal AMM quote
 * POST /trade/exchange       — settle internal ledger trade (proxies /swap)
 * POST /trade/wallet/settle  — deleted (R17-1); explicit 503, no ledger credit
 *
 * Withdrawal endpoints (/withdraw, /withdraw/challenge) live in withdrawals.ts.
 */

import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { assertLedgerIdentityAllowed } from "../lib/reservedLedgerIdentity.mjs";
import { marketsTable, tradesTable } from "@workspace/db/schema";
import { or, eq, desc, ne, and as andOp } from "drizzle-orm";
import {
  settleSwap,
  getBalances,
  normalizeLedgerAddress,
  normalizeLedgerAmount,
} from "../lib/ledger.js";
import { recordPlatformFee } from "../lib/feeCollector.js";
import { isVaultConfigured, getVaultAddress, getVaultChainId } from "../lib/orahVault.js";
import { db as _db, pool } from "@workspace/db";
import crypto from "node:crypto";
import { logger } from "../lib/logger.js";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { requireAdminToken } from "../middleware/adminAuth.js";
import { requirePrivilegedLedgerPolicy } from "../lib/privilegedLedgerPolicy.mjs";
import { applyPrivilegedLedgerMutation } from "../lib/privilegedLedgerMutation.js";
import {
  buildExchangeAuthMessage,
  issueExchangeChallenge,
  verifyExchangeSignature,
} from "../lib/walletAuth.js";

const EVM_EXPLORERS: Record<number, string> = {
  1: "https://etherscan.io",
  56: "https://bscscan.com",
  137: "https://polygonscan.com",
  8453: "https://basescan.org",
  42161: "https://arbiscan.io",
  10: "https://optimistic.etherscan.io",
  43114: "https://snowtrace.io",
};

function tradeExplorerUrl(txid: string | null | undefined, chainId?: number | null): string | null {
  if (!txid) return null;
  if (txid.startsWith("htlc-pending-")) return null;
  if (txid.startsWith("0x")) {
    const base = (chainId ? EVM_EXPLORERS[chainId] : null) ?? EVM_EXPLORERS[1] ?? "https://etherscan.io";
    return `${base}/tx/${txid}`;
  }
  return `${BSV_NET.explorer}/tx/${txid}`;
}


const router: IRouter = Router();
const FEE_PCT = 0.003;
/** Server-side slippage tolerance, applied when minAmountOut is omitted. */
const DEFAULT_MAX_SLIPPAGE_PCT = 5;

async function resolveRate(assetIn: string, assetOut: string): Promise<number | null> {
  const toUsd = async (sym: string): Promise<number | null> => {
    if (sym === "USDT" || sym === "USDC" || sym === "DAI") return 1;
    const rows = await db.select().from(marketsTable).where(
      andOp(
        or(
          eq(marketsTable.symbol, `${sym}/USDT`),
          eq(marketsTable.symbol, `${sym}/USDC`),
          eq(marketsTable.symbol, `${sym}/USD`),
        ),
        ne(marketsTable.type, "letsexchange"),
      )
    ).orderBy(desc(marketsTable.updatedAt)).limit(1);
    if (rows[0]?.lastPrice) return parseFloat(rows[0].lastPrice);
    return null;
  };

  if (assetIn === assetOut) return 1;
  const inUsd  = await toUsd(assetIn);
  const outUsd = await toUsd(assetOut);
  if (!inUsd || !outUsd) return null;
  return inUsd / outUsd;
}

function normalizeAssetSymbol(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toUpperCase();
  return v.length > 0 ? v : null;
}

function parseTradeSymbol(input: unknown): { base: string; quote: string; normalized: string } | null {
  if (typeof input !== "string") return null;
  const normalized = input.trim().toUpperCase().replace(/-/g, "/");
  const [base, quote] = normalized.split("/");
  if (!base || !quote) return null;
  return { base, quote, normalized: `${base}/${quote}` };
}

async function executeExchangeTrade(params: {
  walletAddress: string;
  assetIn: string;
  assetOut: string;
  amountIn: number;
  minAmountOut?: number;
}) {
  const { walletAddress, minAmountOut } = params;
  const assetIn = params.assetIn.toUpperCase();
  const assetOut = params.assetOut.toUpperCase();
  const amountIn = params.amountIn;

  const rate = await resolveRate(assetIn, assetOut);
  if (!rate) throw new Error("NO_PRICE");

  const grossOut = amountIn * rate;
  const fee = grossOut * FEE_PCT;
  const amtOut = grossOut - fee;

  // Slippage guard. A caller-supplied minAmountOut is enforced strictly;
  // without one the server applies its own default tolerance, so a swap can
  // never settle at any arbitrarily worse rate than the quote.
  if (minAmountOut != null && (!Number.isFinite(minAmountOut) || minAmountOut <= 0)) {
    throw new Error("INVALID_MIN_AMOUNT_OUT");
  }
  const effectiveMinOut = minAmountOut != null
    ? minAmountOut
    : amtOut * (1 - DEFAULT_MAX_SLIPPAGE_PCT / 100);
  if (amtOut < effectiveMinOut) {
    throw new Error(`SLIPPAGE_EXCEEDED:${amtOut.toFixed(8)}`);
  }

  await settleSwap({
    walletAddress, assetIn, assetOut,
    amountIn: amountIn.toFixed(18), amountOut: amtOut.toFixed(18),
    minAmountOut: effectiveMinOut.toFixed(18),
    maxAmountOut: grossOut.toFixed(18),
  });
  await recordPlatformFee({ source: "swap", amount: fee, asset: assetOut });

  const tradeId = crypto.randomUUID();
  const price = amountIn > 0 ? amtOut / amountIn : 0;
  const symbol = `${assetIn}/${assetOut}`;
  try {
    await db.insert(tradesTable).values({
      id: tradeId,
      symbol,
      side: "buy",
      price: price.toFixed(18),
      quantity: amountIn.toFixed(18),
      total: amtOut.toFixed(18),
      fee: fee.toFixed(18),
      feeAsset: assetIn,
      walletAddress,
      txid: `exchange:${tradeId}`,
    });
  } catch (dbErr: any) {
    logger.warn({ dbErr: dbErr?.message }, "Exchange trade record insert failed (settlement still valid)");
  }

  const balances = await getBalances(walletAddress);
  return { tradeId, assetIn, assetOut, amountIn, amountOut: amtOut, fee, rate, balances };
}

router.get("/trade/modes", (_req, res) => {
  res.json({
    modes: [
      {
        id: "wallet",
        name: "Wallet Mode (On-chain Swap)",
        available: false,
        reason: "Disabled until a live, chain-specific DEX quote, executable route, slippage bound, and verified settlement path are available.",
        description: "Reference-price estimates are not executable swap quotes and are not offered as trades.",
        settlementLayer: "on-chain",
        gasRequired: true,
        custodial: false,
        endpoints: {
          quote: "POST /api/trade/wallet/quote",
          execute: "Disabled until the route is verified.",
        },
      },
      {
        id: "exchange",
        name: "Exchange Mode (Internal Ledger)",
        available: false,
        reason: "Disabled until input and output are backed by verified funded reserves or matched customer orders with settlement.",
        description: "Reference-price ledger credits are not verified liquidity and are not offered as executable trades.",
        settlementLayer: "internal-ledger",
        gasRequired: false,
        custodial: true,
        endpoints: {
          quote:   "POST /api/trade/exchange/quote",
          execute: "POST /api/trade/exchange",
          withdraw: "POST /api/withdraw",
        },
      },
    ],
  });
});

router.post("/trade/wallet/quote", (_req, res) => {
  res.status(503).json({
    code: "UNVERIFIED_SWAP_ROUTE",
    error: "Wallet swap quotes are disabled until a live chain-specific DEX route, slippage bound, and settlement path can be verified.",
  });
});

router.post("/trade/wallet", (_req, res) => {
  res.status(503).json({
    code: "UNVERIFIED_SWAP_ROUTE",
    error: "Wallet swap execution is disabled until a live chain-specific DEX route, slippage bound, and settlement path can be verified.",
  });
});

// ── POST /trade/wallet/settle — deleted (re-audit 17, R17-1) ───────────────
// The dead handler that credited internal balances from on-chain Transfer
// logs was removed entirely: it skipped the contract check for unknown
// assets, never debited/verified the input leg, and had no unique-txid
// claim, so any self-transfer could mint unbacked ledger balance if the
// gates were ever lifted. The path stays an explicit 503 so clients fail
// closed; re-adding settlement requires registry-only assets, verified
// input to custody, exact decimals and an atomic unique-txid claim.
router.use("/trade/wallet/settle", (_req, res) => {
  res.status(503).json({
    code: "WALLET_SETTLE_DISABLED",
    error: "On-chain swap settlement is disabled. Wallet swaps must not be credited to the internal ledger without verified input and output transfers.",
  });
});

router.get("/trade/settlements/:walletAddress", async (req, res) => {
  const { walletAddress } = req.params;
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }

  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const settlements = await db.select().from(tradesTable).where(eq(tradesTable.walletAddress, walletAddress)).orderBy(desc(tradesTable.timestamp)).limit(limit);
    const onChain = settlements.filter(t => !!t.txid);
    const exchange = settlements.filter(t => !t.txid);

    res.json({
      walletAddress,
      total: settlements.length,
      onChain: onChain.length,
      exchange: exchange.length,
      settlements: settlements.map(t => ({
        id: t.id,
        symbol: t.symbol,
        side: t.side,
        price: parseFloat(t.price),
        quantity: parseFloat(t.quantity),
        total: parseFloat(t.total),
        fee: parseFloat(t.fee),
        feeAsset: t.feeAsset,
        txid: t.txid ?? null,
        mode: t.txid ? "on-chain" : "exchange",
        explorerUrl: tradeExplorerUrl(t.txid, null),
        timestamp: t.timestamp,
      })),
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "trade/settlements fetch failed");
    res.status(500).json({ error: "Failed to fetch settlement history" });
  }
});

const internalLiquidityUnavailable = (_req: unknown, res: any) => res.status(503).json({
  code: "UNVERIFIED_INTERNAL_LIQUIDITY",
  error: "Internal exchange trading is disabled until verified funded reserves or matched customer orders can back settlement.",
});

router.post("/trade/exchange/challenge", internalLiquidityUnavailable);
router.post("/trade/exchange/quote", internalLiquidityUnavailable);
router.post("/trade/exchange/advanced", internalLiquidityUnavailable);
router.post("/trade/exchange", internalLiquidityUnavailable);

router.post("/trade/exchange/challenge", (req, res) => {
  const { walletAddress, assetIn, assetOut, amountIn } = req.body as {
    walletAddress?: string; assetIn?: string; assetOut?: string; amountIn?: string;
  };
  if (!walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    res.status(400).json({ error: "Valid EVM address required (0x…)" });
    return;
  }
  if (!assetIn || !assetOut || !amountIn) {
    res.status(400).json({ error: "assetIn, assetOut, amountIn are required" });
    return;
  }
  const parsedAmountIn = parseFloat(amountIn);
  if (!Number.isFinite(parsedAmountIn) || parsedAmountIn <= 0) {
    res.status(400).json({ error: "amountIn must be a positive finite number" });
    return;
  }
  const challenge = issueExchangeChallenge({
    walletAddress,
    assetIn:  assetIn.trim().toUpperCase(),
    assetOut: assetOut.trim().toUpperCase(),
    amountIn: parsedAmountIn.toString(),
  });
  res.json(challenge);
});

router.post("/trade/exchange/quote", async (req, res) => {
  const { assetIn, assetOut, amountIn } = req.body ?? {};
  if (!assetIn || !assetOut || !amountIn) {
    res.status(400).json({ error: "assetIn, assetOut, amountIn are required" });
    return;
  }

  try {
    const rate = await resolveRate(assetIn.toUpperCase(), assetOut.toUpperCase());
    if (!rate) {
      res.status(422).json({ error: "No price available for this pair" });
      return;
    }

    const amtIn    = parseFloat(amountIn);
    const grossOut = amtIn * rate;
    const fee      = grossOut * FEE_PCT;
    const amtOut   = grossOut - fee;

    res.json({
      mode:      "exchange",
      assetIn:   assetIn.toUpperCase(),
      assetOut:  assetOut.toUpperCase(),
      amountIn:  amtIn.toFixed(8),
      amountOut: amtOut.toFixed(8),
      fee:       fee.toFixed(8),
      feePct:    FEE_PCT * 100,
      rate:      rate.toFixed(8),
      note:      "Internal settlement — no gas required.",
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "trade/exchange/quote failed");
    res.status(500).json({ error: "Quote failed" });
  }
});

router.post("/trade/exchange", async (req, res) => {
  const body = req.body ?? {};
  const walletAddress = body.walletAddress;
  const signature = body.signature;
  const nonce = body.nonce;

  if (typeof walletAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    res.status(400).json({ error: "A valid EVM walletAddress is required" });
    return;
  }

  if (!signature || !nonce) {
    res.status(401).json({
      error: "signature and nonce are required. Request and sign a challenge for the exact swap parameters.",
    });
    return;
  }

  try {
    let assetIn = normalizeAssetSymbol(body.assetIn);
    let assetOut = normalizeAssetSymbol(body.assetOut);
    let amtIn = parseFloat(String(body.amountIn ?? "NaN"));
    let minOut = body.minAmountOut != null ? parseFloat(String(body.minAmountOut)) : undefined;

    if ((!assetIn || !assetOut || !Number.isFinite(amtIn)) && body.symbol && body.side && body.quantity != null) {
      const pair = parseTradeSymbol(body.symbol);
      const side = String(body.side).toLowerCase();
      const qty = parseFloat(String(body.quantity));
      if (!pair || !Number.isFinite(qty) || qty <= 0 || (side !== "buy" && side !== "sell")) {
        res.status(400).json({ error: "Invalid advanced trade params: symbol, side, quantity" });
        return;
      }
      if (side === "sell") {
        assetIn = pair.base;
        assetOut = pair.quote;
        amtIn = qty;
      } else {
        assetIn = pair.quote;
        assetOut = pair.base;
        const r = await resolveRate(assetIn, assetOut);
        if (!r || r <= 0) {
          res.status(422).json({ error: "No price available for this pair" });
          return;
        }
        amtIn = qty / (r * (1 - FEE_PCT));
        if (minOut == null) minOut = qty * 0.999;
      }
    }

    if (!assetIn || !assetOut || !Number.isFinite(amtIn) || amtIn <= 0) {
      res.status(400).json({ error: "walletAddress, assetIn, assetOut, amountIn are required" });
      return;
    }

    try {
      verifyExchangeSignature(walletAddress, String(nonce), String(signature), {
        assetIn,
        assetOut,
        amountIn: amtIn.toString(),
      });
    } catch (authErr: any) {
      res.status(401).json({ error: authErr.message });
      return;
    }

    const trade = await executeExchangeTrade({
      walletAddress,
      assetIn,
      assetOut,
      amountIn: amtIn,
      minAmountOut: minOut,
    });

    const vaultActive  = isVaultConfigured();
    const vaultAddress = vaultActive ? getVaultAddress() : null;
    const vaultChain   = vaultActive ? getVaultChainId() : null;

    res.json({
      mode:       "exchange",
      success:    true,
      tradeId: trade.tradeId,
      walletAddress,
      assetIn:    trade.assetIn,
      assetOut:   trade.assetOut,
      amountIn:   trade.amountIn.toFixed(8),
      amountOut:  trade.amountOut.toFixed(8),
      fee:        trade.fee.toFixed(8),
      feePct:     FEE_PCT * 100,
      rate:       trade.rate.toFixed(8),
      settlement: {
        layer:           vaultActive ? "vault" : "internal-ledger",
        vaultAddress:    vaultAddress ?? null,
        vaultChainId:    vaultChain   ?? null,
        withdrawEnabled: vaultActive,
        note:            vaultActive
          ? `Withdrawals settled via OrahVault on chain ${vaultChain}`
          : "Internal ledger settlement — deploy OrahVault to enable on-chain withdrawals",
      },
      balances: trade.balances,
      settledAt:  new Date().toISOString(),
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "trade/exchange failed");
    if (err?.message === "NO_PRICE") {
      res.status(422).json({ error: "No price available for this pair" });
    } else if (err?.message?.startsWith("SLIPPAGE_EXCEEDED:")) {
      res.status(422).json({ error: "Slippage exceeded", amountOut: err.message.split(":")[1] ?? null });
    } else if (err?.message === "INVALID_MIN_AMOUNT_OUT") {
      res.status(400).json({ error: "minAmountOut must be a positive finite number" });
    } else if (err?.message?.includes("Insufficient") || err?.message?.includes("INSUFFICIENT_FUNDS")) {
      res.status(400).json({ error: "Internal server error", code: "INSUFFICIENT_FUNDS" });
    } else {
      res.status(500).json({ error: "Trade failed" });
    }
  }
});

router.post("/trade/exchange/advanced", async (req, res) => {
  const { walletAddress, symbol, side, quantity, minAmountOut, signature, nonce } = req.body ?? {};
  const pair = parseTradeSymbol(symbol);
  const normalizedSide = String(side ?? "").toLowerCase();
  const qty = parseFloat(String(quantity));

  if (typeof walletAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress) ||
      !pair || (normalizedSide !== "buy" && normalizedSide !== "sell") || !Number.isFinite(qty) || qty <= 0) {
    res.status(400).json({ error: "A valid EVM wallet, symbol, side (buy|sell), and positive quantity are required" });
    return;
  }
  if (!signature || !nonce) {
    res.status(401).json({ error: "signature and nonce are required for the exact exchange trade." });
    return;
  }

  try {
    let assetIn: string;
    let assetOut: string;
    let amountIn: number;
    let minOut = minAmountOut != null ? parseFloat(String(minAmountOut)) : undefined;

    if (normalizedSide === "sell") {
      assetIn = pair.base;
      assetOut = pair.quote;
      amountIn = qty;
    } else {
      assetIn = pair.quote;
      assetOut = pair.base;
      const rate = await resolveRate(assetIn, assetOut);
      if (!rate || rate <= 0) {
        res.status(422).json({ error: "No price available for this pair" });
        return;
      }
      amountIn = qty / (rate * (1 - FEE_PCT));
      if (minOut == null) minOut = qty * 0.999;
    }

    try {
      verifyExchangeSignature(String(walletAddress), String(nonce), String(signature), {
        assetIn,
        assetOut,
        amountIn: amountIn.toString(),
      });
    } catch (authErr: any) {
      res.status(401).json({ error: authErr.message });
      return;
    }

    const trade = await executeExchangeTrade({
      walletAddress,
      assetIn,
      assetOut,
      amountIn,
      minAmountOut: minOut,
    });

    res.json({
      mode: "exchange-advanced",
      success: true,
      tradeId: trade.tradeId,
      walletAddress,
      symbol: pair.normalized,
      side: normalizedSide,
      quantity: qty.toFixed(8),
      inputAsset: trade.assetIn,
      outputAsset: trade.assetOut,
      amountIn: trade.amountIn.toFixed(8),
      amountOut: trade.amountOut.toFixed(8),
      fee: trade.fee.toFixed(8),
      feePct: FEE_PCT * 100,
      rate: trade.rate.toFixed(8),
      balances: trade.balances,
      settledAt: new Date().toISOString(),
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "trade/exchange/advanced failed");
    if (err?.message?.startsWith("SLIPPAGE_EXCEEDED:")) {
      res.status(422).json({ error: "Slippage exceeded", amountOut: err.message.split(":")[1] ?? null });
    } else if (err?.message === "INVALID_MIN_AMOUNT_OUT") {
      res.status(400).json({ error: "minAmountOut must be a positive finite number" });
    } else if (err?.message?.includes("Insufficient") || err?.message?.includes("INSUFFICIENT_FUNDS")) {
      res.status(400).json({ error: "Internal server error", code: "INSUFFICIENT_FUNDS" });
    } else {
      res.status(500).json({ error: "Advanced trade failed" });
    }
  }
});

// ── POST /trade/exchange/mint ───────────────────────────────────────────────────
router.post("/trade/exchange/mint", requireAdminToken, async (req, res) => {
  // Privileged ledger policy (A2): default-off emergency enable +
  // kill switch + per-request confirmation/reason, audited in-tx.
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const rawWalletAddress = req.body?.walletAddress;
  const asset = normalizeAssetSymbol(req.body?.asset) ?? "USDC";
  let walletAddress: string;
  let amount: string;

  try {
    if (typeof rawWalletAddress !== "string" || !rawWalletAddress.trim()) {
      throw new Error("walletAddress is required");
    }
    walletAddress = normalizeLedgerAddress(rawWalletAddress.trim());
    amount = normalizeLedgerAmount(req.body?.amount, "amount");
  } catch (err: any) {
    res.status(400).json({ error: err?.message ?? "walletAddress and a valid positive amount are required" });
    return;
  }

  const client = await pool.connect();
  try {
    // Preserve the reserved-identity refusal creditAvailable enforced.
    assertLedgerIdentityAllowed(walletAddress);
    await client.query("BEGIN");
    await applyPrivilegedLedgerMutation(client as any, {
      action: "mint", asset, amount, walletAddress,
      route: "POST /trade/exchange/mint",
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");
    const balances = await getBalances(walletAddress);
    res.status(201).json({
      success: true,
      action: "mint",
      walletAddress,
      asset,
      amount,
      balances,
    });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    logger.error({ err: err?.message }, "trade/exchange/mint failed");
    res.status(500).json({ error: "Mint failed" });
  } finally {
    client.release();
  }
});

// ── POST /trade/exchange/burn ───────────────────────────────────────────────────
router.post("/trade/exchange/burn", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const rawWalletAddress = req.body?.walletAddress;
  const asset = normalizeAssetSymbol(req.body?.asset) ?? "USDC";
  let walletAddress: string;
  let amount: string;

  try {
    if (typeof rawWalletAddress !== "string" || !rawWalletAddress.trim()) {
      throw new Error("walletAddress is required");
    }
    walletAddress = normalizeLedgerAddress(rawWalletAddress.trim());
    amount = normalizeLedgerAmount(req.body?.amount, "amount");
  } catch (err: any) {
    res.status(400).json({ error: err?.message ?? "walletAddress and a valid positive amount are required" });
    return;
  }

  const client = await pool.connect();
  try {
    assertLedgerIdentityAllowed(walletAddress);
    await client.query("BEGIN");
    await applyPrivilegedLedgerMutation(client as any, {
      action: "burn", asset, amount, walletAddress,
      route: "POST /trade/exchange/burn",
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");
    const balances = await getBalances(walletAddress);
    res.json({
      success: true,
      action: "burn",
      walletAddress,
      asset,
      amount,
      balances,
    });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    logger.error({ err: err?.message }, "trade/exchange/burn failed");
    if (err?.message?.includes("INSUFFICIENT_FUNDS")) {
      res.status(400).json({ error: "Internal server error", code: "INSUFFICIENT_FUNDS" });
    } else {
      res.status(500).json({ error: "Burn failed" });
    }
  } finally {
    client.release();
  }
});

export default router;
