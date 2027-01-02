/**
 * providerStatusEvidence.mjs — H3 (REAUDIT29): venue status responses are
 * PROVIDER-REPORTED evidence, never verified settlement by themselves.
 *
 * Every parser here binds the response to the requested exchange id:
 * a missing, mismatched, ambiguous (duplicate) or internally
 * inconsistent id returns null (fail closed), so status/payout/refund
 * evidence from a different exchange can never close exposure, allow
 * funding, or be displayed as this exchange's outcome.
 *
 * payoutAmount semantics per venue (documented + enforced):
 * - changelly: `amountTo` is GROSS (same treatment as the fixed-rate
 *   quote path in changelly.ts: net = amountTo - networkFee). The
 *   parser returns the NET amount; `amountExpectedTo` (estimate) is
 *   never substituted. An invalid/negative/oversized networkFee makes
 *   payoutAmount null rather than guessing.
 * - changenow: `amountTo` only. `expectedAmountTo` (estimate) is
 *   never substituted when amountTo is absent.
 * - simpleswap: `amount_to` only, as reported for the exchange.
 * All three remain provider-reported: for EVM payouts/refunds the
 * terminal close additionally requires on-chain verification
 * (evaluateEvmTransferEvidence via providerEvmVerify.ts); the
 * provider number alone never proves receipt.
 */

export const PROVIDER_EVIDENCE_SOURCE = "provider_reported";

export const PROVIDER_PAYOUT_AMOUNT_SEMANTICS = Object.freeze({
  changelly: "net_of_network_fee: amountTo (gross) minus networkFee; amountExpectedTo estimate never used",
  changenow: "amountTo as reported; expectedAmountTo estimate never used",
  simpleswap: "amount_to as reported for the exchange",
  stealthex: "no payout amount in status client (quote-only venue)",
  swapzone: "no payout amount in status client (quote-only venue)",
});

const numOrNull = (v) => {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const strOrNull = (v) => (v == null || String(v).trim() === "" ? null : String(v).trim());

/** Exact id binding. Requested id must be non-empty; every id-shaped
 *  field present in the response must agree, and the agreed value must
 *  equal the requested id case-sensitively. Numeric ids compare by
 *  their decimal string. Returns the bound id or null. */
export function bindProviderResponseId(requestedId, record, idFields = ["id"]) {
  const requested = strOrNull(requestedId);
  if (!requested || !record || typeof record !== "object") return null;
  let bound = null;
  for (const field of idFields) {
    const raw = record[field];
    if (raw == null || String(raw).trim() === "") continue;
    if (typeof raw !== "string" && typeof raw !== "number") return null;
    const candidate = String(raw).trim();
    if (bound != null && candidate !== bound) return null; // inconsistent ids
    bound = candidate;
  }
  return bound != null && bound === requested ? bound : null;
}

function base(venue, providerId, status) {
  return {
    providerId,
    evidenceSource: PROVIDER_EVIDENCE_SOURCE,
    payoutAmountSemantics: PROVIDER_PAYOUT_AMOUNT_SEMANTICS[venue] ?? null,
    status: String(status ?? ""),
    txTo: null, payoutAmount: null, recipient: null,
    refundHash: null, refundAmount: null, refundFee: null, refundAddress: null,
    // R31 T2b B2: venue amount_from/amountFrom is present at creation
    // (intended-amount echo) with no proven actual-deposit semantics
    // per venue, so it is labelled provider-reported only and NEVER
    // funded proof. fundedAmount stays null from parsers; only a
    // persisted verified intent.fundedAmount can bound a refund.
    fundedAmount: null,
    providerReportedFundedAmount: null,
  };
}

/** Changelly getTransactions returns an array; select the single entry
 *  whose id binds to the request. Zero or duplicate matches fail closed. */
export function parseChangellyStatus(requestedId, result) {
  const rows = Array.isArray(result) ? result : result ? [result] : [];
  const matches = rows.filter(
    (r) => r && typeof r === "object" && bindProviderResponseId(requestedId, r, ["id"]));
  if (matches.length !== 1) return null;
  const r = matches[0];
  const gross = numOrNull(r.amountTo);
  const fee = r.networkFee == null || r.networkFee === "" ? 0 : numOrNull(r.networkFee);
  const payoutAmount = gross != null && fee != null && fee >= 0 && fee < gross
    ? gross - fee : null;
  return {
    ...base("changelly", String(requestedId).trim(), r.status),
    txTo: strOrNull(r.payoutHash),
    payoutAmount,
    recipient: strOrNull(r.payoutAddress),
    refundHash: strOrNull(r.refundHash),
    refundAmount: numOrNull(r.refundAmount),
    refundFee: numOrNull(r.refundFee),
    refundAddress: strOrNull(r.refundAddress),
    providerReportedFundedAmount: numOrNull(r.amountFrom),
  };
}

export function parseChangeNowStatus(requestedId, data) {
  if (!bindProviderResponseId(requestedId, data, ["id"])) return null;
  const d = data;
  return {
    ...base("changenow", String(requestedId).trim(), d.status),
    txTo: strOrNull(d.payoutHash),
    payoutAmount: numOrNull(d.amountTo),
    recipient: strOrNull(d.payoutAddress ?? d.address),
    refundHash: strOrNull(d.refundHash),
    refundAmount: numOrNull(d.refundAmount),
    refundFee: numOrNull(d.refundFee),
    refundAddress: strOrNull(d.refundAddress),
    providerReportedFundedAmount: numOrNull(d.amountFrom),
  };
}

export function parseSimpleSwapStatus(requestedId, data) {
  if (!bindProviderResponseId(requestedId, data, ["id"])) return null;
  const d = data;
  return {
    ...base("simpleswap", String(requestedId).trim(), d.status),
    txTo: strOrNull(d.tx_to),
    payoutAmount: numOrNull(d.amount_to),
    recipient: strOrNull(d.address_to),
    refundHash: strOrNull(d.tx_refund ?? d.refund_tx),
    refundAmount: numOrNull(d.refund_amount),
    refundFee: numOrNull(d.refund_fee),
    refundAddress: strOrNull(d.user_refund_address),
    providerReportedFundedAmount: numOrNull(d.amount_from),
  };
}

/** Quote-only venues surfaced by the trade tracker: same id binding,
 *  no payout/refund evidence is claimed from them. */
export function parseStealthExStatus(requestedId, data) {
  if (!bindProviderResponseId(requestedId, data, ["id"])) return null;
  return { ...base("stealthex", String(requestedId).trim(), data.status),
    txTo: strOrNull(data.tx_to) };
}

export function parseSwapzoneStatus(requestedId, data) {
  if (!bindProviderResponseId(requestedId, data, ["id", "transactionId", "exchangeId"])) return null;
  return { ...base("swapzone", String(requestedId).trim(), data.status),
    txTo: strOrNull(data.hashOut) };
}

// ─── On-chain EVM transfer verification (pure evaluator) ────────────────────

export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Decimal amount -> raw integer units (BigInt), rounding UP so a
 *  minReceived floor is never weakened by sub-unit truncation.
 *  Returns null on any invalid/negative input. */
export function decimalToRawCeil(value, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  let s = String(value ?? "").trim().toLowerCase();
  if (!s || s.startsWith("-") || s.startsWith("+")) return null;
  const exp = s.match(/^(\d+(?:\.\d*)?|\.\d+)e([+-]?\d+)$/);
  if (exp) {
    const shift = Number(exp[2]);
    if (!Number.isInteger(shift) || Math.abs(shift) > 100) return null;
    const [int, frac = ""] = exp[1].split(".");
    const digits = int + frac;
    const point = int.length + shift;
    s = point <= 0 ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length ? digits + "0".repeat(point - digits.length)
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  const m = s.match(/^(\d+)(?:\.(\d*))?$/);
  if (!m) return null;
  const frac = m[2] ?? "";
  const kept = frac.slice(0, decimals).padEnd(decimals, "0");
  let raw = BigInt(m[1] + kept || "0");
  if (/[1-9]/.test(frac.slice(decimals))) raw += 1n;
  return raw;
}

const toBigIntOrNull = (v) => {
  try {
    if (typeof v === "bigint") return v;
    if (typeof v === "number") return Number.isInteger(v) ? BigInt(v) : null;
    if (typeof v === "string" && /^(0x[0-9a-fA-F]+|\d+)$/.test(v.trim())) return BigInt(v.trim());
    return null;
  } catch { return null; }
};
const addrEq = (a, b) => typeof a === "string" && typeof b === "string"
  && /^0x[0-9a-fA-F]{40}$/.test(a) && /^0x[0-9a-fA-F]{40}$/.test(b)
  && a.toLowerCase() === b.toLowerCase();
const hashEq = (a, b) => typeof a === "string" && typeof b === "string"
  && a.toLowerCase() === b.toLowerCase();

/**
 * Verify an EVM payout/refund transaction actually delivered at least
 * minAmountRaw to `recipient`: receipt success, hash binding,
 * >= minConfirmations, and either native value to the recipient
 * (tokenAddress null) or ERC-20 Transfer log(s) from the exact token
 * contract to the recipient summing to >= minAmountRaw. Internal /
 * contract-mediated native transfers are NOT credited (fail closed;
 * operator reconciliation), nor are transfers from a different token
 * contract sharing a symbol.
 */
export function evaluateEvmTransferEvidence({
  txHash, tx, receipt, latestBlockNumber, minConfirmations = 3,
  recipient, tokenAddress = null, minAmountRaw,
  // R31 T2b B1: sender + time binding. forbiddenSenders are the
  // self-dealing addresses (recipient/owner/refund) whose own transfer
  // can never prove a provider payout/refund; notBeforeMs is the
  // journaled intent creation time (small clock skew allowed).
  forbiddenSenders = [], notBeforeMs = null, blockTimestamp = null,
  nowMs = null,
}) {
  const fail = (reason) => ({ ok: false, reason, amountRaw: null, confirmations: null });
  const minRaw = toBigIntOrNull(minAmountRaw);
  if (minRaw == null || minRaw <= 0n) return fail("onchain_min_amount_invalid");
  if (!tx || !receipt) return fail("onchain_tx_or_receipt_missing");
  if (!hashEq(tx.hash, txHash) || !hashEq(receipt.transactionHash, txHash))
    return fail("onchain_tx_hash_mismatch");
  const status = receipt.status;
  if (!(status === "success" || status === 1 || status === 1n || status === "0x1" || status === true))
    return fail("onchain_receipt_not_success");
  const block = toBigIntOrNull(receipt.blockNumber);
  const latest = toBigIntOrNull(latestBlockNumber);
  if (block == null || latest == null || latest < block)
    return fail("onchain_block_unknown");
  const confirmations = Number(latest - block + 1n);
  if (!(confirmations >= minConfirmations))
    return { ok: false, reason: "onchain_insufficient_confirmations",
      amountRaw: null, confirmations };

  // B1 time binding: a transfer mined before the intent existed (or
  // implausibly in the future) is replayed evidence, never settlement.
  let blockTimeMs = null;
  if (notBeforeMs != null) {
    const ts = toBigIntOrNull(blockTimestamp);
    const nb = Number(notBeforeMs);
    if (ts == null || !Number.isFinite(nb)) return fail("onchain_block_time_unknown");
    blockTimeMs = Number(ts) * 1000;
    if (blockTimeMs < nb - 300_000) return fail("onchain_tx_predates_intent");
    const now = nowMs == null ? Date.now() : Number(nowMs);
    if (Number.isFinite(now) && blockTimeMs > now + 300_000)
      return fail("onchain_tx_from_future");
  }
  const forbidden = (Array.isArray(forbiddenSenders) ? forbiddenSenders : [])
    .filter((a) => /^0x[0-9a-fA-F]{40}$/.test(String(a ?? "")));
  const isForbidden = (a) => forbidden.some((f) => addrEq(a, f));
  const senders = new Set();
  let amountRaw = 0n;
  if (tokenAddress == null) {
    if (!addrEq(tx.to, recipient)) return fail("onchain_recipient_mismatch");
    if (forbidden.length) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(tx.from ?? "")))
        return fail("onchain_sender_unknown");
      if (isForbidden(tx.from)) return fail("onchain_sender_self_dealing");
      senders.add(String(tx.from).toLowerCase());
    }
    amountRaw = toBigIntOrNull(tx.value) ?? 0n;
  } else {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(tokenAddress)))
      return fail("onchain_token_address_invalid");
    const recipientTopic = `0x${"0".repeat(24)}${String(recipient).toLowerCase().replace(/^0x/, "")}`;
    for (const log of Array.isArray(receipt.logs) ? receipt.logs : []) {
      if (!addrEq(log?.address, tokenAddress)) continue;
      const topics = Array.isArray(log.topics) ? log.topics : [];
      if (topics.length !== 3) continue;
      if (!hashEq(topics[0], ERC20_TRANSFER_TOPIC)) continue;
      if (!hashEq(topics[2], recipientTopic)) continue;
      // B1: topics[1] is the ERC-20 sender; self-dealing logs never count.
      const sender = `0x${String(topics[1]).slice(-40)}`;
      if (!/^0x[0-9a-fA-F]{40}$/.test(sender)) continue;
      if (isForbidden(sender)) continue;
      senders.add(sender.toLowerCase());
      const v = toBigIntOrNull(log.data);
      if (v != null && v > 0n) amountRaw += v;
    }
    if (amountRaw === 0n) return fail("onchain_transfer_log_missing");
  }
  if (amountRaw < minRaw)
    return { ok: false, reason: "onchain_amount_below_minimum",
      amountRaw: amountRaw.toString(), confirmations };
  return { ok: true, reason: null, amountRaw: amountRaw.toString(), confirmations,
    senders: [...senders], blockTimeMs };
}
