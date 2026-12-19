/**
 * evmPaymentBinding.mjs — pure binding checks for native-currency EVM
 * payments (re-audit 14 F-1/F-2).
 *
 * A receipt alone proves nothing about who paid whom: the marketplace buy
 * and social mint paths previously accepted any successful tx hash (or no
 * payment at all) and rewrote ownership / recorded a mint. Callers must
 * fetch the transaction + receipt + head block from the chain RPC and pass
 * them here; this module fails closed unless sender, recipient, value,
 * success status and confirmations all bind to the expected payment.
 * Non-native currencies (ERC-20 etc.) are NOT verifiable here — callers
 * must refuse them rather than recording an unbound transfer.
 */

export const EVM_CHAIN_NATIVE_CURRENCY = {
  ETH: "ETH",
  BASE: "ETH",
  ARB: "ETH",
  OP: "ETH",
  BNB: "BNB",
  MATIC: "MATIC",
  POL: "MATIC",
  AVAX: "AVAX",
};

export function nativeCurrencyForChain(chain) {
  if (typeof chain !== "string") return null;
  return EVM_CHAIN_NATIVE_CURRENCY[chain.toUpperCase()] ?? null;
}

/** Parse a non-negative decimal string to wei (18dp). Null if malformed. */
export function decimalToWei(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    value = String(value);
  }
  if (typeof value !== "string") return null;
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(value.trim());
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(18, "0");
  return BigInt(m[1]) * 10n ** 18n + BigInt(frac || "0");
}

function hexToBigInt(v) {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v)) return null;
  try {
    return BigInt(v);
  } catch {
    return null;
  }
}

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Verify a fetched EVM payment binds to the expected transfer.
 * tx: eth_getTransactionByHash result; receipt: eth_getTransactionReceipt
 * result; headBlock: current block number (number) or null.
 * Returns { ok: true } or { ok: false, reason } — never throws.
 */
export function verifyEvmPaymentBinding({
  tx,
  receipt,
  headBlock,
  expectedFrom,
  expectedTo,
  minValueWei,
  minConfirmations = 1,
} = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!EVM_ADDR_RE.test(expectedFrom ?? "") || !EVM_ADDR_RE.test(expectedTo ?? "")) {
    return fail("Payment parties must be EVM addresses.");
  }
  if (typeof minValueWei !== "bigint" || minValueWei < 0n) {
    return fail("Payment amount is not verifiable.");
  }
  if (!tx || typeof tx !== "object") return fail("Payment transaction not found on-chain.");
  if (!receipt || typeof receipt !== "object") {
    return fail("Payment transaction not confirmed yet — wait for at least 1 confirmation.");
  }
  if (receipt.status !== "0x1") return fail("Payment transaction failed or was reverted.");
  if (String(tx.from ?? "").toLowerCase() !== expectedFrom.toLowerCase()) {
    return fail("Payment transaction sender does not match the buyer/minter.");
  }
  // Contract creations have tx.to === null; a payment must name the recipient.
  if (String(tx.to ?? "").toLowerCase() !== expectedTo.toLowerCase()) {
    return fail("Payment transaction recipient does not match the seller/creator.");
  }
  const value = hexToBigInt(tx.value);
  if (value === null) return fail("Payment transaction value is not verifiable.");
  if (value < minValueWei) return fail("Payment transaction value is below the required price.");
  const txBlock = hexToBigInt(receipt.blockNumber);
  if (txBlock === null) return fail("Payment transaction block is not verifiable.");
  if (typeof headBlock !== "number" || !Number.isFinite(headBlock)) {
    return fail("Could not verify payment confirmations.");
  }
  if (BigInt(headBlock) - txBlock < BigInt(minConfirmations)) {
    return fail(`Payment transaction has fewer than ${minConfirmations} confirmation(s) — please wait.`);
  }
  return { ok: true };
}
