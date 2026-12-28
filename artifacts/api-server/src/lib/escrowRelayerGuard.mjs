// ER-01/ER-02/ER-04/R24-A1 pure guards. No I/O: callers supply on-chain
// state and durable-journal rows, so every refusal is unit-testable mocked.
const SCALE = 10n ** 18n;
const addr = (v) => String(v ?? "").toLowerCase();
const isAddr = (v) => /^0x[0-9a-f]{40}$/.test(addr(v));

/**
 * ER-02: bind signer policy context to the actual on-chain orders and the
 * exact transaction amounts. A planner supplying inconsistent context and
 * transaction parameters is refused before signing.
 * buyOrder/sellOrder: {maker, baseToken, quoteToken, remainingBaseAmount,
 * remainingEscrowAmount, limitPriceX18, expiresAt, side, active}
 */
export function validateSettlementBinding(p) {
  const fail = (m) => { throw new Error(`Settlement binding refused: ${m}`); };
  const [symBase, symQuote] = String(p.symbol ?? "").split("/");
  if (!symBase || !symQuote || symBase !== p.base || symQuote !== p.quote) fail("symbol does not match base/quote");
  if (!isAddr(p.buyerAddress) || !isAddr(p.sellerAddress)) fail("buyer/seller address invalid");
  if (addr(p.buyerAddress) === addr(p.sellerAddress)) fail("buyer and seller must differ");
  if (addr(p.buyOrderKey) === addr(p.sellOrderKey)) fail("buy/sell order keys must differ");
  const baseAmount = BigInt(p.baseAmountRaw);
  const gross = BigInt(p.grossQuoteAmountRaw);
  const fillPrice = BigInt(p.fillPriceRaw);
  if (baseAmount <= 0n || gross <= 0n || fillPrice <= 0n) fail("amounts and fill price must be positive");
  for (const [label, order, maker, side] of [
    ["buy", p.buyOrder, p.buyerAddress, 0],
    ["sell", p.sellOrder, p.sellerAddress, 1],
  ]) {
    if (!order) fail(`${label} on-chain order missing`);
    if (addr(order.maker) !== addr(maker)) fail(`${label} on-chain maker does not match policy context`);
    if (Number(order.side) !== side) fail(`${label} on-chain side mismatch`);
    if (addr(order.baseToken) !== addr(p.baseTokenAddress)) fail(`${label} base token does not match pair`);
    if (addr(order.quoteToken) !== addr(p.quoteTokenAddress)) fail(`${label} quote token does not match pair`);
    if (!order.active) fail(`${label} on-chain order is not active`);
    if (Number(order.expiresAt) <= Number(p.nowSeconds)) fail(`${label} on-chain order expired`);
    if (BigInt(order.remainingBaseAmount) < baseAmount) fail(`${label} remaining base below fill`);
  }
  // Buyer escrow must cover gross; seller escrow is the base itself.
  if (BigInt(p.buyOrder.remainingEscrowAmount) < gross) fail("buy escrow below gross quote");
  if (BigInt(p.sellOrder.remainingEscrowAmount) < baseAmount) fail("sell escrow below base amount");
  // Gross must respect both signed limit prices (buyer floor, seller ceil,
  // mirroring planEvmOrderbookFill / contract bounds).
  const buyerMax = baseAmount * BigInt(p.buyOrder.limitPriceX18) / SCALE;
  const sellerMin = (baseAmount * BigInt(p.sellOrder.limitPriceX18) + SCALE - 1n) / SCALE;
  if (gross > buyerMax) fail("gross exceeds buyer limit price");
  if (gross < sellerMin) fail("gross below seller limit price");
  // Gross must be the capped amount at the policy fill price (<=1 wei quote
  // rounding), so caps computed from fillPrice bound the actual transaction.
  const expectedScaled = baseAmount * fillPrice;
  const grossScaled = gross * SCALE;
  const diff = grossScaled > expectedScaled ? grossScaled - expectedScaled : expectedScaled - grossScaled;
  if (diff > SCALE) fail("gross does not match fill price used for caps");
  return true;
}

/** Supplied aggregate priors must not undercount authoritative DB priors. */
export function assertPriorsNotUndercounted(supplied, authoritative) {
  for (const key of ["buyer", "seller", "system"]) {
    const s = supplied?.[key];
    const a = authoritative?.[key];
    if (s == null || a == null || s === "unknown" || a === "unknown") {
      throw new Error(`Settlement aggregate prior unknown for ${key}; failing closed`);
    }
    // Decimal strings at 18dp via scaled bigint comparison.
    const parse = (v) => {
      const [w, f = ""] = String(v).split(".");
      if (!/^\d+$/.test(w) || !/^\d*$/.test(f)) throw new Error(`Invalid aggregate prior for ${key}`);
      return BigInt(w) * SCALE + BigInt(f.padEnd(18, "0").slice(0, 18) || "0");
    };
    if (parse(s) < parse(a)) {
      throw new Error(`Settlement aggregate prior undercounts authoritative exposure for ${key}`);
    }
  }
  return true;
}

/**
 * ER-01: retain proof, THEN recheck policy, THEN broadcast — no await
 * between the final policy check and invoking send.
 */
export async function broadcastAfterProof({ retainProof, assertPolicy, send }) {
  await retainProof();
  assertPolicy();
  return send();
}

/**
 * ER-04/ER-R03: decide whether a new relayer nonce may be allocated
 * given durable journal rows that are not terminally reconciled.
 * rows: [{nonce, status, txState}] where txState is the FINALITY of the
 * journalled hash: "confirmed" | "reverted" (receipt at depth — the
 * only states that clear a row), "mempool" | "confirming" (known but
 * not final — never superseded), "not_found" | "unknown". A legacy
 * txFound:true only proves the hash is known somewhere (mempool), and
 * an advanced pending nonce alone proves some other transaction
 * consumed the nonce, not that this settlement is final: neither
 * clears a row. Withheld rows block unless the hash is nevertheless
 * terminally confirmed/reverted on-chain. Every row is examined in
 * nonce order; the first unresolved row blocks.
 * Returns {allowed, clear:[nonces], clearStates:{nonce:terminalStatus}}.
 */
export function decideNonceAllocation({ rows, chainPendingNonce }) {
  const clear = [];
  const clearStates = {};
  const ordered = [...(rows ?? [])].sort((a, b) => Number(a.nonce) - Number(b.nonce));
  for (const row of ordered) {
    const nonce = Number(row.nonce);
    const txState = row.txState ?? (row.txFound ? "mempool" : "not_found");
    if (txState === "confirmed" || txState === "reverted") {
      clear.push(nonce); clearStates[nonce] = txState; continue;
    }
    if (row.status === "withheld") {
      return { allowed: false, clear, clearStates, reason: `withheld signed settlement at nonce ${nonce} requires operator reconciliation before nonce reuse` };
    }
    const detail = txState === "mempool" || txState === "confirming"
      ? "known on-chain but not final"
      : Number(chainPendingNonce) > nonce
        ? "pending nonce advanced without finality for this hash"
        : "outcome unknown";
    return { allowed: false, clear, clearStates, reason: `unresolved settlement submission at nonce ${nonce}; ${detail}, refusing new nonce allocation` };
  }
  return { allowed: true, clear, clearStates, reason: null };
}

/** R24-A1: classify duplicate funding consumption from DB errors. */
export function isFundingRefUniqueViolation(error) {
  const text = `${error?.message ?? ""} ${error?.detail ?? ""} ${error?.constraint ?? ""}`;
  return text.includes("orders_evm_funding_ref_uidx");
}

/**
 * ER-R01: cumulative executed notional is known ONLY when verified
 * settlement events account for the ENTIRE cumulative filled quantity.
 * A single event's gross, or filled x limit price (a sell fill can
 * execute above its limit), undercounts. Incomplete evidence is
 * unknown (null) so cap admission fails closed, never a lower bound
 * dressed up as a total.
 * events: [{settlementId?, baseAmountRaw, grossQuoteAmountRaw, verified}]
 */
export function reconstructCumulativeExecutedNotional({ cumulativeFilledRaw, events }) {
  const cumulative = BigInt(cumulativeFilledRaw ?? 0n);
  if (cumulative < 0n) return { known: false, totalRaw: null };
  if (cumulative === 0n) {
    return (events ?? []).length === 0
      ? { known: true, totalRaw: 0n }
      : { known: false, totalRaw: null };
  }
  const seen = new Set();
  let baseSum = 0n, grossSum = 0n;
  for (const event of events ?? []) {
    if (!event?.verified) return { known: false, totalRaw: null };
    const id = event.settlementId ? String(event.settlementId).toLowerCase() : null;
    if (id) {
      if (seen.has(id)) return { known: false, totalRaw: null };
      seen.add(id);
    }
    const base = BigInt(event.baseAmountRaw ?? 0n);
    const gross = BigInt(event.grossQuoteAmountRaw ?? 0n);
    if (base <= 0n || gross <= 0n) return { known: false, totalRaw: null };
    baseSum += base; grossSum += gross;
  }
  return baseSum === cumulative
    ? { known: true, totalRaw: grossSum }
    : { known: false, totalRaw: null };
}

/**
 * ER-R01/R02: total to persist when one verified event is reconciled
 * against a row. Exact only when (a) it is the order's first and only
 * fill so far, (b) a known prior total plus this event exactly reaches
 * the cumulative filled quantity, or (c) replay: the cumulative fill
 * was already recorded with a known total, which is preserved verbatim
 * (never overwritten with this event's gross or NULL). Otherwise null.
 */
export function recoveredExecutedTotalRaw(p) {
  const previousFilled = BigInt(p.previousFilledRaw ?? 0n);
  const cumulative = BigInt(p.cumulativeFilledRaw ?? 0n);
  const eventBase = BigInt(p.eventBaseRaw ?? 0n);
  const eventGross = BigInt(p.eventGrossRaw ?? 0n);
  const previousTotal = p.previousTotalRaw == null ? null : BigInt(p.previousTotalRaw);
  if (eventBase <= 0n || eventGross <= 0n || cumulative < eventBase) return null;
  if (previousFilled === cumulative && previousTotal !== null) return previousTotal;
  if (previousFilled === 0n && cumulative === eventBase) return eventGross;
  if (previousTotal !== null && previousFilled + eventBase === cumulative) {
    return previousTotal + eventGross;
  }
  return null;
}

const IN_FLIGHT_STATUSES = new Set(["pending", "processing", "settlement_pending"]);

/**
 * ER-R02: shared reconciliation plan for a verified settlement event
 * against one stored order row, used by receipt recovery and the
 * wallet retry-sync alike so neither path is weaker. Quarantined rows
 * are never touched; in-flight rows only reconcile under their own
 * retained proof; cancelled rows are preserved (a receipt never
 * reopens or re-totals them); an inactive escrow with a remainder is
 * NOT inferred cancelled; filled quantity never decreases; an existing
 * txid/matched link (a newer fill) is preserved; totals follow
 * recoveredExecutedTotalRaw (exact or NULL, replay-idempotent).
 * Returns {action:"update"|"preserve"|"reject", reason?, status?,
 * totalRaw?} — totalRaw null means unknown, persist NULL.
 */
export function planRecoveredOrderUpdate(p) {
  const row = p.row ?? {};
  const status = String(row.status ?? "");
  if (status === "recovery_quarantined") {
    return { action: "reject", reason: "quarantined order requires signed activation, not settlement sync" };
  }
  const ownProof = row.txid != null && p.txHash != null &&
    String(row.txid).toLowerCase() === String(p.txHash).toLowerCase();
  if (IN_FLIGHT_STATUSES.has(status) && !ownProof) {
    return { action: "reject", reason: "in-flight settlement owned by another proof" };
  }
  if (!["open", "filled", "cancelled", ...IN_FLIGHT_STATUSES].includes(status)) {
    return { action: "reject", reason: `order status ${status || "unknown"} is not reconcilable` };
  }
  const original = BigInt(p.originalRaw ?? 0n);
  const remaining = BigInt(p.remainingRaw ?? 0n);
  if (original <= 0n || remaining < 0n || remaining > original) {
    return { action: "reject", reason: "confirmed escrow amounts are inconsistent" };
  }
  const cumulative = original - remaining;
  const previousFilled = BigInt(p.previousFilledRaw ?? 0n);
  if (cumulative < previousFilled) {
    return { action: "reject", reason: "confirmed state would decrease a recorded fill" };
  }
  if (status === "cancelled") return { action: "preserve", reason: "cancelled order preserved" };
  if (!p.active && remaining > 0n) {
    return { action: "reject", reason: "inactive escrow requires verified cancellation recovery" };
  }
  const totalRaw = p.receiptSuccess === false
    ? (p.previousTotalRaw == null ? null : BigInt(p.previousTotalRaw))
    : recoveredExecutedTotalRaw({
        previousFilledRaw: previousFilled,
        previousTotalRaw: p.previousTotalRaw ?? null,
        cumulativeFilledRaw: cumulative,
        eventBaseRaw: p.eventBaseRaw,
        eventGrossRaw: p.eventGrossRaw,
      });
  return {
    action: "update",
    status: remaining === 0n ? "filled" : "open",
    cumulativeFilledRaw: cumulative,
    totalRaw,
    preserveTxid: row.txid != null && !ownProof,
    preserveMatchedOrderId: row.matchedOrderId != null &&
      String(row.matchedOrderId) !== String(p.counterOrderId ?? ""),
  };
}

/**
 * ER-R04: truthful broadcast evidence. Signed/withheld was never
 * broadcast; a lost send response is unknown (neither true nor false);
 * submitted/confirmed/reverted really reached the network.
 */
export function classifySettlementEvidence(state) {
  switch (state) {
    case "not_signed": return { evidenceState: "not_signed", wasRealBroadcast: false };
    case "signed": return { evidenceState: "signed", wasRealBroadcast: false };
    case "withheld": return { evidenceState: "withheld", wasRealBroadcast: false };
    case "unknown": return { evidenceState: "unknown", wasRealBroadcast: null };
    case "submitted": return { evidenceState: "submitted", wasRealBroadcast: true };
    case "confirmed": return { evidenceState: "confirmed", wasRealBroadcast: true };
    case "reverted": return { evidenceState: "reverted", wasRealBroadcast: true };
    default: return { evidenceState: "unknown", wasRealBroadcast: null };
  }
}
