/**
 * BSV Intent Settlement Routes — OrahDEX
 *
 * Legacy BSV cross-chain intent API. Reads remain available for review;
 * new locks, claims, and automated refunds are paused because the old on-chain
 * script did not bind either spend path to the authorized key.
 *
 * ── Lifecycle ──────────────────────────────────────────────────────────────
 *
 *   POST   /api/bsv-intent           — Create intent → returns P2SH address
 *   GET    /api/bsv-intent           — List user's intents (query: ?userAddress=)
 *   GET    /api/bsv-intent/:id       — Get intent status + details
 *   POST   /api/bsv-intent/:id/fill  — Solver reports destination-chain payment
 *   POST   /api/bsv-intent/:id/refund — Request manual refund (watcher handles auto)
 *   DELETE /api/bsv-intent/:id       — Disabled; funding state cannot be assumed from DB alone
 *
 * ── Security ───────────────────────────────────────────────────────────────
 *
 *   • Public status responses never return the server secret, secret hash, or
 *     redeem script. Recovery requires a separately verified wallet-bound path.
 *   • A source-level feature gate blocks creation, cancellation, and spend-state changes.
 *   • Nonces are server-generated to guarantee freshness.
 */

import { Router } from "express";
import { randomUUID, randomBytes } from "node:crypto";
import { db } from "@workspace/db";
import { bsvIntentSessionsTable } from "@workspace/db/schema";
import { eq, and, desc } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import {
  buildIntentSettlement,
  buildIntentOpReturn,
  computeIntentHash,
  INTENT_MIN_SAT,
  INTENT_DEFAULT_LOCKTIME_BLOCKS,
  type IntentPayload,
} from "../lib/bsvIntentSettlement.js";
import { getBsvChainStatus } from "../lib/bsvChainMonitor.js";
import { requireWalletReadProof } from "../lib/walletReadAccess.js";

const router = Router();
const BSV_HTLC_INTENTS_ENABLED = false;

// ── Helpers ────────────────────────────────────────────────────────────────

function sanitize(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "Unknown error";
}

function safeIntent(row: typeof bsvIntentSessionsTable.$inferSelect) {
  return {
    id:                 row.id,
    intentHash:         row.intentHash,
    nonce:              row.nonce,
    userAddress:        row.userAddress,
    solverAddress:      row.solverAddress,
    tokenIn:            row.tokenIn,
    tokenOut:           row.tokenOut,
    amountInSat:        row.amountInSat,
    minAmountOut:       row.minAmountOut,
    destinationChain:   row.destinationChain,
    destinationAddress: row.destinationAddress,
    deadlineTs:         row.deadlineTs,
    deadlineBlocks:     row.deadlineBlocks,
    htlcAddress:        row.htlcAddress,
    fundingTxid:        row.fundingTxid,
    fundingVout:        row.fundingVout,
    fundingConfirmed:   row.fundingConfirmed,
    confirmations:      row.confirmations,
    solverPaymentTxid:  row.solverPaymentTxid,
    fillNote:           row.fillNote,
    claimTxid:          row.claimTxid,
    refundTxid:         row.refundTxid,
    auditTxid:          row.auditTxid,
    status:             row.status,
    createdAt:          row.createdAt,
    updatedAt:          row.updatedAt,
    expiresAt:          row.expiresAt,
  };
}

// ── POST /api/bsv-intent — create ─────────────────────────────────────────
router.post("/bsv-intent", async (req, res) => {
  if (!BSV_HTLC_INTENTS_ENABLED) {
    return res.status(503).json({
      error: "New BSV cross-chain locks are paused until both spend paths require the correct signatures and the funded transaction is verified. No lock was created.",
    });
  }
  try {
    const {
      userAddress,
      solverAddress = null,
      tokenOut,
      amountInSat,
      minAmountOut,
      destinationChain,
      destinationAddress,
      deadlineTs,
    } = req.body as {
      userAddress:        string;
      solverAddress?:     string | null;
      tokenOut:           string;
      amountInSat:        number;
      minAmountOut:       string;
      destinationChain:   string;
      destinationAddress: string;
      deadlineTs?:        number;
    };

    if (!userAddress || !tokenOut || !amountInSat || !minAmountOut || !destinationChain || !destinationAddress) {
      return res.status(400).json({ error: "Missing required fields: userAddress, tokenOut, amountInSat, minAmountOut, destinationChain, destinationAddress" });
    }
    if (typeof amountInSat !== "number" || amountInSat < INTENT_MIN_SAT) {
      return res.status(400).json({ error: `amountInSat must be a number ≥ ${INTENT_MIN_SAT} satoshis` });
    }
    if (isNaN(parseFloat(minAmountOut)) || parseFloat(minAmountOut) <= 0) {
      return res.status(400).json({ error: "minAmountOut must be a positive number string" });
    }

    let bsvChainHeight = 0;
    try {
      const chainStatus = await getBsvChainStatus();
      bsvChainHeight = chainStatus.blockHeight;
    } catch {
      logger.warn("bsvIntent: could not fetch chain height — using fallback deadline");
    }

    const now              = Math.floor(Date.now() / 1000);
    const resolvedDeadline = typeof deadlineTs === "number" && deadlineTs > now + 300
      ? deadlineTs
      : now + 48 * 60 * 60;  // default 48h

    const deadlineBlocks = bsvChainHeight > 0
      ? bsvChainHeight + INTENT_DEFAULT_LOCKTIME_BLOCKS
      : INTENT_DEFAULT_LOCKTIME_BLOCKS;

    const intentId = randomUUID();
    const nonce    = randomBytes(32).toString("hex");

    const intent: IntentPayload = {
      intentId,
      nonce,
      userAddress,
      solverAddress: solverAddress ?? null,
      tokenIn:       "BSV",
      tokenOut,
      amountInSat,
      minAmountOut,
      destinationChain,
      destinationAddress,
      deadlineTs:     resolvedDeadline,
      deadlineBlocks,
    };

    const settlement = buildIntentSettlement({ intent, deadlineBlocks });
    const opReturn   = buildIntentOpReturn(settlement, intent);

    await db.insert(bsvIntentSessionsTable).values({
      id:                 intentId,
      intentHash:         settlement.intentHash,
      nonce,
      userAddress,
      solverAddress:      solverAddress ?? null,
      tokenIn:            "BSV",
      tokenOut,
      amountInSat,
      minAmountOut,
      destinationChain,
      destinationAddress,
      deadlineTs:         resolvedDeadline,
      deadlineBlocks,
      secret:             settlement.secret,
      secretHash:         settlement.secretHash,
      redeemScript:       settlement.redeemScript,
      htlcAddress:        settlement.htlcAddress,
      status:             "PENDING_FUNDING",
      expiresAt:          new Date(resolvedDeadline * 1000),
    });

    logger.info({
      intentId,
      htlcAddress: settlement.htlcAddress,
      amountInSat,
      tokenOut,
      destinationChain,
    }, "bsvIntent: created");

    return res.status(201).json({
      intentId,
      intentHash:         settlement.intentHash,
      nonce,
      htlcAddress:        settlement.htlcAddress,
      redeemScript:       settlement.redeemScript,
      deadlineBlocks,
      deadlineTs:         resolvedDeadline,
      amountInSat,
      minAmountOut,
      tokenIn:            "BSV",
      tokenOut,
      destinationChain,
      destinationAddress,
      opReturnPreview:    opReturn,
      status:             "PENDING_FUNDING",
      instructions:       `Send exactly ${amountInSat} satoshis to ${settlement.htlcAddress} on BSV mainnet`,
    });
  } catch (err) {
    logger.error({ err }, "bsvIntent: create failed");
    return res.status(500).json({ error: sanitize(err) });
  }
});

// ── GET /api/bsv-intent — list ─────────────────────────────────────────────
router.get("/bsv-intent", async (req, res) => {
  try {
    const { userAddress, status, limit = "20" } = req.query as {
      userAddress?: string;
      status?:      string;
      limit?:       string;
    };

    if (!userAddress) {
      return res.status(400).json({ error: "Query param ?userAddress= is required" });
    }
    if (!requireWalletReadProof(req, res, userAddress, "portfolio")) return;

    const take = Math.min(parseInt(limit, 10) || 20, 100);
    const rows = await db
      .select()
      .from(bsvIntentSessionsTable)
      .where(
        status
          ? and(
              eq(bsvIntentSessionsTable.userAddress, userAddress),
              eq(bsvIntentSessionsTable.status, status),
            )
          : eq(bsvIntentSessionsTable.userAddress, userAddress),
      )
      .orderBy(desc(bsvIntentSessionsTable.createdAt))
      .limit(take);

    return res.json(rows.map(safeIntent));
  } catch (err) {
    logger.error({ err }, "bsvIntent: list failed");
    return res.status(500).json({ error: sanitize(err) });
  }
});

// ── GET /api/bsv-intent/:id — get ─────────────────────────────────────────
router.get("/bsv-intent/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const userAddress = req.query.userAddress as string | undefined;
    if (!userAddress) return res.status(400).json({ error: "Query param ?userAddress= is required" });
    if (!requireWalletReadProof(req, res, userAddress, "portfolio")) return;
    const rows = await db
      .select()
      .from(bsvIntentSessionsTable)
      .where(eq(bsvIntentSessionsTable.id, id));

    if (rows.length === 0 || rows[0]!.userAddress !== userAddress) return res.status(404).json({ error: "Intent not found" });
    return res.json(safeIntent(rows[0]!));
  } catch (err) {
    logger.error({ err }, "bsvIntent: get failed");
    return res.status(500).json({ error: sanitize(err) });
  }
});

// ── POST /api/bsv-intent/:id/fill — solver reports payment ────────────────
router.post("/bsv-intent/:id/fill", async (req, res) => {
  if (!BSV_HTLC_INTENTS_ENABLED) {
    return res.status(503).json({
      error: "BSV cross-chain claiming is paused pending authenticated claim signing. No intent status changed.",
    });
  }
  try {
    const { id } = req.params;
    const { solverPaymentTxid, solverAddress, fillNote } = req.body as {
      solverPaymentTxid: string;
      solverAddress:     string;
      fillNote?:         string;
    };

    if (!solverPaymentTxid || !solverAddress) {
      return res.status(400).json({ error: "solverPaymentTxid and solverAddress are required" });
    }

    const rows = await db
      .select()
      .from(bsvIntentSessionsTable)
      .where(eq(bsvIntentSessionsTable.id, id));

    if (rows.length === 0) return res.status(404).json({ error: "Intent not found" });
    const intent = rows[0]!;

    if (!["CONFIRMED", "FUNDED"].includes(intent.status)) {
      return res.status(409).json({
        error: `Cannot fill intent in status ${intent.status}. Must be FUNDED or CONFIRMED.`,
      });
    }

    if (intent.solverAddress && intent.solverAddress !== solverAddress) {
      return res.status(403).json({ error: "This intent is locked to a specific solver" });
    }

    if (Math.floor(Date.now() / 1000) > intent.deadlineTs) {
      return res.status(410).json({ error: "Intent has expired" });
    }

    await db
      .update(bsvIntentSessionsTable)
      .set({
        status:            "FILLED",
        solverAddress,
        solverPaymentTxid,
        fillNote:          fillNote ?? null,
        updatedAt:         new Date(),
      })
      .where(
        and(
          eq(bsvIntentSessionsTable.id, id),
          eq(bsvIntentSessionsTable.status, intent.status),
        ),
      );

    logger.info({ intentId: id, solverAddress, solverPaymentTxid }, "bsvIntent: filled by solver");
    return res.json({ status: "FILLED", message: "Intent filled. Relayer will claim BSV shortly." });
  } catch (err) {
    logger.error({ err }, "bsvIntent: fill failed");
    return res.status(500).json({ error: sanitize(err) });
  }
});

// ── POST /api/bsv-intent/:id/refund — manual refund request ───────────────
router.post("/bsv-intent/:id/refund", async (req, res) => {
  if (!BSV_HTLC_INTENTS_ENABLED) {
    return res.status(503).json({
      error: "Automated legacy BSV refunds are paused because the deployed script does not bind the refund spend to the depositor. No intent status changed.",
    });
  }
  try {
    const { id } = req.params;
    const rows = await db
      .select()
      .from(bsvIntentSessionsTable)
      .where(eq(bsvIntentSessionsTable.id, id));

    if (rows.length === 0) return res.status(404).json({ error: "Intent not found" });
    const intent = rows[0]!;

    const TERMINAL = new Set(["CLAIMED", "REFUNDED", "CANCELLED"]);
    if (TERMINAL.has(intent.status)) {
      return res.status(409).json({ error: `Intent already in terminal status: ${intent.status}` });
    }

    const now = Math.floor(Date.now() / 1000);
    if (now < intent.deadlineTs) {
      const remaining = intent.deadlineTs - now;
      return res.status(425).json({
        error: `Intent has not yet expired. Refund available in ${Math.ceil(remaining / 3600)} hour(s).`,
        deadlineTs:     intent.deadlineTs,
        remainingSecs:  remaining,
      });
    }

    if (!["EXPIRED", "FUNDED", "CONFIRMED", "PENDING_FUNDING"].includes(intent.status)) {
      return res.status(409).json({ error: `Cannot refund intent in status: ${intent.status}` });
    }

    await db
      .update(bsvIntentSessionsTable)
      .set({ status: "EXPIRED", updatedAt: new Date() })
      .where(
        and(
          eq(bsvIntentSessionsTable.id, id),
          eq(bsvIntentSessionsTable.status, intent.status),
        ),
      );

    logger.info({ intentId: id, userAddress: intent.userAddress }, "bsvIntent: manual refund requested");

    return res.json({
      status:        "EXPIRED",
      message:       "Intent marked expired. No refund is broadcast; verify the output and prepare recovery separately.",
      deadlineBlocks: intent.deadlineBlocks,
      htlcAddress:    intent.htlcAddress,
    });
  } catch (err) {
    logger.error({ err }, "bsvIntent: refund request failed");
    return res.status(500).json({ error: sanitize(err) });
  }
});

// ── DELETE /api/bsv-intent/:id — cancel before funding ────────────────────
router.delete("/bsv-intent/:id", async (req, res) => {
  if (!BSV_HTLC_INTENTS_ENABLED) {
    return res.status(503).json({
      error: "Legacy BSV intent cancellation is paused. Check the output on-chain before treating it as unfunded; no intent status changed.",
    });
  }
  try {
    const { id } = req.params;
    const { userAddress } = req.body as { userAddress: string };

    if (!userAddress) return res.status(400).json({ error: "userAddress required in request body" });

    const rows = await db
      .select()
      .from(bsvIntentSessionsTable)
      .where(eq(bsvIntentSessionsTable.id, id));

    if (rows.length === 0) return res.status(404).json({ error: "Intent not found" });
    const intent = rows[0]!;

    if (intent.userAddress !== userAddress) {
      return res.status(403).json({ error: "Not authorized to cancel this intent" });
    }
    if (intent.status !== "PENDING_FUNDING") {
      return res.status(409).json({ error: `Can only cancel PENDING_FUNDING intents; current status: ${intent.status}` });
    }

    await db
      .update(bsvIntentSessionsTable)
      .set({
        status:     "CANCELLED",
        terminalAt: new Date(),
        updatedAt:  new Date(),
      })
      .where(
        and(
          eq(bsvIntentSessionsTable.id, id),
          eq(bsvIntentSessionsTable.status, "PENDING_FUNDING"),
        ),
      );

    logger.info({ intentId: id, userAddress }, "bsvIntent: cancelled");
    return res.json({ status: "CANCELLED" });
  } catch (err) {
    logger.error({ err }, "bsvIntent: cancel failed");
    return res.status(500).json({ error: sanitize(err) });
  }
});

export default router;
