import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { ordersTable } from "@workspace/db/schema";
import { and, eq, ne, asc, sql } from "drizzle-orm";
import type { Hex } from "viem";
import {
  prepareRetry, retryFunding, retryPreparationContext,
} from "../lib/evmOrderRetry.js";
import { reconcileSettlementProof } from "../lib/evmSettlementRecovery.js";
import { requireFinancialActionProof } from "../lib/financialActionAuth.js";
import { invalidateMarketOrderCaches } from "./markets.js";
import { orderExposureLock } from "../lib/orderExposureLock.js";

const router: IRouter = Router();
const addressPattern = /^0x[a-f\d]{40}$/i;
const hashPattern = /^0x[a-f\d]{64}$/i;

router.post("/orders/:id/retry-prepare", async (req, res) => {
  const walletAddress = String(req.body.walletAddress ?? "");
  if (!addressPattern.test(walletAddress)) {
    res.status(400).json({ error: "Connect the order's Ethereum wallet first." }); return;
  }
  try {
    const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, String(req.params.id))).limit(1);
    if (!order || order.walletAddress.toLowerCase() !== walletAddress.toLowerCase()) {
      res.status(404).json({ error: "Order not found for this wallet." }); return;
    }
    if (order.status !== "open" || order.isBot || order.isSynthetic) {
      res.status(409).json({ error: "Only an open, wallet-funded order can be retried." }); return;
    }
    if (!order.price) {
      res.status(409).json({ error: "Retry requires the existing order's verified limit price." }); return;
    }
    retryFunding(order.fundingRef);
    // Deliberately bounded. Synthetic depth and other chains cannot participate.
    const candidates = await db.select().from(ordersTable).where(and(
      eq(ordersTable.symbol, order.symbol), eq(ordersTable.status, "open"),
      eq(ordersTable.side, order.side === "buy" ? "sell" : "buy"),
      eq(ordersTable.chainId, 1), eq(ordersTable.isBot, false), eq(ordersTable.isSynthetic, false),
      ne(ordersTable.id, order.id),
      sql`lower(${ordersTable.walletAddress}) <> lower(${walletAddress})`,
      sql`${ordersTable.fundingRef} LIKE 'evm-order:1:%'`,
      order.side === "buy"
        ? sql`${ordersTable.price} <= ${order.price}`
        : sql`${ordersTable.price} >= ${order.price}`,
    )).orderBy(
      order.side === "buy" ? sql`${ordersTable.price} ASC` : sql`${ordersTable.price} DESC`,
      asc(ordersTable.createdAt),
    ).limit(5);
    let lastError = "No compatible wallet-funded counter-order is open.";
    const context = await retryPreparationContext();
    for (const counter of candidates) {
      try {
        const prepared = await prepareRetry(order, counter, walletAddress, context);
        res.setHeader("Cache-Control", "no-store");
        res.json(prepared); return;
      } catch (error: any) {
        lastError = String(error?.shortMessage ?? error?.message ?? "Settlement preparation failed.");
      }
    }
    res.status(409).json({ error: lastError, code: "NO_EXECUTABLE_MATCH" });
  } catch (error: any) {
    req.log.warn({ err: error?.shortMessage ?? error?.message }, "Could not prepare wallet settlement retry");
    res.status(409).json({ error: "Could not verify an executable match. No funds were moved." });
  }
});

// ER-R02: historical sync requires signed wallet ownership bound to
// this order + hash, then delegates to the SAME reconciliation used by
// receipt recovery/discovery (planRecoveredOrderUpdate inside
// reconcileSettlementProof): quarantine and foreign in-flight claims
// are excluded, replay preserves totals/status/links, and totals are
// exact-or-unknown. No weaker parallel state writer remains here.
// E05: historical proof must survive relayer revocation — authority is
// the confirmed event + signed ownership, not current relayer status.
router.post("/orders/:id/retry-sync", orderExposureLock, async (req, res) => {
  const walletAddress = String(req.body.walletAddress ?? "");
  const txHash = String(req.body.txHash ?? "");
  const orderId = String(req.params.id);
  if (!addressPattern.test(walletAddress) || !hashPattern.test(txHash)) {
    res.status(400).json({ error: "A wallet address and public settlement transaction hash are required." }); return;
  }
  if (!await requireFinancialActionProof(req, res, walletAddress, {
    action: "orders.retry-sync", orderId, txHash: txHash.toLowerCase(),
  })) return;
  try {
    let symbol: string | undefined;
    const reconciled = await reconcileSettlementProof(txHash as Hex, {
      discover: true, orderId, walletAddress,
      onReconciled: reconciledSymbol => { symbol = reconciledSymbol; },
    });
    if (!reconciled) {
      res.status(409).json({
        error: "Settlement sync is pending. Keep the hash and sync again; do not resend.",
        code: "SETTLEMENT_SYNC_PENDING",
      }); return;
    }
    if (symbol) invalidateMarketOrderCaches(symbol);
    res.json({ confirmed: true, txHash, symbol });
  } catch (error: any) {
    req.log.warn({ err: error?.shortMessage ?? error?.message }, "Wallet settlement proof not yet synchronized");
    res.status(409).json({
      error: String(error?.shortMessage ?? error?.message ?? "Settlement sync is pending. Keep the hash and sync again."),
      code: "SETTLEMENT_SYNC_PENDING",
    });
  }
});

export default router;
