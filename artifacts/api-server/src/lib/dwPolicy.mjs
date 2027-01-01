/**
 * dwPolicy.mjs — DW-01..DW-12 deposit/withdrawal financial envelope.
 *
 * Pure, env-shaped decisions so tests drive every negative control without
 * a server or database. Fail-closed contract:
 *  - Caps must be explicitly configured as positive decimals. Missing or
 *    malformed cap config denies new deposit credits / withdrawals; spot
 *    trading caps never substitute for this envelope (DW-11).
 *  - Allowlists are REQUIRED (R30-T5): a missing or empty allowlist denies,
 *    never optional-open. Configured allowlists are exact
 *    (case-insensitive) wallet sets; a malformed entry denies rather than
 *    being ignored. Deposits/withdrawals stay OFF regardless — this only
 *    tightens the envelope if they are ever enabled.
 *  - Amounts are compared as exact decimal strings via BigInt scaling,
 *    never floats. Caps are denominated in asset units; operators must set
 *    conservative values per deployment (documented in PR/runbook).
 *
 * DW-01 (kill switch unset fails open) is closed by PR #170
 * (fix/kill-fail-closed-stripe); this module deliberately does not duplicate
 * spotTradingFlags parsing. Every caller here re-checks spotGateDecision at
 * the irreversible boundary so the halt is fresh (DW-02/03/08/09/12).
 */

const DECIMAL_RE = /^\d+(\.\d{1,18})?$/;

export function parseDecimalRaw(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!DECIMAL_RE.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  try {
    return BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
  } catch {
    return null;
  }
}

function parseCap(env, name) {
  const raw = parseDecimalRaw(env?.[name]);
  return raw !== null && raw > 0n ? raw : null;
}

function parseAllowlist(env, name) {
  const value = env?.[name];
  if (value === undefined) return { configured: false, wallets: new Set(), valid: true };
  if (typeof value !== "string" || !value.trim()) {
    return { configured: true, wallets: new Set(), valid: false };
  }
  const entries = value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const valid = entries.length > 0 && entries.every((e) => e.length >= 8 && !/\s/.test(e));
  return { configured: true, wallets: new Set(entries), valid };
}

export const DW_ENV = {
  withdrawalPerRequest: "WITHDRAWAL_MAX_PER_REQUEST",
  withdrawalDailyWallet: "WITHDRAWAL_DAILY_CAP_PER_WALLET",
  withdrawalDailySystem: "WITHDRAWAL_DAILY_CAP_SYSTEM",
  depositPerEvent: "DEPOSIT_CREDIT_MAX_PER_EVENT",
  withdrawalAllowlist: "WITHDRAWAL_WALLET_ALLOWLIST",
  depositAllowlist: "DEPOSIT_WALLET_ALLOWLIST",
};

/** Envelope decision for one new withdrawal reservation. */
export function withdrawalEnvelopeDecision(
  { walletAddress, amount, walletDailyUsed = "0", systemDailyUsed = "0" } = {},
  env = {},
) {
  const perRequest = parseCap(env, DW_ENV.withdrawalPerRequest);
  const dailyWallet = parseCap(env, DW_ENV.withdrawalDailyWallet);
  const dailySystem = parseCap(env, DW_ENV.withdrawalDailySystem);
  if (perRequest === null || dailyWallet === null || dailySystem === null) {
    return deny("DW_ENVELOPE_NOT_CONFIGURED",
      "Withdrawal caps are not explicitly configured; refusing new withdrawals.");
  }
  const allowlist = parseAllowlist(env, DW_ENV.withdrawalAllowlist);
  if (!allowlist.configured) return deny("DW_ALLOWLIST_REQUIRED",
    "Withdrawal allowlist is not configured; refusing new withdrawals.");
  if (!allowlist.valid) return deny("DW_ALLOWLIST_INVALID", "Withdrawal allowlist is malformed; refusing.");
  const wallet = String(walletAddress ?? "").trim().toLowerCase();
  if (!wallet) return deny("DW_WALLET_REQUIRED", "Wallet address is required.");
  if (!allowlist.wallets.has(wallet)) {
    return deny("DW_WALLET_NOT_ALLOWLISTED", "Wallet is not in the withdrawal allowlist.");
  }
  const amountRaw = parseDecimalRaw(amount);
  const walletUsedRaw = parseDecimalRaw(walletDailyUsed);
  const systemUsedRaw = parseDecimalRaw(systemDailyUsed);
  if (amountRaw === null || amountRaw <= 0n || walletUsedRaw === null || systemUsedRaw === null) {
    return deny("DW_AMOUNT_INVALID", "Withdrawal amount or daily usage is invalid.");
  }
  if (amountRaw > perRequest) return deny("DW_PER_REQUEST_CAP", "Withdrawal exceeds the per-request cap.");
  if (walletUsedRaw + amountRaw > dailyWallet) {
    return deny("DW_DAILY_WALLET_CAP", "Withdrawal exceeds the wallet daily cap.");
  }
  if (systemUsedRaw + amountRaw > dailySystem) {
    return deny("DW_DAILY_SYSTEM_CAP", "Withdrawal exceeds the system daily cap.");
  }
  return { allowed: true, code: null, error: null };
}

/** Envelope decision for one deposit credit event. */
export function depositEnvelopeDecision({ walletAddress, amount } = {}, env = {}) {
  const perEvent = parseCap(env, DW_ENV.depositPerEvent);
  if (perEvent === null) {
    return deny("DW_ENVELOPE_NOT_CONFIGURED",
      "Deposit credit cap is not explicitly configured; refusing deposit credits.");
  }
  const allowlist = parseAllowlist(env, DW_ENV.depositAllowlist);
  if (!allowlist.configured) return deny("DW_ALLOWLIST_REQUIRED",
    "Deposit allowlist is not configured; refusing deposit credits.");
  if (!allowlist.valid) return deny("DW_ALLOWLIST_INVALID", "Deposit allowlist is malformed; refusing.");
  const wallet = String(walletAddress ?? "").trim().toLowerCase();
  if (!wallet) return deny("DW_WALLET_REQUIRED", "Wallet address is required.");
  if (!allowlist.wallets.has(wallet)) {
    return deny("DW_WALLET_NOT_ALLOWLISTED", "Wallet is not in the deposit allowlist.");
  }
  const amountRaw = parseDecimalRaw(amount);
  if (amountRaw === null || amountRaw <= 0n) return deny("DW_AMOUNT_INVALID", "Deposit amount is invalid.");
  if (amountRaw > perEvent) return deny("DW_PER_EVENT_CAP", "Deposit exceeds the per-event credit cap.");
  return { allowed: true, code: null, error: null };
}

function deny(code, error) {
  return { allowed: false, code, error };
}

/**
 * DW-04: withdrawable balance excludes platform-seeded funds on EVERY path
 * (creation and cancelled-retry alike). Duplicate rows fail closed.
 */
export function withdrawableDecision({ rows, amount } = {}) {
  if (!Array.isArray(rows) || rows.length > 1) {
    return deny("DUPLICATE_BALANCE_ROWS", "Duplicate balance rows for this wallet; contact support.");
  }
  const availableRaw = parseDecimalRaw(rows[0]?.available ?? "0");
  const seededRaw = parseDecimalRaw(rows[0]?.seeded ?? "0");
  const amountRaw = parseDecimalRaw(amount);
  if (availableRaw === null || seededRaw === null || amountRaw === null || amountRaw <= 0n) {
    return deny("DW_AMOUNT_INVALID", "Balance or amount is invalid.");
  }
  const withdrawableRaw = availableRaw > seededRaw ? availableRaw - seededRaw : 0n;
  if (withdrawableRaw < amountRaw) {
    return deny("DW_INSUFFICIENT_WITHDRAWABLE",
      "Insufficient withdrawable balance (platform-seeded funds cannot be withdrawn).");
  }
  return { allowed: true, code: null, error: null, walletAddress: rows[0]?.wallet_address ?? null };
}

/**
 * DW-05/DW-R01/DW-R03: completing a withdrawal requires SERVER-verified
 * chain evidence bound to the exact row (txid, network, asset, amount,
 * recipient, sender, confirmations). Caller-supplied evidence is never
 * trusted: `evidence.source` must be "server", which only the server-side
 * chain verifier (withdrawalProcessor.verifyWithdrawalTxEvidence) sets
 * after fetching the transaction itself. The confirmation floor is a
 * server parameter, never read from the evidence object. The txid must
 * not already complete another withdrawal (also enforced atomically by
 * the unique index in migration 0009).
 */
export function completionEvidenceDecision(
  { row, txid, evidence, txidAlreadyUsed = false, minConfirmations } = {},
) {
  const finalTxid = String(txid ?? row?.txid ?? "").trim();
  if (!finalTxid) return deny("DW_TXID_REQUIRED", "A transaction ID is required before marking a withdrawal completed.");
  if (txidAlreadyUsed) return deny("DW_TXID_REUSED", "This transaction already completes another withdrawal.");
  if (!evidence || evidence.verified !== true || evidence.source !== "server") {
    return deny("DW_EVIDENCE_REQUIRED",
      "Server-verified on-chain evidence (network, asset, amount, recipient, confirmations) is required to complete a withdrawal; caller-supplied evidence is not accepted.");
  }
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  if (norm(evidence.txid) !== norm(finalTxid)) return deny("DW_EVIDENCE_TXID_MISMATCH", "Evidence txid does not match.");
  if (norm(evidence.network) !== norm(row?.network)) return deny("DW_EVIDENCE_NETWORK_MISMATCH", "Evidence network does not match the withdrawal.");
  if (norm(evidence.asset) !== norm(row?.asset)) return deny("DW_EVIDENCE_ASSET_MISMATCH", "Evidence asset does not match the withdrawal.");
  if (norm(evidence.recipient) !== norm(row?.recipient)) return deny("DW_EVIDENCE_RECIPIENT_MISMATCH", "Evidence recipient does not match the withdrawal.");
  const evidenceAmount = parseDecimalRaw(String(evidence.amount ?? ""));
  const rowAmount = parseDecimalRaw(String(row?.amount ?? ""));
  if (evidenceAmount === null || rowAmount === null || evidenceAmount !== rowAmount) {
    return deny("DW_EVIDENCE_AMOUNT_MISMATCH", "Evidence amount does not match the withdrawal.");
  }
  if (Array.isArray(row?.senders) && row.senders.length > 0) {
    const senders = row.senders.map(norm).filter(Boolean);
    if (!norm(evidence.sender) || !senders.includes(norm(evidence.sender))) {
      return deny("DW_EVIDENCE_SENDER_MISMATCH",
        "Evidence sender is not a platform payout wallet; a third-party payment cannot complete this withdrawal.");
    }
  }
  const confirmations = evidence.confirmations;
  const floor = Number.isSafeInteger(minConfirmations) && minConfirmations > 0
    ? minConfirmations : 1;
  if (!Number.isSafeInteger(confirmations) || confirmations < floor) {
    return deny("DW_EVIDENCE_CONFIRMATIONS", "Evidence does not show sufficient confirmations.");
  }
  return { allowed: true, code: null, error: null, txid: finalTxid };
}

/**
 * DW-R03: the ONLY transition into "completed" for an automatic attempt.
 * A broadcast hash alone (or a receipt timeout, or an unconfirmed
 * BSV/SOL send) stays "processing" with its txid recorded for
 * reconciliation; completion requires the same server-verified,
 * sufficiently-confirmed evidence as manual completion.
 */
export function autoCompletionDecision({ row, result, minConfirmations } = {}) {
  if (!result || result.status !== "completed" || !result.txid) {
    return deny("DW_NOT_CONFIRMED",
      "Attempt has no confirmed completion; it must not transition to completed.");
  }
  return completionEvidenceDecision({
    row, txid: result.txid, evidence: result.evidence, minConfirmations,
  });
}

/**
 * DW-06/DW-R02: an uncertain (processing, possibly broadcast) withdrawal
 * may only be refunded on SERVER reconciliation against the durable
 * attempt journal (migration 0009) — never a caller assertion, operator
 * boolean or free-text note. The server builds `reconciliation` itself
 * from withdrawal_attempts rows: refund is allowed only when the row is
 * journal-versioned, at least one attempt exists, and EVERY attempt is
 * terminally "no_broadcast" (the journal row is written in the claim
 * transaction before any signing, and flipped to "broadcasting" by the
 * transmission guard before bytes leave the process, so a
 * "no_broadcast" journal proves nothing was sent). Legacy rows without
 * the journal, missing attempts, or any reserved/broadcasting/broadcast
 * attempt fail closed. Known txid always blocks refund.
 */
export function uncertainRefundDecision({ row, reconciliation } = {}) {
  if (row?.txid) {
    return deny("DW_TXID_PRESENT", "This withdrawal has a transaction ID. Verify its on-chain result before changing its status.");
  }
  if (row?.status !== "processing") return { allowed: true, code: null, error: null };
  const states = reconciliation?.attemptStates;
  if (!reconciliation || reconciliation.source !== "server"
      || reconciliation.verifiedNoBroadcast !== true
      || reconciliation.journalVersion !== 1
      || !Array.isArray(states) || states.length === 0
      || !states.every((s) => s === "no_broadcast")
      || typeof reconciliation.method !== "string" || !reconciliation.method.trim()
      || typeof reconciliation.checkedAt !== "string" || !reconciliation.checkedAt.trim()) {
    return deny("DW_RECONCILIATION_REQUIRED",
      "Server reconciliation against the withdrawal attempt journal (every attempt terminally no-broadcast) is required before refunding a processing withdrawal; caller assertions are not accepted.");
  }
  return { allowed: true, code: null, error: null };
}

/**
 * DW-07/DW-R07: watcher credits require a verified transaction-level
 * deposit event (unique tx/output identity, chain, owner, deposit
 * address, asset, exact amount, confirmations). A balance-watermark
 * delta alone is never sufficient. The returned eventKey MUST be
 * consumed in deposit_events_consumed (unique PK, migration 0009) in
 * the same transaction as the credit, so one event can never credit
 * twice — including as partial remainders, hence exact-amount binding.
 */
export function depositEventDecision(
  { event, ownerWallet, asset, amount, depositAddress, minConfirmations } = {},
) {
  if (!event || event.verified !== true) {
    return deny("DW_DEPOSIT_EVENT_REQUIRED",
      "A verified transaction-level deposit event is required; balance-watermark deltas cannot credit.");
  }
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  if (!norm(event.txId) || !norm(event.outputId ?? event.txId)) {
    return deny("DW_DEPOSIT_EVENT_IDENTITY", "Deposit event needs a unique transaction/output identity.");
  }
  if (!Number.isSafeInteger(event.chainId) && !norm(event.network)) {
    return deny("DW_DEPOSIT_EVENT_CHAIN", "Deposit event needs a confirmed chain identity.");
  }
  if (norm(event.ownerWallet) !== norm(ownerWallet)) {
    return deny("DW_DEPOSIT_EVENT_OWNER", "Deposit event owner does not match the credited wallet.");
  }
  if (norm(event.asset) !== norm(asset)) return deny("DW_DEPOSIT_EVENT_ASSET", "Deposit event asset does not match.");
  if (depositAddress !== undefined && depositAddress !== null) {
    if (!norm(event.recipient) || norm(event.recipient) !== norm(depositAddress)) {
      return deny("DW_DEPOSIT_EVENT_RECIPIENT",
        "Deposit event recipient does not match the watched deposit address.");
    }
  }
  const eventAmount = parseDecimalRaw(String(event.amount ?? ""));
  const creditAmount = parseDecimalRaw(String(amount ?? ""));
  // Exact binding: a consumed event can never fund a second (partial)
  // credit, so the credit must equal the verified event amount.
  if (eventAmount === null || creditAmount === null || creditAmount !== eventAmount) {
    return deny("DW_DEPOSIT_EVENT_AMOUNT", "Deposit credit does not exactly match the verified event amount.");
  }
  const floor = Number.isSafeInteger(minConfirmations) && minConfirmations > 0
    ? minConfirmations : 1;
  if (!Number.isSafeInteger(event.confirmations) || event.confirmations < floor) {
    return deny("DW_DEPOSIT_EVENT_CONFIRMATIONS", "Deposit event is not sufficiently confirmed.");
  }
  return {
    allowed: true, code: null, error: null,
    eventKey: `${norm(event.network ?? event.chainId)}:${norm(event.txId)}:${norm(event.outputId ?? event.txId)}`,
  };
}

/**
 * DW-10: canonical Lightning payment identity = BOLT11 payment_hash tagged
 * field (tag 1), independent of invoice string representation/casing.
 * Minimal bech32 data-part decode; checksum/signature remain LND's job and
 * sendPayment still validates the full invoice before paying.
 */
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

export function bolt11PaymentHash(paymentRequest) {
  if (typeof paymentRequest !== "string") return null;
  const text = paymentRequest.trim().toLowerCase();
  const sep = text.lastIndexOf("1");
  if (sep < 4 || !text.startsWith("ln")) return null;
  const dataPart = text.slice(sep + 1);
  if (dataPart.length < 7 + 104) return null; // checksum + signature minimum
  const values = [];
  for (const ch of dataPart) {
    const v = BECH32_CHARSET.indexOf(ch);
    if (v === -1) return null;
    values.push(v);
  }
  // Strip 6-char checksum and 104-value (65-byte) signature.
  const payload = values.slice(0, -6 - 104);
  if (payload.length < 7) return null; // 35-bit timestamp
  let i = 7;
  while (i + 3 <= payload.length) {
    const tag = payload[i];
    const length = payload[i + 1] * 32 + payload[i + 2];
    const start = i + 3;
    if (start + length > payload.length) return null;
    if (tag === 1) { // payment_hash: 52 values = 260 bits, first 256 are hash
      if (length !== 52) return null;
      let acc = 0;
      let bits = 0;
      const bytes = [];
      for (const v of payload.slice(start, start + length)) {
        acc = (acc << 5) | v;
        bits += 5;
        while (bits >= 8) {
          bits -= 8;
          bytes.push((acc >> bits) & 0xff);
        }
      }
      if (bytes.length < 32) return null;
      return bytes.slice(0, 32).map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    i = start + length;
  }
  return null;
}
