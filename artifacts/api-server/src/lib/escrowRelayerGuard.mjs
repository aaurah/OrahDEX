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
 * ER-04: decide whether a new relayer nonce may be allocated given durable
 * journal rows that are not terminally reconciled.
 * rows: [{nonce, status, txFound}] txFound = chain knows the hash.
 * Returns {allowed, clear:[nonces superseded/found]} — caller persists clears.
 */
export function decideNonceAllocation({ rows, chainPendingNonce }) {
  const clear = [];
  for (const row of rows ?? []) {
    const nonce = Number(row.nonce);
    if (row.status === "withheld") {
      return { allowed: false, clear, reason: `withheld signed settlement at nonce ${nonce} requires operator reconciliation before nonce reuse` };
    }
    if (row.txFound) { clear.push(nonce); continue; }
    if (Number(chainPendingNonce) > nonce) { clear.push(nonce); continue; }
    return { allowed: false, clear, reason: `unresolved settlement submission at nonce ${nonce}; outcome unknown, refusing new nonce allocation` };
  }
  return { allowed: true, clear, reason: null };
}

/** R24-A1: classify duplicate funding consumption from DB errors. */
export function isFundingRefUniqueViolation(error) {
  const text = `${error?.message ?? ""} ${error?.detail ?? ""} ${error?.constraint ?? ""}`;
  return text.includes("orders_evm_funding_ref_uidx");
}
