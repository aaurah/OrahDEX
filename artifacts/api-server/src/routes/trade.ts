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

import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { assertLedgerIdentityAllowed } from "../lib/reservedLedgerIdentity.mjs";
import { tradesTable } from "@workspace/db/schema";
import { eq, desc } from "drizzle-orm";
import {
  getBalances,
  normalizeLedgerAddress,
  normalizeLedgerAmount,
} from "../lib/ledger.js";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { requireAdminToken } from "../middleware/adminAuth.js";
import { requirePrivilegedLedgerPolicy } from "../lib/privilegedLedgerPolicy.mjs";
import { applyPrivilegedLedgerMutation } from "../lib/privilegedLedgerMutation.js";
import { requireWalletReadProof } from "../lib/walletReadAccess.js";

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

function normalizeAssetSymbol(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toUpperCase();
  return v.length > 0 ? v : null;
}

router.get("/trade/modes", (_req, res) => { void _req;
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
  void _req;
});

router.post("/trade/wallet", (_req, res) => {
  res.status(503).json({
    code: "UNVERIFIED_SWAP_ROUTE",
    error: "Wallet swap execution is disabled until a live chain-specific DEX route, slippage bound, and settlement path can be verified.",
  });
  void _req;
});

// ── POST /trade/wallet/settle — deleted (re-audit 17, R17-1) ───────────────
// The dead handler that credited internal balances from on-chain Transfer
// logs was removed entirely: it skipped the contract check for unknown
// assets, never debited/verified the input leg, and had no unique-txid
// claim, so any self-transfer could mint unbacked ledger balance if the
// gates were ever lifted. The path stays an explicit 503 so clients fail
// closed; re-adding settlement requires registry-only assets, verified
// input to custody, exact decimals and an atomic unique-txid claim.
router.use("/trade/wallet/settle", (_req, res) => { void _req;
  res.status(503).json({
    code: "WALLET_SETTLE_DISABLED",
    error: "On-chain swap settlement is disabled. Wallet swaps must not be credited to the internal ledger without verified input and output transfers.",
  });
});

router.get("/trade/settlements/:walletAddress", async (req, res) => {
  const { walletAddress } = req.params;
  if (!requireWalletReadProof(req, res, String(walletAddress ?? ""), "portfolio")) return;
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

const internalLiquidityUnavailable = (_req: unknown, res: Response) => { void _req; return res.status(503).json({
  code: "UNVERIFIED_INTERNAL_LIQUIDITY",
  error: "Internal exchange trading is disabled until verified funded reserves or matched customer orders can back settlement.",
}); };

router.post("/trade/exchange/challenge", internalLiquidityUnavailable);
router.post("/trade/exchange/quote", internalLiquidityUnavailable);
router.post("/trade/exchange/advanced", internalLiquidityUnavailable);
router.post("/trade/exchange", internalLiquidityUnavailable);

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
