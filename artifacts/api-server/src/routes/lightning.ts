/**
 * lightning.ts — Lightning Network deposit/withdrawal routes for OrahDEX
 *
 * POST /api/lightning/invoice         - create BOLT-11 invoice for BTC deposit
 * GET  /api/lightning/invoice/:rHash  - read-only invoice status
 * POST /api/lightning/invoice/:rHash/claim - signed, gated ledger credit
 * POST /api/lightning/withdraw        - pay a BOLT-11 invoice (BTC withdrawal)
 * GET  /api/lightning/status          - check LND node connectivity
 */

import { Router } from "express";
import { pool } from "@workspace/db";
import {
  isLndConfigured,
  pingLnd,
  createInvoice,
  checkInvoice,
  sendPayment,
  getChannelBalance,
} from "../lib/lightningClient.js";
import { debitAvailableCanonical } from "../lib/privilegedLedgerMutation.js";
import { creditBalanceCanonical } from "../lib/canonicalCredit.js";
import { spotGateDecision } from "../lib/spotTradingFlags.mjs";
import { bolt11PaymentHash, withdrawalEnvelopeDecision, depositEnvelopeDecision } from "../lib/dwPolicy.mjs";
import { claimLightningInvoice, type LightningClaimResult } from "../lib/lightningClaim.js";
import crypto from "node:crypto";
import { requireFinancialActionProof } from "../lib/financialActionAuth.js";
import { logger } from "../lib/logger.js";

const router = Router();

// ── DB bootstrap: ensure lightning_invoices table exists ──────────────────────

async function ensureLightningTable(): Promise<void> {
  // R05 durable withdrawal ledger: one row per (wallet, invoice), created
  // in the same transaction as the debit. States: pending -> submitted ->
  // confirmed | definitively_failed (refundable) | needs_reconciliation
  // (ambiguous outcome; never auto-refunded, never re-sent).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lightning_withdrawals (
      idempotency_key TEXT        PRIMARY KEY,
      wallet_address  TEXT        NOT NULL,
      amount_sat      INTEGER     NOT NULL,
      invoice_hash    TEXT        NOT NULL,
      status          TEXT        NOT NULL DEFAULT 'pending',
      payment_hash    TEXT,
      fee_sat         INTEGER,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lightning_invoices (
      r_hash          TEXT        PRIMARY KEY,
      wallet_address  TEXT        NOT NULL,
      amount_sat      INTEGER     NOT NULL,
      payment_request TEXT        NOT NULL,
      status          TEXT        NOT NULL DEFAULT 'pending',
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

// Run once at startup (errors are non-fatal; routes will fail gracefully)
ensureLightningTable().catch(err => {
  logger.warn({ err: err?.message }, "lightning: failed to ensure lightning_invoices table");
});

// ── Validation helpers ────────────────────────────────────────────────────────

/** EVM 0x-prefixed address OR BSV/BTC base58 address */
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const BSV_ADDR_RE = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/;

function isValidWalletAddress(addr: string): boolean {
  return EVM_ADDR_RE.test(addr) || BSV_ADDR_RE.test(addr);
}

/**
 * Decode a BOLT-11 invoice to extract the amount in satoshis.
 *
 * BOLT-11 format: lnbc{amount}{multiplier}1...
 * Multipliers: m=milli-BTC, u=micro-BTC, n=nano-BTC, p=pico-BTC
 * If no amount/multiplier is present the invoice is "any-amount".
 *
 * Examples:
 *   lnbc100n1 → 10 sat  (100 nano-BTC = 10 sat)
 *   lnbc1m1   → 100 000 sat
 *   lnbc50u1  → 5 000 sat
 */
function decodeBolt11AmountSat(paymentRequest: string): number | null {
  // Match: lnbc{digits}{optional-multiplier}1
  const match = paymentRequest.toLowerCase().match(/^lnbc(\d+)([munp]?)1/);
  if (!match) return null;

  const amount     = parseInt(match[1]!, 10);
  const multiplier = match[2] ?? "";

  // 1 BTC = 100_000_000 sat
  const BTC_TO_SAT = 100_000_000;
  switch (multiplier) {
    case "m": return Math.round(amount * BTC_TO_SAT * 0.001);          // milli-BTC
    case "u": return Math.round(amount * BTC_TO_SAT * 0.000_001);      // micro-BTC
    case "n": return Math.round(amount * BTC_TO_SAT * 0.000_000_001);  // nano-BTC
    case "p": return Math.round(amount * BTC_TO_SAT * 0.000_000_000_001); // pico-BTC
    case "":  return Math.round(amount * BTC_TO_SAT);                   // whole BTC
    default:  return null;
  }
}

// ── POST /api/lightning/invoice ───────────────────────────────────────────────

router.post("/lightning/invoice", async (req, res) => {
  const { walletAddress, amountSat } = req.body ?? {};

  if (!walletAddress || typeof walletAddress !== "string" || !EVM_ADDR_RE.test(walletAddress)) {
    res.status(400).json({ error: "A valid EVM wallet with a signed invoice claim path is required." });
    return;
  }

  const sat = Number(amountSat);
  if (!Number.isInteger(sat) || sat < 1_000 || sat > 10_000_000) {
    res.status(400).json({ error: "amountSat must be an integer between 1000 and 10000000 (1k–10M sat)" });
    return;
  }

  try {
    const memo     = `OrahDEX deposit for ${walletAddress}`;
    const invoice  = await createInvoice({ amountSat: sat, memo });

    // Persist to DB
    await pool.query(
      `INSERT INTO lightning_invoices (r_hash, wallet_address, amount_sat, payment_request, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (r_hash) DO NOTHING`,
      [invoice.rHash, walletAddress.toLowerCase(), sat, invoice.paymentRequest],
    );

    res.json({
      paymentRequest: invoice.paymentRequest,
      rHash:          invoice.rHash,
      amountSat:      invoice.amountSat,
      expirySeconds:  invoice.expirySeconds,
    });
  } catch (err: any) {
    if (err?.message === "LND_NOT_CONFIGURED") {
      res.status(503).json({ error: "Lightning Network node is not configured on this server" });
      return;
    }
    logger.error({ err: err?.message }, "lightning: createInvoice failed");
    res.status(500).json({ error: "Failed to create Lightning invoice" });
  }
});

// ── GET /api/lightning/invoice/:rHash ─────────────────────────────────────────

router.get("/lightning/invoice/:rHash", async (req, res) => {
  const rHash = String(req.params.rHash ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(rHash)) {
    res.status(400).json({ error: "Invalid rHash" }); return;
  }
  try {
    const { rows } = await pool.query<{ amount_sat: number; status: string }>(
      "SELECT amount_sat, status FROM lightning_invoices WHERE r_hash = $1", [rHash],
    );
    const row = rows[0];
    if (!row) { res.status(404).json({ error: "Invoice not found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    if (row.status === "credited") {
      res.json({ settled: true, credited: true, alreadyCredited: true, amountSat: row.amount_sat }); return;
    }
    // Legacy 'settled' was committed before credit. Never assume credit or replay it.
    if (row.status === "settled") {
      res.json({ settled: true, credited: false, reconciliationRequired: true, amountSat: row.amount_sat }); return;
    }
    const status = await checkInvoice(rHash);
    res.json({ settled: status.settled, credited: false, amountSat: row.amount_sat,
      claimRequired: status.settled && row.status === "pending" });
  } catch (err: any) {
    if (err?.message === "LND_NOT_CONFIGURED") {
      res.status(503).json({ error: "Lightning Network node is not configured on this server" }); return;
    }
    res.status(502).json({ error: "Could not verify invoice status" });
  }
});

// Explicit signed claim; the GET status route never mutates balances or invoices.
router.post("/lightning/invoice/:rHash/claim", async (req, res) => {
  const gate = spotGateDecision("depositCrediting", process.env);
  if (!gate.allowed) { res.status(503).json({ error: gate.error, code: gate.code }); return; }
  const rHash = String(req.params.rHash ?? "").toLowerCase();
  const supplied = typeof req.body?.walletAddress === "string" ? req.body.walletAddress : "";
  // Only EVM identities have a canonical legacy ledger mapping. Legacy BSV invoice
  // addresses were lowercased; require manual reconciliation rather than crediting
  // a potentially different address.
  if (!/^[0-9a-f]{64}$/.test(rHash) || !EVM_ADDR_RE.test(supplied)) {
    res.status(400).json({ error: "Valid invoice hash and EVM wallet required; other invoice owners require reconciliation." }); return;
  }
  const wallet = supplied.toLowerCase();
  if (!await requireFinancialActionProof(req, res, wallet, { action: "lightning.claim", rHash })) return;
  try {
    const { rows } = await pool.query<{ wallet_address: string; amount_sat: number; status: string }>(
      "SELECT wallet_address, amount_sat, status FROM lightning_invoices WHERE r_hash = $1", [rHash],
    );
    const invoice = rows[0];
    if (!invoice || invoice.wallet_address !== wallet) {
      res.status(404).json({ error: "Invoice not found for this wallet" }); return;
    }
    if (invoice.status === "credited") {
      res.json({ settled: true, credited: true, alreadyCredited: true, amountSat: invoice.amount_sat }); return;
    }
    if (invoice.status !== "pending") {
      res.status(409).json({ error: "Invoice requires reconciliation; no new credit was made." }); return;
    }
    const evidence = await checkInvoice(rHash);
    if (!evidence.settled || !Number.isSafeInteger(evidence.amountSat) || evidence.amountSat !== invoice.amount_sat) {
      res.status(409).json({ error: "Exact settled invoice payment not verified; no credit was made." }); return;
    }
    const result: LightningClaimResult = await claimLightningInvoice({
      connect: () => pool.connect(),
      gate: () => spotGateDecision("depositCrediting", process.env),
      envelope: (walletAddress, amountBtc) =>
        depositEnvelopeDecision({ walletAddress, amount: amountBtc }, process.env),
      credit: (client, address, amount) => creditBalanceCanonical(client, address, "BTC", amount),
    }, { rHash, wallet, amountSat: evidence.amountSat });
    if (!result.ok) { res.status(result.status).json({ error: result.error, code: result.code }); return; }
    res.json({ settled: true, credited: true, alreadyCredited: result.alreadyCredited, amountSat: evidence.amountSat });
  } catch (err: any) {
    if (err?.message === "LND_NOT_CONFIGURED") {
      res.status(503).json({ error: "Lightning Network node is not configured on this server" }); return;
    }
    res.status(502).json({ error: "Invoice claim could not be completed; retry with a fresh signature." });
  }
});

// ── POST /api/lightning/withdraw ──────────────────────────────────────────────

router.post("/lightning/withdraw", async (req, res) => {
  // DW-09: handler-level halt enforcement (middleware alone is not enough).
  const entryGate = spotGateDecision("withdrawals", process.env);
  if (!entryGate.allowed) { res.status(503).json({ error: entryGate.error, code: entryGate.code }); return; }
  const { walletAddress, paymentRequest, signature, nonce } = req.body ?? {};

  if (!walletAddress || typeof walletAddress !== "string" || !isValidWalletAddress(walletAddress)) {
    res.status(400).json({ error: "walletAddress must be a valid EVM (0x…) or BSV (1…/3…) address" });
    return;
  }

  if (!paymentRequest || typeof paymentRequest !== "string" || !paymentRequest.toLowerCase().startsWith("lnbc")) {
    res.status(400).json({ error: "paymentRequest must be a valid BOLT-11 invoice (starts with lnbc)" });
    return;
  }

  if (!signature || !nonce) {
    res.status(400).json({ error: "signature and nonce are required" });
    return;
  }

  // Only EVM wallets have a verifiable signature flow for this debit. BSV
  // addresses are rejected until a Bitcoin signature proof exists.
  if (!EVM_ADDR_RE.test(walletAddress)) {
    res.status(400).json({ error: "Lightning withdrawals currently require an EVM (0x…) wallet." });
    return;
  }

  // Decode amount from BOLT-11
  const amountSat = decodeBolt11AmountSat(paymentRequest);
  if (amountSat === null || amountSat <= 0) {
    res.status(400).json({ error: "Could not parse amount from BOLT-11 invoice" });
    return;
  }

  // Require a server-issued, single-use proof bound to this wallet, amount and invoice.
  const invoiceHash = crypto.createHash("sha256").update(paymentRequest, "utf8").digest("hex");
  if (!await requireFinancialActionProof(req, res, walletAddress, {
    action: "lightning.withdraw",
    amountSat: String(amountSat),
    invoiceHash,
  })) return;

  const btcAmount = (amountSat / 1e8).toFixed(8);
  const wallet = walletAddress.toLowerCase();
  // DW-10: canonical payment identity is the BOLT11 payment_hash, not the
  // invoice string; equivalent representations share one journal identity.
  const paymentHash = bolt11PaymentHash(paymentRequest);
  if (!paymentHash) {
    res.status(400).json({ error: "BOLT-11 invoice has no decodable payment hash.", code: "DW_PAYMENT_HASH_REQUIRED" });
    return;
  }
  const idempotencyKey = crypto.createHash("sha256")
    .update(`lightning-withdraw:${wallet}:${paymentHash}`, "utf8").digest("hex");

  try {
    await ensureLightningTable();
    // Debit + durable pending row atomically. A duplicate submission for
    // the same invoice can never debit or pay twice.
    const debitClient = await pool.connect();
    try {
      await debitClient.query("BEGIN");
      // DW-09/DW-11: fresh halt + caps envelope immediately before debit,
      // with atomic daily usage under advisory locks.
      const preDebitGate = spotGateDecision("withdrawals", process.env);
      if (!preDebitGate.allowed) {
        await debitClient.query("ROLLBACK");
        res.status(503).json({ error: preDebitGate.error, code: preDebitGate.code });
        return;
      }
      await debitClient.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dw-wallet:${wallet}:BTC`]);
      await debitClient.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["dw-system:BTC"]);
      const { rows: usageRows } = await debitClient.query<{ wallet_used: string; system_used: string }>(
        `SELECT
           COALESCE(SUM(amount_sat) FILTER (WHERE wallet_address = $1), 0)::text AS wallet_used_sat,
           COALESCE(SUM(amount_sat), 0)::text AS system_used_sat
         FROM lightning_withdrawals
         WHERE status IN ('pending','submitted','confirmed','needs_reconciliation')
           AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`,
        [wallet],
      );
      const satToBtc = (sat: string) => (Number(sat) / 1e8).toFixed(8);
      const envelope = withdrawalEnvelopeDecision({
        walletAddress: wallet, amount: btcAmount,
        walletDailyUsed: satToBtc((usageRows[0] as any)?.wallet_used_sat ?? "0"),
        systemDailyUsed: satToBtc((usageRows[0] as any)?.system_used_sat ?? "0"),
      }, process.env);
      if (!envelope.allowed) {
        await debitClient.query("ROLLBACK");
        res.status(403).json({ error: envelope.error, code: envelope.code });
        return;
      }
      // DW-10: same payment hash under another wallet is reuse, not a new intent.
      const { rows: hashRows } = await debitClient.query<{ wallet_address: string }>(
        "SELECT wallet_address FROM lightning_withdrawals WHERE invoice_hash = $1 FOR UPDATE",
        [paymentHash],
      );
      if (hashRows.some((r) => r.wallet_address !== wallet)) {
        await debitClient.query("ROLLBACK");
        res.status(409).json({
          error: "This Lightning payment hash already belongs to another withdrawal intent.",
          code: "DW_PAYMENT_HASH_REUSED",
        });
        return;
      }
      const inserted = await debitClient.query(
        `INSERT INTO lightning_withdrawals
           (idempotency_key, wallet_address, amount_sat, invoice_hash, status)
         VALUES ($1, $2, $3, $4, 'pending')
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING idempotency_key`,
        [idempotencyKey, wallet, amountSat, paymentHash],
      );
      if (!inserted.rows.length) {
        const { rows } = await debitClient.query<{ status: string; payment_hash: string | null; fee_sat: number | null }>(
          "SELECT status, payment_hash, fee_sat FROM lightning_withdrawals WHERE idempotency_key = $1 FOR UPDATE",
          [idempotencyKey],
        );
        await debitClient.query("COMMIT");
        const existing = rows[0];
        if (existing?.status === "confirmed") {
          res.json({ success: true, alreadyConfirmed: true, paymentHash: existing.payment_hash, feeSat: existing.fee_sat });
          return;
        }
        res.status(409).json({
          error: "This Lightning withdrawal already exists and will not be re-sent or refunded automatically.",
          code: "LIGHTNING_WITHDRAWAL_EXISTS",
          status: existing?.status ?? "needs_reconciliation",
        });
        return;
      }
      // Debit excluding seeded/mock BTC (re-audit 15 A2).
      await debitAvailableCanonical(
        debitClient as any, wallet, "BTC", btcAmount, { excludeSeeded: true },
      );
      await debitClient.query("COMMIT");
    } catch (debitErr) {
      await debitClient.query("ROLLBACK").catch(() => {});
      throw debitErr;
    } finally {
      debitClient.release();
    }

    // Mark submitted BEFORE contacting LND: a crash after this point is
    // ambiguous and reconciles manually, never refunds or re-sends.
    await pool.query(
      "UPDATE lightning_withdrawals SET status = 'submitted', updated_at = now() WHERE idempotency_key = $1 AND status = 'pending'",
      [idempotencyKey],
    );

    // DW-09: final halt recheck immediately before paying. Reservation is
    // retained for reconciliation; never auto-refund an ambiguous state.
    const prePayGate = spotGateDecision("withdrawals", process.env);
    if (!prePayGate.allowed) {
      await pool.query(
        "UPDATE lightning_withdrawals SET status = 'needs_reconciliation', updated_at = now() WHERE idempotency_key = $1 AND status = 'submitted'",
        [idempotencyKey],
      ).catch(() => {});
      res.status(503).json({
        error: "Withdrawals halted before payment; funds held for reconciliation.",
        code: prePayGate.code, status: "needs_reconciliation",
      });
      return;
    }
    let payment;
    try {
      payment = await sendPayment({ paymentRequest });
    } catch (payErr: any) {
      const definitive = payErr?.code === "LND_PAYMENT_DEFINITELY_FAILED" ||
        payErr?.message === "LND_NOT_CONFIGURED";
      if (!definitive) {
        await pool.query(
          "UPDATE lightning_withdrawals SET status = 'needs_reconciliation', updated_at = now() WHERE idempotency_key = $1 AND status = 'submitted'",
          [idempotencyKey],
        ).catch(() => {});
        logger.error({ walletAddress: wallet, amountSat }, "lightning: ambiguous payment outcome — needs reconciliation, no refund");
        res.status(502).json({
          error: "Lightning payment outcome is uncertain. Funds are held for reconciliation; do not retry this invoice.",
          code: "LIGHTNING_PAYMENT_NEEDS_RECONCILIATION",
          status: "needs_reconciliation",
        });
        return;
      }
      // Definitive failure only: refund + terminal state atomically.
      const refundClient = await pool.connect();
      try {
        await refundClient.query("BEGIN");
        const claimed = await refundClient.query(
          "UPDATE lightning_withdrawals SET status = 'definitively_failed', updated_at = now() WHERE idempotency_key = $1 AND status = 'submitted' RETURNING idempotency_key",
          [idempotencyKey],
        );
        if (claimed.rows.length) {
          await creditBalanceCanonical(refundClient as any, wallet, "BTC", btcAmount);
        }
        await refundClient.query("COMMIT");
      } catch (refundErr: any) {
        await refundClient.query("ROLLBACK").catch(() => {});
        logger.error({ err: refundErr?.message, walletAddress: wallet }, "lightning: CRITICAL — definitive-failure refund failed");
        throw refundErr;
      } finally {
        refundClient.release();
      }
      throw payErr;
    }

    await pool.query(
      "UPDATE lightning_withdrawals SET status = 'confirmed', payment_hash = $2, fee_sat = $3, updated_at = now() WHERE idempotency_key = $1",
      [idempotencyKey, payment.paymentHash, payment.feeSat],
    );
    logger.info({ paymentHash: payment.paymentHash, walletAddress: wallet, amountSat, feeSat: payment.feeSat }, "lightning: withdrawal sent");
    res.json({ success: true, paymentHash: payment.paymentHash, feeSat: payment.feeSat });
  } catch (err: any) {
    if (err?.message === "LND_NOT_CONFIGURED") {
      res.status(503).json({ error: "Lightning Network node is not configured on this server" });
      return;
    }
    if (err?.message?.startsWith("INSUFFICIENT_FUNDS")) {
      res.status(402).json({ error: "Insufficient BTC balance for this withdrawal" });
      return;
    }
    logger.error({ err: err?.message, walletAddress }, "lightning: withdraw failed");
    res.status(500).json({ error: "Lightning withdrawal failed" });
  }
});

// ── GET /api/lightning/status ─────────────────────────────────────────────────

router.get("/lightning/status", async (_req, res) => {
  const configured = isLndConfigured();
  const [online, balance] = await Promise.all([
    pingLnd(),
    getChannelBalance(),
  ]);
  res.json({ configured, online, balance });
});

export default router;
