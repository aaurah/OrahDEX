import { Router, type IRouter } from "express";
import { creditBalanceCanonical } from "../lib/canonicalCredit.js";
import { db, pool } from "@workspace/db";
import { assertLedgerIdentityAllowed } from "../lib/reservedLedgerIdentity.mjs";
import { withdrawalRequestsTable, platformSettingsTable } from "@workspace/db/schema";
import { eq, desc } from "drizzle-orm";
import crypto from "node:crypto";
import { requireAdminToken, getAdminSessionFromToken } from "../middleware/adminAuth.js";
import { canAdminSessionAccess, requiredAdminPermission } from "../middleware/adminPolicy.mjs";
import {
  isSupportedWithdrawalAssetNetwork,
  normalizeWithdrawalAmount,
  normalizeWithdrawalNetwork,
  processWithdrawal,
  verifyWithdrawalTxEvidence,
  dwMinConfirmations,
  EVM_USE_TESTNET,
} from "../lib/withdrawalProcessor.js";
import {
  lockAndDailyWithdrawalUsage,
  reserveWithdrawalAttempt,
  makeBroadcastGuard,
  markAttemptState,
  serverReconciliation,
  applyProcessResult,
} from "../lib/withdrawalAttempts.js";
import { formatUnits, parseUnits } from "../lib/money.js";
import { getEvmHotWalletAddress } from "../lib/exchangeHotWallet.js";
import { getOrCreateWallet, fetchWalletBalance, isBsvAddress } from "../lib/bsvWallet.js";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { createPublicClient, http } from "viem";
import {
  issueWithdrawChallenge,
  verifyWithdrawSignature,
  issueBsvWithdrawChallenge,
  verifyBsvWithdrawSignature,
  issueSolWithdrawChallenge,
  verifySolWithdrawSignature,
} from "../lib/walletAuth.js";
import { verifyWalletRequestProof } from "../lib/walletRequestAuth.js";
import { BoundedMap } from "../lib/boundedMap.js";
import { spotGateDecision } from "../lib/spotTradingFlags.mjs";
import {
  withdrawalEnvelopeDecision,
  withdrawableDecision,
  completionEvidenceDecision,
  uncertainRefundDecision,
} from "../lib/dwPolicy.mjs";

import { requirePrivilegedLedgerPolicy } from "../lib/privilegedLedgerPolicy.mjs";
import {
  applyPrivilegedLedgerMutation,
  insertPrivilegedTreasuryAudit,
  updatePrivilegedTreasuryAudit,
} from "../lib/privilegedLedgerMutation.js";

const router: IRouter = Router();

function isBsvSignableAddress(address: string): boolean {
  const p2pkhPrefix = BSV_NET.isTestnet ? /^[mn]/ : /^1/;
  return p2pkhPrefix.test(address) && isBsvAddress(address);
}

// ── Per-wallet withdrawal rate limiter (5 requests / 60 s) ───────────────────
const _withdrawRateMap = new BoundedMap<string, { count: number; resetAt: number }>(10_000);
const WITHDRAW_RATE_WINDOW_MS = 60_000;
const WITHDRAW_RATE_LIMIT = 5;

function checkWithdrawRateLimit(req: import("express").Request, res: import("express").Response, key: string): boolean {
  const now = Date.now();
  const rec = _withdrawRateMap.get(key) ?? { count: 0, resetAt: now + WITHDRAW_RATE_WINDOW_MS };
  if (now > rec.resetAt) {
    _withdrawRateMap.set(key, { count: 1, resetAt: now + WITHDRAW_RATE_WINDOW_MS });
    return true;
  }
  rec.count++;
  _withdrawRateMap.set(key, rec);
  if (rec.count > WITHDRAW_RATE_LIMIT) {
    res.status(429).json({ error: "Too many withdrawal requests. Please wait 60 seconds before trying again." });
    return false;
  }
  return true;
}

// ── POST /withdraw/challenge ───────────────────────────────────────────────────
// Returns a server-issued nonce that the wallet must sign before calling
// POST /withdrawals. The signed challenge proves the caller owns the wallet.
// Supports EVM (0x…), BSV (1…/3…), and Solana (base58) addresses.
router.post("/withdraw/challenge", (req, res) => {
  const { walletAddress, bsvAddress, asset, amount, network, recipient } = req.body as {
    walletAddress?: string;
    bsvAddress?: string;
    asset?: string;
    amount?: string;
    network?: string;
    recipient?: string;
  };
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (
    typeof asset !== "string" || !asset.trim() ||
    typeof amount !== "string" || !amount.trim() ||
    typeof network !== "string" || !network.trim() ||
    typeof recipient !== "string" || !recipient.trim()
  ) {
    res.status(400).json({
      error: "asset, amount, network and recipient are required to issue a withdrawal challenge",
    });
    return;
  }
  if (!isSupportedWithdrawalAssetNetwork(asset, network)) {
    res.status(400).json({ error: `Unsupported withdrawal asset/network combination: ${asset} on ${network}.` });
    return;
  }
  if (!normalizeWithdrawalAmount(asset, network, amount)) {
    res.status(400).json({ error: `Amount is invalid or exceeds ${asset} precision.` });
    return;
  }
  const fields = { account: walletAddress, asset, amount, network, recipient };
  if (/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    // The EVM account that owns the balance must sign its own challenge.
    // A separate BSV signer address is not bound to the EVM account, so it is
    // rejected until a verified server-side binding exists.
    if (bsvAddress) {
      res.status(400).json({
        error: "BSV signer withdrawals are disabled until the BSV address is bound to the EVM account. Sign with the EVM wallet that owns the balance.",
      });
      return;
    }
    res.json(issueWithdrawChallenge(walletAddress, fields));
  } else if (isBsvSignableAddress(walletAddress)) {
    res.json(issueBsvWithdrawChallenge(walletAddress, fields));
  } else if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress)) {
    res.json(issueSolWithdrawChallenge(walletAddress, fields));
  } else {
    res.status(400).json({ error: "Unsupported wallet address format. Supported: EVM (0x…), BSV (1…/3…), Solana (base58)." });
  }
});

// ── POST /withdrawals ─────────────────────────────────────────────────────────
// Creates a withdrawal request AND immediately deducts the amount from the
// user's available internal balance. If the balance is insufficient the
// request is rejected so the user cannot over-withdraw.
// EVM wallet callers (0x…) must supply a `signature` obtained via
// POST /withdraw/challenge to prove ownership of `walletAddress`.
// ── Recipient address validation ──────────────────────────────────────────────
router.post("/withdrawals", async (req, res) => {
  // Handler-level re-check of the Tranche 3B withdrawals flag (also covers
  // the POST /withdraw alias, which re-dispatches into this handler).
  const spotGate = spotGateDecision("withdrawals", process.env);
  if (!spotGate.allowed) {
    res.status(503).json({ error: spotGate.error, code: spotGate.code });
    return;
  }
  const { walletAddress, asset, amount, network, networkLabel, recipient, signature, bsvSignerAddress } = req.body;
  if (walletAddress && !checkWithdrawRateLimit(req, res, String(walletAddress).toLowerCase())) return;

  try { assertLedgerIdentityAllowed(String(walletAddress ?? "")); } catch { res.status(400).json({ error: "Unsupported or reserved wallet identity", code: "UNSUPPORTED_WALLET_FORMAT" }); return; }
  if (!walletAddress || !asset || typeof amount !== "string" || !amount.trim() || !network || !recipient) {
    res.status(400).json({ error: "Missing required fields: walletAddress, asset, amount, network, recipient" });
    return;
  }

  if (!isSupportedWithdrawalAssetNetwork(String(asset), String(network))) {
    res.status(400).json({
      error: `Unsupported withdrawal asset/network combination: ${String(asset)} on ${String(network)}.`,
    });
    return;
  }

  // Validate the recipient and server network against the exact supported route.
  const processorNetwork = normalizeWithdrawalNetwork(String(network));
  const normalizedAmount = normalizeWithdrawalAmount(String(asset), processorNetwork, amount);
  if (!normalizedAmount) {
    res.status(400).json({ error: `Amount is invalid or exceeds ${String(asset)} precision.` });
    return;
  }
  const isBsvTestNetwork = processorNetwork === "bsv-test";
  const isBsvNetwork = processorNetwork === "bsv" || isBsvTestNetwork;
  const isSolNetwork = processorNetwork === "sol";
  const isEvmNetwork = !isBsvNetwork && !isSolNetwork;
  if (isBsvTestNetwork !== BSV_NET.isTestnet && isBsvNetwork) {
    res.status(409).json({
      error: `This server is configured for ${BSV_NET.isTestnet ? "BSV testnet" : "BSV mainnet"} only. Select the matching wallet network.`,
    });
    return;
  }
  if (isEvmNetwork && !/^0x[0-9a-fA-F]{40}$/.test(recipient)) {
    res.status(400).json({
      error: `Invalid recipient address for ${network} network. Expected 0x-prefixed 20-byte EVM address (0x + 40 hex chars).`,
    });
    return;
  }
  if (isBsvNetwork && !isBsvAddress(recipient)) {
    res.status(400).json({
      error: "Invalid recipient address for BSV network. Expected a P2PKH (1…) or P2SH (3…) address.",
    });
    return;
  }
  if (isSolNetwork && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(recipient)) {
    res.status(400).json({
      error: "Invalid recipient address for Solana network.",
    });
    return;
  }

  // The old endpoint accepted a client-controlled fee but never charged it.
  // Do not trust or record client fee amounts; until a server-side fee schedule
  // is configured, withdrawals have a zero platform fee and debit exactly amount.

  // The signed challenge must name the account and the exact asset, amount, network and recipient.
  const signedFields = {
    account: String(walletAddress),
    asset: String(asset), amount, network: String(network), recipient: String(recipient),
  };

  // Require wallet ownership proof for all external wallet types.
  if (walletAddress.startsWith("0x")) {
    // EVM wallet. The EVM account that owns the balance must sign its own
    // challenge. A supplied BSV signer address is not bound to this account
    // and must never authorize a debit of the EVM account's balance.
    if (bsvSignerAddress) {
      res.status(400).json({
        error: "BSV signer withdrawals are disabled until the BSV address is bound to the EVM account. Sign with the EVM wallet that owns the balance.",
      });
      return;
    }
    if (!signature) {
      res.status(401).json({
        error: "signature is required for EVM wallet withdrawals. " +
               "Request a challenge via POST /withdraw/challenge, sign it with your wallet, " +
               "and include the signature in this request.",
      });
      return;
    }
    try {
      verifyWithdrawSignature(walletAddress, signature, signedFields);
    } catch (authErr: any) {
      res.status(401).json({ error: authErr.message });
      return;
    }
  } else if (isBsvSignableAddress(walletAddress)) {
    // BSV P2PKH / P2SH wallet
    if (!signature) {
      res.status(401).json({
        error: "signature is required for BSV wallet withdrawals. " +
               "Request a challenge via POST /withdraw/challenge, sign it with your BSV wallet, " +
               "and include the base64 signature in this request.",
      });
      return;
    }
    try {
      verifyBsvWithdrawSignature(walletAddress, signature, signedFields);
    } catch (authErr: any) {
      res.status(401).json({ error: authErr.message });
      return;
    }
  } else if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress)) {
    // Solana base58 public key
    if (!signature) {
      res.status(401).json({
        error: "signature is required for Solana wallet withdrawals. " +
               "Request a challenge via POST /withdraw/challenge, sign it with your Solana wallet, " +
               "and include the signature in this request.",
      });
      return;
    }
    try {
      verifySolWithdrawSignature(walletAddress, signature, signedFields);
    } catch (authErr: any) {
      res.status(401).json({ error: authErr.message });
      return;
    }
  } else {
    res.status(400).json({
      error: "Unsupported wallet address format. Supported: EVM (0x…), BSV (1…/3…), Solana (base58).",
    });
    return;
  }

  const id = crypto.randomUUID();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // DW-11: caps/allowlist envelope with atomic daily reservation.
    const usage = await lockAndDailyWithdrawalUsage(client, String(walletAddress), String(asset));
    const envelope = withdrawalEnvelopeDecision(
      { walletAddress: String(walletAddress), amount: normalizedAmount.amount, ...usage },
      process.env,
    );
    if (!envelope.allowed) {
      await client.query("ROLLBACK");
      res.status(403).json({ error: envelope.error, code: envelope.code });
      return;
    }

    // Check current available balance (lock the row for the transaction)
    const { rows: balRows } = await client.query<{ available: string; seeded: string; wallet_address: string }>(
      `SELECT available, seeded, wallet_address FROM user_balances
       WHERE LOWER(wallet_address) = LOWER($1) AND asset_symbol = $2
       FOR UPDATE`,
      [walletAddress, asset],
    );
    if (balRows.length > 1) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: "Duplicate balance rows for this wallet; contact support.", code: "DUPLICATE_BALANCE_ROWS" });
      return;
    }

    const availableRaw = parseUnits(balRows[0]?.available ?? "0", 18);
    // `seeded` is platform-owned liquidity — users may trade with it but cannot withdraw it.
    // Only admin withdrawals bypass this check.
    const seededRaw = parseUnits(balRows[0]?.seeded ?? "0", 18);
    const withdrawableRaw = availableRaw > seededRaw ? availableRaw - seededRaw : 0n;
    const withdrawableText = formatUnits(withdrawableRaw, 18);

    if (withdrawableRaw < normalizedAmount.ledgerRaw) {
      await client.query("ROLLBACK");
      res.status(400).json({
        error: withdrawableRaw <= 0n
          ? `Your ${asset} balance is platform liquidity and cannot be withdrawn. Deposit real ${asset} to withdraw.`
          : `Insufficient withdrawable balance. You can withdraw up to ${withdrawableText} ${asset} (your deposited/earned balance).`,
      });
      return;
    }

    // Deduct from available immediately so the balance reflects the pending withdrawal
    await client.query(
      `UPDATE user_balances
       SET available = available - $1, updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [normalizedAmount.ledgerAmount, balRows[0]!.wallet_address, asset],
    );

    // Record the withdrawal request (using same client so it's in the same transaction)
    await client.query(
      `INSERT INTO withdrawal_requests
         (id, wallet_address, asset, amount, network, network_label, recipient, fee, status, created_at, attempt_journal_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'processing', now(), 1)`,
        [id, walletAddress, asset, normalizedAmount.amount, processorNetwork, networkLabel ?? network, recipient, "0"],
    );
    // DW-R02/R04: journal + daily reservation in the claim transaction,
    // before any signing.
    const attemptId = await reserveWithdrawalAttempt(client, {
      withdrawalId: id, walletAddress: String(walletAddress),
      asset: String(asset), amount: normalizedAmount.amount,
    });

    await client.query("COMMIT");

    req.log.info({ id, walletAddress, asset, amount: normalizedAmount.amount, network, recipient }, "withdrawals: request created and balance deducted");

    // ── Attempt immediate on-chain processing ─────────────────────────────────
    // Marked processing before this asynchronous send so an admin retry cannot
    // race the first broadcast. Ambiguous failures stay processing for chain
    // reconciliation; never refund when a send may already have reached a node.
    setImmediate(async () => {
      try {
        const result = await processWithdrawal({
          asset,
          amount: normalizedAmount.amount,
          network: processorNetwork,
          recipient,
          guard: makeBroadcastGuard(pool as any, attemptId),
        });
        const applied = await applyProcessResult(pool as any, {
          id, attemptId,
          row: { network: processorNetwork, asset: String(asset), amount: normalizedAmount.amount, recipient: String(recipient) },
          result, minConfirmations: dwMinConfirmations(processorNetwork),
        });
        req.log.info({ id, status: applied.status, txid: result.txid }, "withdrawals: auto-process attempt applied");
      } catch (autoErr: any) {
        const note = `Auto-process outcome is uncertain; verify the chain before retrying or refunding. ${(autoErr?.message ?? "unknown").slice(0, 200)}`;
        await pool.query(
          `UPDATE withdrawal_requests SET status = 'processing', note = $1
           WHERE id = $2 AND status = 'processing'`,
          [note, id],
        ).catch((persistErr: any) => {
          req.log.error({ persistErr, autoErr, id }, "withdrawals: failed to persist uncertain send state");
        });
        await markAttemptState(pool as any, attemptId, "broadcasting").catch(() => {});
        req.log.error({ autoErr, id }, "withdrawals: automatic send outcome uncertain; balance remains reserved");
      }
    });

    res.status(201).json({
      id,
      status: "processing",
      message: "Withdrawal submitted — processing on-chain now. Check withdrawal history for live status.",
      walletAddress,
      asset,
      amount: Number(normalizedAmount.amount),
      amountExact: normalizedAmount.amount,
      network: processorNetwork,
      recipient,
      createdAt: new Date().toISOString(),
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    req.log.error({ err }, "withdrawals: failed to create request");
    res.status(500).json({ error: "Failed to record withdrawal request" });
  } finally {
    client.release();
  }
});

// Alias: POST /withdraw → same handler as POST /withdrawals
// Kept for backward compatibility with clients that call /api/withdraw (without the "s").
// Uses the Express Router's internal dispatch to re-route the request.
router.post("/withdraw", (req, res, next) => {
  req.url = "/withdrawals";
  (router as any).handle(req, res, next);
});

// ── GET /admin/withdrawals ────────────────────────────────────────────────────
router.get("/admin/withdrawals", requireAdminToken, async (req, res) => {
  try {
    // Honor ?status=pending  or  ?status=pending,cancelled,failed  to filter rows.
    // Without it we return every row (legacy behavior).
    const statusParam = (req.query.status as string | undefined)?.trim();
    const allowed = ["pending", "processing", "completed", "cancelled", "failed"];
    const statuses = statusParam
      ? statusParam.split(",").map(s => s.trim().toLowerCase()).filter(s => allowed.includes(s))
      : [];

    const { rows } = statuses.length
      ? await pool.query<any>(
          `SELECT * FROM withdrawal_requests WHERE status = ANY($1) ORDER BY created_at DESC LIMIT 500`,
          [statuses],
        )
      : await pool.query<any>(
          `SELECT * FROM withdrawal_requests ORDER BY created_at DESC LIMIT 500`,
        );

    res.json(rows.map((r: any) => ({
      id:           r.id,
      walletAddress: r.wallet_address,
      asset:        r.asset,
      amount:       parseFloat(r.amount),
      amountExact:  String(r.amount),
      network:      r.network,
      networkLabel: r.network_label,
      recipient:    r.recipient,
      fee:          r.fee,
      status:       r.status,
      txid:         r.txid,
      note:         r.note,
      arcTxid:      r.arc_txid,
      arcStatus:    r.arc_status,
      createdAt:    r.created_at,
      processedAt:  r.processed_at,
    })));
  } catch (err) {
    req.log.error({ err }, "admin/withdrawals: failed to fetch all");
    res.status(500).json({ error: "Failed to fetch withdrawal requests" });
  }
});

// ── POST /admin/withdrawals/:id/retry ─────────────────────────────────────────
// Re-attempt processing for a single withdrawal. Works for rows in 'pending',
// 'cancelled', or 'failed'. If the row was previously cancelled (and balance
// already refunded) the user balance is re-deducted before re-attempting so the
// books stay correct.
router.post("/admin/withdrawals/:id/retry", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  // Processing a payout is gated by the same withdrawals flag; cancelling
  // (refund) via the status route deliberately stays reachable.
  const spotGate = spotGateDecision("withdrawals", process.env);
  if (!spotGate.allowed) {
    res.status(503).json({ error: spotGate.error, code: spotGate.code });
    return;
  }
  const id = String(req.params.id ?? "");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{
      id: string; wallet_address: string; asset: string; amount: string;
      network: string; recipient: string; status: string; txid: string | null;
    }>(
      `SELECT id, wallet_address, asset, amount, network, recipient, status, txid
         FROM withdrawal_requests WHERE id = $1 FOR UPDATE`,
      [id],
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Withdrawal request not found" });
      return;
    }
    const wr = rows[0];
    if (wr.status === "completed") {
      await client.query("ROLLBACK");
      res.status(400).json({ error: "This withdrawal is already completed." });
      return;
    }
    if (wr.status === "processing" || wr.txid) {
      await client.query("ROLLBACK");
      res.status(409).json({
        error: "This withdrawal may already have been broadcast. Reconcile its transaction on-chain before retrying.",
        txid: wr.txid,
      });
      return;
    }
    if (!["pending", "cancelled", "failed"].includes(wr.status)) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: `Cannot retry a withdrawal in status '${wr.status}'.` });
      return;
    }

    const normalizedAmount = normalizeWithdrawalAmount(wr.asset, wr.network, wr.amount);
    if (!normalizedAmount) {
      await client.query("ROLLBACK");
      res.status(409).json({
        error: "This withdrawal amount is invalid for its asset/network precision and cannot be retried automatically.",
      });
      return;
    }

    // DW-R04: EVERY attempt (pending/failed/cancelled alike) reserves
    // against the CURRENT day's envelope atomically under the advisory
    // locks — a row created on an earlier day no longer escapes today's
    // caps, and allowlist/cap changes apply to retries too.
    const usage = await lockAndDailyWithdrawalUsage(client, wr.wallet_address, wr.asset);
    const envelope = withdrawalEnvelopeDecision(
      { walletAddress: wr.wallet_address, amount: normalizedAmount.amount, ...usage },
      process.env,
    );
    if (!envelope.allowed) {
      await client.query("ROLLBACK");
      res.status(403).json({ error: envelope.error, code: envelope.code });
      return;
    }
    // If the row was cancelled, the user's balance was refunded earlier — we
    // need to re-debit before re-trying so we don't pay them twice.
    if (wr.status === "cancelled") {
      const { rows: balRows } = await client.query<{ available: string; seeded: string; wallet_address: string }>(
        `SELECT available, seeded, wallet_address FROM user_balances
          WHERE LOWER(wallet_address) = LOWER($1) AND asset_symbol = $2 FOR UPDATE`,
        [wr.wallet_address, wr.asset],
      );
      const withdrawable = withdrawableDecision({ rows: balRows, amount: normalizedAmount.ledgerAmount });
      if (!withdrawable.allowed) {
        await client.query("ROLLBACK");
        res.status(withdrawable.code === "DUPLICATE_BALANCE_ROWS" ? 409 : 400)
          .json({ error: withdrawable.error, code: withdrawable.code });
        return;
      }
      await client.query(
        `UPDATE user_balances SET available = available - $1, updated_at = now()
          WHERE wallet_address = $2 AND asset_symbol = $3`,
        [normalizedAmount.ledgerAmount, balRows[0]!.wallet_address, wr.asset],
      );
    }

    await client.query(
      `UPDATE withdrawal_requests
          SET status = 'processing', note = 'Manual retry by admin',
              attempt_journal_version = 1
        WHERE id = $1`,
      [id],
    );
    const attemptId = await reserveWithdrawalAttempt(client, {
      withdrawalId: id, walletAddress: wr.wallet_address,
      asset: wr.asset, amount: normalizedAmount.amount,
    });
    // Audit authorisation in the same transaction as the claim, before
    // any broadcast: if this insert fails the retry rolls back.
    const treasuryAuditId = await insertPrivilegedTreasuryAudit(client as any, {
      route: "POST /admin/withdrawals/:id/retry", asset: wr.asset,
      amount: normalizedAmount.amount, destination: wr.recipient,
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");

    // Fire the on-chain attempt asynchronously and respond fast.
    setImmediate(async () => {
      try {
        const result = await processWithdrawal({
          asset: wr.asset, amount: normalizedAmount.amount,
          network: wr.network, recipient: wr.recipient,
          guard: makeBroadcastGuard(pool as any, attemptId),
        });
        const applied = await applyProcessResult(pool as any, {
          id, attemptId,
          row: { network: wr.network, asset: wr.asset, amount: normalizedAmount.amount, recipient: wr.recipient },
          result, minConfirmations: dwMinConfirmations(wr.network),
          completedNote: result.explorer ?? "Manual retry completed with confirmed evidence",
        });
        await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, {
          status: applied.status === "completed" ? "completed"
            : applied.status === "processing" ? "uncertain" : "failed",
          txid: result.txid ?? null, detail: `single retry ${applied.status}`,
        }).catch(() => {});
      } catch (err: any) {
        await pool.query(
          `UPDATE withdrawal_requests SET status = 'processing', note = $1
           WHERE id = $2 AND status = 'processing'`,
          [`Retry outcome is uncertain; verify the chain before retrying or refunding. ${(err?.message ?? err).toString().slice(0, 200)}`, id],
        ).catch(() => {});
        await markAttemptState(pool as any, attemptId, "broadcasting").catch(() => {});
        await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "uncertain", detail: "single retry outcome uncertain" }).catch(() => {});
        req.log.error({ err, id }, "withdrawals: retry outcome uncertain; balance remains reserved");
      }
    });

    req.log.info({ id, prevStatus: wr.status }, "withdrawals: retry initiated");
    res.json({ id, status: "processing", message: "Retry initiated. Refresh in a few seconds." });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    req.log.error({ err: err?.message, id }, "withdrawals: retry failed");
    res.status(500).json({ error: "Retry failed. Check server logs for details." });
  } finally {
    client.release();
  }
});

// ── GET /admin/hot-wallet-status ──────────────────────────────────────────────
// Returns the system's EVM and BSV hot wallet addresses plus their current
// on-chain native balance per chain. Read-only — no keys exposed.
router.get("/admin/hot-wallet-status", requireAdminToken, async (req, res) => {
  try {
    const evmAddress = await getEvmHotWalletAddress();

    // Probe each chain's native balance in parallel. We hard-code the list here
    // because EVM_REGISTRY isn't exported; this matches the chains the app uses.
    const CHAINS = [
      { key: "ETH",     id: 1,        name: "Ethereum",         rpc: process.env.ETH_RPC_URL      ?? "https://ethereum.publicnode.com",       symbol: "ETH" },
      { key: "SEPOLIA", id: 11155111, name: "Sepolia (testnet)",rpc: process.env.SEPOLIA_RPC_URL  ?? "https://ethereum-sepolia.publicnode.com", symbol: "ETH" },
      { key: "BASE",    id: 8453,     name: "Base",             rpc: process.env.BASE_RPC_URL     ?? "https://base.publicnode.com",           symbol: "ETH" },
      { key: "ARB",     id: 42161,    name: "Arbitrum",         rpc: process.env.ARB_RPC_URL      ?? "https://arbitrum-one.publicnode.com",   symbol: "ETH" },
      { key: "OP",      id: 10,       name: "Optimism",         rpc: process.env.OP_RPC_URL       ?? "https://optimism.publicnode.com",       symbol: "ETH" },
      { key: "BNB",     id: 56,       name: "BNB Chain",        rpc: process.env.BSC_RPC_URL      ?? "https://bsc.publicnode.com",            symbol: "BNB" },
      { key: "MATIC",   id: 137,      name: "Polygon",          rpc: process.env.POLYGON_RPC_URL  ?? "https://polygon.publicnode.com",        symbol: "MATIC" },
    ];

    const evmBalances = await Promise.all(CHAINS.map(async c => {
      try {
        const client = createPublicClient({ transport: http(c.rpc) });
        const wei    = await client.getBalance({ address: evmAddress as `0x${string}` });
        return { ...c, balance: Number(wei) / 1e18, error: null as string | null };
      } catch (err: any) {
        return { ...c, balance: 0, error: err?.message ?? "RPC error" };
      }
    }));

    // BSV hot wallet
    let bsvAddress = "", bsvBalance = 0, bsvError: string | null = null;
    try {
      const w   = await getOrCreateWallet();
      const bal = await fetchWalletBalance(w.address);
      bsvAddress = w.address;
      bsvBalance = bal.totalSatoshis / 1e8;
    } catch (err: any) {
      bsvError = err?.message ?? "BSV RPC error";
    }

    res.json({
      evmAddress,
      testnetMode: EVM_USE_TESTNET,
      chains: evmBalances,
      bsv: { address: bsvAddress, balance: bsvBalance, error: bsvError },
    });
  } catch (err: any) {
    req.log.error({ err: err?.message }, "admin/hot-wallet-status: failed");
    res.status(500).json({ error: "Failed to fetch hot wallet status" });
  }
});

// ── PATCH /withdrawals/:id  (alias: /admin/withdrawals/:id/status) ───────────
// Admin action: 'cancelled' (refunds), 'processing', or 'completed'.
// DW-R01/R02: caller-supplied `evidence`/`reconciliation` are IGNORED.
// Completion requires evidence the SERVER fetches and verifies itself
// (verifyWithdrawalTxEvidence) plus the txid unique index; refunding a
// processing row requires server reconciliation against the attempt
// journal. The /admin/.../status alias is what the admin LedgerManager
// UI calls — keep both in sync.
router.patch(["/withdrawals/:id", "/admin/withdrawals/:id/status"], requireAdminToken, async (req, res) => {
  const id = String(req.params.id ?? "");
  const { status, txid, note } = req.body as {
    status: string;
    txid?: string;
    note?: string;
  };

  if (status === "processing" || status === "completed") {
    const gate = spotGateDecision("withdrawals", process.env);
    if (!gate.allowed) { res.status(503).json(gate); return; }
  }
  const VALID = ["cancelled", "processing", "completed"];
  if (!VALID.includes(status)) {
    res.status(400).json({ error: `status must be one of: ${VALID.join(", ")}` });
    return;
  }

  type Row = {
    id: string; wallet_address: string; asset: string; amount: string;
    network: string; recipient: string;
    status: string; txid: string | null; note: string | null;
    attempt_journal_version: number;
  };
  const SELECT_ROW =
    `SELECT id, wallet_address, asset, amount, network, recipient, status, txid, note,
            attempt_journal_version
       FROM withdrawal_requests WHERE id = $1`;

  // DW-R01: verify on-chain BEFORE taking the row lock (no RPC under lock).
  let serverEvidence: Awaited<ReturnType<typeof verifyWithdrawalTxEvidence>>["evidence"] = null;
  let finalTxid = "";
  if (status === "completed") {
    const { rows: preRows } = await pool.query<Row>(SELECT_ROW, [id]);
    const pre = preRows[0];
    if (!pre) { res.status(404).json({ error: "Withdrawal request not found" }); return; }
    if (pre.status === "completed" || pre.status === "cancelled") {
      res.status(400).json({ error: `Cannot change a ${pre.status} request` }); return;
    }
    finalTxid = String(txid ?? pre.txid ?? "").trim();
    if (!finalTxid) {
      res.status(409).json({ error: "A transaction ID is required before marking a withdrawal completed.", code: "DW_TXID_REQUIRED" });
      return;
    }
    if (pre.txid && pre.txid.toLowerCase() !== finalTxid.toLowerCase()) {
      res.status(409).json({
        error: "Supplied txid does not match the txid already recorded for this withdrawal; reconcile the recorded transaction instead.",
        code: "DW_TXID_MISMATCH", txid: pre.txid,
      });
      return;
    }
    const verified = await verifyWithdrawalTxEvidence({
      asset: pre.asset, amount: String(pre.amount), network: pre.network,
      recipient: pre.recipient, txid: finalTxid,
    });
    if (!verified.evidence) {
      res.status(409).json({
        error: `Server could not verify this transaction as the confirmed payout for this withdrawal: ${verified.reason}.`,
        code: "DW_EVIDENCE_REQUIRED",
      });
      return;
    }
    serverEvidence = verified.evidence;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<Row>(`${SELECT_ROW} FOR UPDATE`, [id]);
    if (!rows.length) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Withdrawal request not found" });
      return;
    }
    const wr = rows[0];

    if (wr.status === status) {
      await client.query("ROLLBACK");
      res.status(400).json({ error: `Request is already ${status}` });
      return;
    }
    if (wr.status === "completed" || wr.status === "cancelled") {
      await client.query("ROLLBACK");
      res.status(400).json({ error: `Cannot change a ${wr.status} request` });
      return;
    }

    if (status === "completed") {
      // Row may have changed while evidence was fetched; re-bind under lock.
      if (wr.txid && wr.txid.toLowerCase() !== finalTxid.toLowerCase()) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Recorded txid changed during verification; retry completion.", code: "DW_TXID_MISMATCH", txid: wr.txid });
        return;
      }
      const { rows: usedRows } = await client.query(
        `SELECT 1 FROM withdrawal_requests
          WHERE lower(txid) = lower($1) AND id <> $2 LIMIT 1`,
        [finalTxid, id],
      );
      const decision = completionEvidenceDecision({
        row: wr, txid: finalTxid, evidence: serverEvidence,
        txidAlreadyUsed: usedRows.length > 0,
        minConfirmations: dwMinConfirmations(wr.network),
      });
      if (!decision.allowed) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: decision.error, code: decision.code });
        return;
      }
    }

    if (status === "cancelled") {
      // DW-R02: server reconciliation from the attempt journal only.
      const reconciliation = await serverReconciliation(client, wr);
      const states = reconciliation.attemptStates as string[];
      if (states.some((st) => st === "broadcasting" || st === "broadcast" || st === "confirmed")) {
        await client.query("ROLLBACK");
        res.status(409).json({
          error: "An attempt for this withdrawal reached transmission. Verify its on-chain result before refunding.",
          code: "DW_TXID_PRESENT", txid: wr.txid,
        });
        return;
      }
      const decision = uncertainRefundDecision({ row: wr, reconciliation });
      if (!decision.allowed) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: decision.error, code: decision.code, txid: wr.txid });
        return;
      }
      if (wr.status === "processing" && states.includes("reserved")) {
        await client.query("ROLLBACK");
        res.status(409).json({
          error: "The withdrawal attempt is still reserved/in flight. Wait for it to finish before considering a refund.",
          code: "DW_RECONCILIATION_REQUIRED",
        });
        return;
      }
    }

    if (status === "cancelled") {
      await creditBalanceCanonical(client, wr.wallet_address, wr.asset, String(wr.amount));
    }

    try {
      await client.query(
        `UPDATE withdrawal_requests
         SET status = $1::varchar,
             txid = CASE WHEN $1::varchar = 'completed' THEN $2::varchar ELSE txid END,
             note = COALESCE($3::text, note),
             processed_at = CASE WHEN $1::varchar IN ('completed','cancelled') THEN now() ELSE processed_at END
         WHERE id = $4::varchar`,
        [status, finalTxid || null, note ?? null, id],
      );
    } catch (updateErr: any) {
      await client.query("ROLLBACK").catch(() => {});
      if (updateErr?.code === "23505") {
        res.status(409).json({
          error: "This transaction already belongs to another withdrawal.",
          code: "DW_TXID_REUSED",
        });
        return;
      }
      throw updateErr;
    }

    await client.query("COMMIT");
    req.log.info({ id, status, walletAddress: wr.wallet_address, asset: wr.asset }, "withdrawals: status updated");

    // ── Sync status back to bot_withdrawal_history if this was a platform bot withdrawal ──
    if (wr.wallet_address === "platform_bot" && (status === "completed" || status === "cancelled")) {
      try {
        const historyRows = await db.select()
          .from(platformSettingsTable)
          .where(eq(platformSettingsTable.key, "bot_withdrawal_history"));
        const history: any[] = historyRows[0]?.value ? JSON.parse(historyRows[0].value) : [];
        const idx = history.findIndex((h: any) => h.id === id);
        if (idx !== -1) {
          history[idx].status = status === "completed" ? "completed" : "cancelled";
          if (finalTxid && status === "completed") history[idx].txid = finalTxid;
          await db.insert(platformSettingsTable)
            .values({ key: "bot_withdrawal_history", value: JSON.stringify(history) })
            .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value: JSON.stringify(history), updatedAt: new Date() } });
        }
      } catch (syncErr) {
        req.log.warn({ syncErr }, "withdrawals: failed to sync status to bot_withdrawal_history (non-fatal)");
      }
    }

    res.json({ id, status, txid: status === "completed" ? finalTxid : (wr.txid ?? null), message: `Withdrawal ${status}` });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    req.log.error({ err }, "withdrawals: failed to update status");
    res.status(500).json({ error: "Failed to update withdrawal status" });
  } finally {
    client.release();
  }
});

// ── POST /admin/balance-adjust ────────────────────────────────────────────────
// Admin: manually credit or deduct a user's internal balance for a given asset.
router.post("/admin/balance-adjust", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const { walletAddress, asset, amount, type, reason } = req.body as {
    walletAddress: string; asset: string; amount: string; type: "credit" | "deduct"; reason?: string;
  };

  if (!walletAddress || !asset || !amount || !type) {
    res.status(400).json({ error: "walletAddress, asset, amount, type are required" });
    return;
  }
  if (!["credit", "deduct"].includes(type)) {
    res.status(400).json({ error: "type must be 'credit' or 'deduct'" });
    return;
  }
  let amountRaw: bigint;
  try {
    const amountText = String(amount ?? "").trim();
    if (!amountText || amountText.length > 80) throw new Error("invalid amount");
    amountRaw = parseUnits(amountText, 18);
  } catch {
    res.status(400).json({ error: "amount must be a positive number" });
    return;
  }
  if (amountRaw <= 0n) {
    res.status(400).json({ error: "amount must be a positive number" });
    return;
  }
  const amountExact = formatUnits(amountRaw, 18);

  if (typeof asset !== "string" || asset.trim().length > 20) {
    res.status(400).json({ error: "asset symbol is too long" });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Same-transaction audit (mint_burn_log); previously this route
    // adjusted balances with only a server log line.
    await applyPrivilegedLedgerMutation(client as any, {
      action: type === "credit" ? "mint" : "burn",
      asset, amount: amountExact, walletAddress,
      route: "POST /admin/balance-adjust",
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");
    req.log.info({ walletAddress, asset, amount: amountExact, type, reason }, "admin: manual balance adjustment");
    res.json({ success: true, walletAddress, asset, amount: Number(amountExact), amountExact, type });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    req.log.error({ err }, "admin/balance-adjust: failed");
    if (String(err?.message ?? "").startsWith("INSUFFICIENT_FUNDS")) {
      res.status(400).json({ error: `Insufficient balance to deduct ${amountExact} ${asset}` });
    } else {
      res.status(500).json({ error: "Balance adjustment failed" });
    }
  } finally {
    client.release();
  }
});

// ── GET /withdrawals/:walletAddress ──────────────────────────────────────────
// Returns the full withdrawal history for a wallet.
// Requires an admin session or a single-use signature bound to this exact GET.
router.get("/withdrawals/:walletAddress", async (req, res) => {
  const cookieToken = (req.cookies as Record<string, string> | undefined)?.admin_session;
  const rawWallet = req.params.walletAddress?.trim() ?? "";
  const paramWallet = /^0x[0-9a-fA-F]{40}$/.test(rawWallet) ? rawWallet.toLowerCase() : rawWallet;
  const adminSession = await getAdminSessionFromToken(cookieToken);
  const isAdmin = adminSession
    ? canAdminSessionAccess(adminSession, requiredAdminPermission("GET", `/withdrawals/${paramWallet}`))
    : false;
  if (!isAdmin) {
    try {
      await verifyWalletRequestProof({
        walletAddress: paramWallet ?? "",
        resource: "withdrawal-history",
        method: "GET",
        challengeId: req.header("x-wallet-auth-challenge"),
        signature: req.header("x-wallet-auth-signature"),
      });
    } catch (err: any) {
      res.status(401).json({
        error: err?.message ?? "Wallet authorization is required to view this history.",
      });
      return;
    }
  }
  if (!paramWallet) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  try {
    const { walletAddress } = req.params;
    if (!walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }

    const rows = await db
      .select()
      .from(withdrawalRequestsTable)
      .where(eq(withdrawalRequestsTable.walletAddress, walletAddress))
      .orderBy(desc(withdrawalRequestsTable.createdAt))
      .limit(100);

    res.setHeader("Cache-Control", "no-store");
    res.json(rows.map(r => ({
      id:           r.id,
      asset:        r.asset,
      amount:       parseFloat(r.amount),
      amountExact:  r.amount,
      network:      r.network,
      networkLabel: r.networkLabel,
      recipient:    r.recipient,
      fee:          r.fee,
      status:       r.status,
      txid:         r.txid,
      note:         r.note,
      arcTxid:      r.arcTxid,
      arcStatus:    r.arcStatus,
      createdAt:    r.createdAt,
      processedAt:  r.processedAt,
    })));
  } catch (err) {
    req.log.error({ err }, "withdrawals: failed to fetch history");
    res.status(500).json({ error: "Failed to fetch withdrawal history" });
  }
});

export default router;
