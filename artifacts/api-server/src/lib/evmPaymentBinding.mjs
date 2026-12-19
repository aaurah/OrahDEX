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

export const EVM_CHAIN_IDS = {
  ETH: 1, BASE: 8453, ARB: 42161, OP: 10,
  BNB: 56, MATIC: 137, POL: 137, AVAX: 43114,
};

export function chainIdForChain(chain) {
  if (typeof chain !== "string") return null;
  return EVM_CHAIN_IDS[chain.toUpperCase()] ?? null;
}

/**
 * Re-audit 15 B3: a payment tx was a bearer voucher of unlimited age —
 * any old transfer from buyer to seller of >= price could be presented
 * for a later listing/mint. Payments must now be fresh: the tx block
 * timestamp must be within this window of the chain head timestamp.
 * One hour leaves room to pay, wait for confirmations, sign, submit and
 * retry a failed submission without paying again.
 */
export const PAYMENT_TX_MAX_AGE_SECONDS = 3600;

/**
 * Required confirmations before a payment can be claimed. One
 * confirmation is reorg-unsafe: a payment could be claimed, ownership
 * moved, then the payment block reorged away. Counts are roughly
 * 1-2 minutes of chain time per network.
 */
export const PAYMENT_CONFIRMATIONS_BY_CHAIN = {
  ETH: 6, BASE: 12, ARB: 12, OP: 12, BNB: 15, MATIC: 30, POL: 30, AVAX: 6,
};

export function requiredConfirmationsForChain(chain) {
  if (typeof chain !== "string") return null;
  return PAYMENT_CONFIRMATIONS_BY_CHAIN[chain.toUpperCase()] ?? null;
}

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

/** Standard confirmation count: tx block itself counts as 1. */
export function confirmationCount(headBlock, txBlock) {
  if (!Number.isFinite(headBlock) || !Number.isFinite(txBlock)) return null;
  return headBlock - txBlock + 1;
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
  expectedChainId = null,
  rpcChainId = null,
  txBlockTimestamp = null,
  headBlockTimestamp = null,
  maxAgeSeconds = null,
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
  // NFT06: confirmations = head - txBlock + 1 (the tx block itself is
  // confirmation 1), matching viem/wagmi waitForTransactionReceipt on the
  // frontend. The old head-txBlock count demanded one extra block.
  if (BigInt(headBlock) - txBlock + 1n < BigInt(minConfirmations)) {
    return fail(`Payment transaction has fewer than ${minConfirmations} confirmation(s) — please wait.`);
  }
  // B3: the RPC we queried must actually be the chain being paid on, and
  // a typed tx naming a different chainId must not verify here.
  if (expectedChainId !== null) {
    if (typeof rpcChainId !== "number" || rpcChainId !== expectedChainId) {
      return fail("Payment chain could not be verified (RPC chainId mismatch).");
    }
    const txChainId = hexToBigInt(tx.chainId);
    if (tx.chainId != null && txChainId === null) {
      return fail("Payment transaction chainId is not verifiable.");
    }
    if (txChainId !== null && txChainId !== BigInt(expectedChainId)) {
      return fail("Payment transaction was made on a different chain.");
    }
  }
  // B3 freshness: bound the tx age against the chain head timestamp so an
  // old transfer cannot be replayed as payment for a new purchase. Fail
  // closed when timestamps cannot be established.
  if (maxAgeSeconds !== null) {
    if (typeof txBlockTimestamp !== "number" || !Number.isFinite(txBlockTimestamp) ||
        typeof headBlockTimestamp !== "number" || !Number.isFinite(headBlockTimestamp)) {
      return fail("Payment transaction age could not be verified.");
    }
    const age = headBlockTimestamp - txBlockTimestamp;
    if (age < -300) {
      return fail("Payment transaction timestamp is in the future; refusing.");
    }
    if (age > maxAgeSeconds) {
      return fail(
        `Payment transaction is too old (${Math.floor(age / 60)} minutes; limit ${Math.floor(maxAgeSeconds / 60)}). ` +
        "Pay again for this purchase — do not reuse an earlier transfer.",
      );
    }
  }
  return { ok: true };
}
