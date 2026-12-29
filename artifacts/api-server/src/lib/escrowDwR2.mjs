/**
 * escrowDwR2.mjs — pure decisions for the ESC/REL/DEP/WD tranche.
 * No I/O: callers bind these decisions to atomic SQL transitions.
 */

export const WITHDRAWAL_RECORDED_MESSAGE =
  "Withdrawal request recorded. Processing has been scheduled. " +
  "On-chain submission and confirmation have not yet been verified.";

/**
 * DEP-02 exact decimal: canonical form without floating point.
 * "1", "1.0", "1.000" are one value; values differing beyond float64
 * precision stay distinct. Bounds match numeric(36,18) storage:
 * at most 18 integer and 18 fractional digits. Returns null if invalid.
 */
export function canonicalDecimal(value) {
  const v = String(value ?? "").trim();
  const m = /^(0|[1-9]\d*)(?:\.(\d{1,18}))?$/.exec(v);
  if (!m || m[1].length > 18) return null;
  const frac = (m[2] ?? "").replace(/0+$/, "");
  return frac ? `${m[1]}.${frac}` : m[1];
}

export function exactDecimalEqual(a, b) {
  const ca = canonicalDecimal(a), cb = canonicalDecimal(b);
  return ca !== null && cb !== null && ca === cb;
}

/** DEP-02: canonical EVM wallet identity is lowercase; anything else fails. */
export function canonicalEvmWallet(value) {
  const v = String(value ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) {
    throw new Error("Invalid EVM wallet address.");
  }
  return v.toLowerCase();
}

/**
 * DEP-01: event-level deposit identity. One transaction may carry many
 * transfers (ERC-20 Transfer logs, internal calls); dedup must key the
 * EVENT, not the transaction. eventIndex is the log index (>= 0) for log
 * events, or -1 for the single native value transfer of a transaction.
 * Recipient, asset and amount are bound into the identity so a replay
 * naming a different recipient/asset/amount is a different (and, at the
 * credit site, refused) claim rather than a silent match.
 */
export function depositEventIdentity(input) {
  const chainId = input?.chainId;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error("Deposit event refused: invalid chain ID.");
  }
  const txHash = String(input?.txHash ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
    throw new Error("Deposit event refused: invalid transaction hash.");
  }
  const eventIndex = input?.eventIndex;
  if (!Number.isSafeInteger(eventIndex) || eventIndex < -1) {
    throw new Error(
      "Deposit event refused: eventIndex (log index, or -1 for the native transfer) is required.",
    );
  }
  const recipient = canonicalEvmWallet(input?.recipient);
  const asset = String(input?.asset ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{2,12}$/.test(asset)) {
    throw new Error("Deposit event refused: invalid asset.");
  }
  const amount = String(input?.amount ?? "").trim();
  const amountKey = canonicalDecimal(amount);
  if (amountKey === null || amountKey === "0") {
    throw new Error("Deposit event refused: amount must be a positive decimal within numeric(36,18).");
  }
  return {
    chainId, txHash, eventIndex, recipient, asset, amount,
    key: `evm-deposit:${chainId}:${txHash}:${eventIndex}:${recipient}:${asset}:${amountKey}`,
  };
}

/**
 * REL-01: legal settlement-journal transitions. Terminal states have no
 * outgoing edge; a duplicate or stale mark is refused, never applied.
 * "withheld" (signed, deliberately not broadcast) may only be superseded
 * by operator reconciliation — it must never silently become submitted.
 */
const SETTLEMENT_TRANSITIONS = {
  signed_unknown: ["submitted", "withheld", "confirmed", "reverted", "superseded"],
  submitted: ["confirmed", "reverted", "superseded"],
  withheld: ["superseded"],
  confirmed: [],
  reverted: [],
  superseded: [],
};

export function settlementTransitionDecision(from, to) {
  const allowedFrom = Object.entries(SETTLEMENT_TRANSITIONS)
    .filter(([, targets]) => targets.includes(to))
    .map(([state]) => state);
  if (allowedFrom.length === 0) {
    return { allowed: false, code: "REL_UNKNOWN_STATUS", allowedFrom };
  }
  if (from != null && !(SETTLEMENT_TRANSITIONS[from] ?? []).includes(to)) {
    return { allowed: false, code: "REL_STALE_TRANSITION", allowedFrom };
  }
  return { allowed: true, allowedFrom };
}

/**
 * WD-01: which journal states a restarted worker may resume.
 * Only "reserved" proves nothing was transmitted: the broadcast guard
 * flips the row to "broadcasting" durably BEFORE bytes leave the
 * process, so broadcasting/broadcast/confirmed rows are uncertain or
 * done and must never be blindly rebroadcast. no_broadcast is terminal.
 */
export function withdrawalResumeDecision(attemptState) {
  if (attemptState === "reserved") return { allowed: true, action: "claim_and_process" };
  if (attemptState === "broadcasting" || attemptState === "broadcast") {
    return { allowed: false, action: "reconcile_on_chain", code: "WD_UNCERTAIN_NO_REBROADCAST" };
  }
  return { allowed: false, action: "none", code: "WD_ATTEMPT_TERMINAL" };
}
