// H1 (REAUDIT29): HTLC recovery evidence verification — pure, fail-closed.
//
// The /api/bridge/evm-lock-info route must never offer refund calldata
// from an arbitrary contract call, a failed/pending/reorged receipt, or
// calldata that does not bind to the stored lock. Every check here is
// positive proof; missing/malformed evidence rejects, never defaults.
//
// Contract shape (OrahDEXHTLC.sol):
//   lockETH(bytes32 id, bytes32 secretHash, address recipient,
//           uint256 timelockUnix) payable          selector 0xce4bd42a
//   lockToken(bytes32 id, bytes32 secretHash, address token,
//             uint256 amount, address recipient,
//             uint256 timelockUnix)                selector 0x2f13d0fe
//   refund(bytes32 id)  (sender-only, >= timelock) selector 0x7249fbb6
//   event Locked(bytes32 indexed id, address indexed sender,
//                address indexed recipient, address token, uint256 amount,
//                bytes32 secretHash, uint256 timelockUnix)
// The 1-param escrow lockETH(bytes32) (0x77ffd451) is a different
// contract and is deliberately NOT accepted as an HTLC lock.

export const HTLC_LOCK_ETH_SELECTOR = "0xce4bd42a";
export const HTLC_LOCK_TOKEN_SELECTOR = "0x2f13d0fe";
export const HTLC_REFUND_SELECTOR = "0x7249fbb6";
export const HTLC_LOCKED_TOPIC =
  "0x14442dbf5e9aa943f3b7681bdf4e57c3256930c69ccc137263150f7e01bd51cf";
export const HTLC_MIN_CONFIRMATIONS = 3;

export const HTLC_RECOVERY_CHAINS = Object.freeze({
  1:        { name: "Ethereum",        nativeSymbol: "ETH", explorerBase: "https://etherscan.io" },
  11155111: { name: "Sepolia (testnet)", nativeSymbol: "ETH", explorerBase: "https://sepolia.etherscan.io" },
  137:      { name: "Polygon",         nativeSymbol: "POL", explorerBase: "https://polygonscan.com" },
  56:       { name: "BNB Chain",       nativeSymbol: "BNB", explorerBase: "https://bscscan.com" },
  8453:     { name: "Base",            nativeSymbol: "ETH", explorerBase: "https://basescan.org" },
  42161:    { name: "Arbitrum One",    nativeSymbol: "ETH", explorerBase: "https://arbiscan.io" },
});

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export function isEvmAddress(value) {
  return typeof value === "string" && ADDRESS_RE.test(value);
}
function eqAddr(a, b) {
  return isEvmAddress(a) && isEvmAddress(b)
    && a.toLowerCase() === b.toLowerCase();
}
function isNonZeroAddress(value) {
  return isEvmAddress(value) && value.toLowerCase() !== ZERO_ADDRESS;
}
function toBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

/** Strictly decode a lockETH/lockToken call. Exact length, exact words. */
export function parseHtlcLockCalldata(input) {
  const fail = (reason) => ({ ok: false, reason });
  if (typeof input !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(input)) {
    return fail("calldata_malformed");
  }
  const hex = input.slice(2).toLowerCase();
  const selector = "0x" + hex.slice(0, 8);
  const words = [];
  for (let i = 8; i < hex.length; i += 64) words.push(hex.slice(i, i + 64));
  const wordAddress = (w) => {
    // Address word: 12 zero bytes of padding + 20 address bytes.
    if (!w || w.length !== 64 || !/^0{24}[0-9a-f]{40}$/.test(w)) return null;
    return "0x" + w.slice(24);
  };
  const wordUint = (w) => (w && w.length === 64 ? BigInt("0x" + w) : null);

  let kind; let token = null; let amount = null;
  let recipient; let timelockUnix;
  if (selector === HTLC_LOCK_ETH_SELECTOR) {
    if (words.length !== 4) return fail("calldata_length_invalid");
    kind = "native";
    recipient = wordAddress(words[2]);
    timelockUnix = wordUint(words[3]);
  } else if (selector === HTLC_LOCK_TOKEN_SELECTOR) {
    if (words.length !== 6) return fail("calldata_length_invalid");
    kind = "token";
    token = wordAddress(words[2]);
    amount = wordUint(words[3]);
    recipient = wordAddress(words[4]);
    timelockUnix = wordUint(words[5]);
    if (!isNonZeroAddress(token)) return fail("calldata_token_invalid");
    if (amount === null || amount <= 0n) return fail("calldata_amount_invalid");
  } else {
    return fail("calldata_selector_not_htlc_lock");
  }
  const lockId = "0x" + words[0];
  const secretHash = "0x" + words[1];
  if (!HASH_RE.test(lockId) || /^0x0{64}$/.test(lockId)) return fail("calldata_lock_id_invalid");
  if (!HASH_RE.test(secretHash) || /^0x0{64}$/.test(secretHash)) return fail("calldata_secret_hash_invalid");
  if (!isNonZeroAddress(recipient)) return fail("calldata_recipient_invalid");
  if (timelockUnix === null || timelockUnix <= 0n
      || timelockUnix > BigInt(Number.MAX_SAFE_INTEGER)) {
    return fail("calldata_timelock_invalid");
  }
  return {
    ok: true, kind, selector, lockId, secretHash,
    recipient, token, amount, timelockUnix: Number(timelockUnix),
  };
}

/**
 * Verify tx + receipt evidence before any lock state is trusted:
 * approved contract, lock selector/calldata, receipt success, tx/receipt
 * identity, canonical block hash, and >= HTLC_MIN_CONFIRMATIONS.
 * `canonicalBlockHash` is the hash of the block at receipt.blockNumber
 * on the canonical chain; `headBlockNumber` is the current head.
 */
export function verifyHtlcLockReceipt({
  tx, receipt, approvedContract, canonicalBlockHash, headBlockNumber,
} = {}) {
  const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  if (!isNonZeroAddress(approvedContract)) return fail("approved_contract_unconfigured");
  if (!tx || typeof tx !== "object") return fail("tx_missing");
  if (!eqAddr(tx.to, approvedContract)) return fail("tx_recipient_not_approved_contract");
  if (!isNonZeroAddress(tx.from)) return fail("tx_sender_invalid");
  if (typeof tx.hash !== "string" || !HASH_RE.test(tx.hash)) return fail("tx_hash_invalid");
  const txBlock = toBigInt(tx.blockNumber);
  if (txBlock === null || typeof tx.blockHash !== "string" || !HASH_RE.test(tx.blockHash)) {
    return fail("tx_not_mined");
  }
  const parsed = parseHtlcLockCalldata(tx.input);
  if (!parsed.ok) return fail(parsed.reason);
  const txValue = toBigInt(tx.value ?? 0n);
  if (txValue === null) return fail("tx_value_invalid");
  if (parsed.kind === "native" && txValue <= 0n) return fail("tx_value_missing_for_native_lock");
  if (parsed.kind === "token" && txValue !== 0n) return fail("tx_value_unexpected_for_token_lock");

  if (!receipt || typeof receipt !== "object") return fail("receipt_missing");
  if (typeof receipt.transactionHash !== "string"
      || receipt.transactionHash.toLowerCase() !== tx.hash.toLowerCase()) {
    return fail("receipt_tx_mismatch");
  }
  // viem reports "success"/"reverted"; raw RPC reports 0x1/0x0. Only an
  // explicit success passes — anything else (incl. missing) fails closed.
  const status = receipt.status;
  if (!(status === "success" || status === 1 || status === 1n || status === "0x1")) {
    return fail("receipt_not_successful");
  }
  if (!eqAddr(receipt.to, approvedContract)) return fail("receipt_recipient_mismatch");
  if (!eqAddr(receipt.from, tx.from)) return fail("receipt_sender_mismatch");
  const receiptBlock = toBigInt(receipt.blockNumber);
  if (receiptBlock === null || receiptBlock !== txBlock) return fail("receipt_block_mismatch");
  if (typeof receipt.blockHash !== "string" || !HASH_RE.test(receipt.blockHash)
      || receipt.blockHash.toLowerCase() !== tx.blockHash.toLowerCase()) {
    return fail("receipt_block_hash_mismatch");
  }
  if (typeof canonicalBlockHash !== "string" || !HASH_RE.test(canonicalBlockHash)
      || canonicalBlockHash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    return fail("receipt_not_canonical");
  }
  const head = toBigInt(headBlockNumber);
  if (head === null || head < receiptBlock) return fail("head_block_unknown");
  const confirmations = head - receiptBlock + 1n;
  if (confirmations < BigInt(HTLC_MIN_CONFIRMATIONS)) {
    return fail("insufficient_confirmations", { confirmations: Number(confirmations) });
  }

  // The Locked event emitted by the approved contract in this receipt
  // must bind id/sender/recipient/token/amount/secretHash/timelock.
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  const locked = logs.filter((log) => log
    && eqAddr(log.address, approvedContract)
    && Array.isArray(log.topics) && log.topics.length === 4
    && typeof log.topics[0] === "string"
    && log.topics[0].toLowerCase() === HTLC_LOCKED_TOPIC);
  if (locked.length !== 1) return fail("locked_event_missing_or_ambiguous");
  const log = locked[0];
  const topicAddress = (t) => (typeof t === "string"
    && /^0x0{24}[0-9a-fA-F]{40}$/.test(t) ? "0x" + t.slice(26) : null);
  if (typeof log.topics[1] !== "string"
      || log.topics[1].toLowerCase() !== parsed.lockId.toLowerCase()) {
    return fail("locked_event_id_mismatch");
  }
  if (!eqAddr(topicAddress(log.topics[2]), tx.from)) return fail("locked_event_sender_mismatch");
  if (!eqAddr(topicAddress(log.topics[3]), parsed.recipient)) {
    return fail("locked_event_recipient_mismatch");
  }
  if (typeof log.data !== "string" || !/^0x[0-9a-fA-F]{256}$/.test(log.data)) {
    return fail("locked_event_data_malformed");
  }
  const dataWords = [0, 1, 2, 3].map((i) => log.data.slice(2 + i * 64, 2 + (i + 1) * 64));
  const eventToken = /^0{24}[0-9a-fA-F]{40}$/.test(dataWords[0])
    ? "0x" + dataWords[0].slice(24) : null;
  const eventAmount = BigInt("0x" + dataWords[1]);
  const eventSecretHash = "0x" + dataWords[2].toLowerCase();
  const eventTimelock = BigInt("0x" + dataWords[3]);
  const expectedToken = parsed.kind === "native" ? ZERO_ADDRESS : parsed.token;
  const expectedAmount = parsed.kind === "native" ? txValue : parsed.amount;
  if (!eqAddr(eventToken, expectedToken)) return fail("locked_event_token_mismatch");
  if (eventAmount !== expectedAmount || eventAmount <= 0n) return fail("locked_event_amount_mismatch");
  if (eventSecretHash !== parsed.secretHash.toLowerCase()) return fail("locked_event_secret_hash_mismatch");
  if (eventTimelock !== BigInt(parsed.timelockUnix)) return fail("locked_event_timelock_mismatch");

  return {
    ok: true,
    parsed,
    sender: tx.from,
    amount: expectedAmount,
    confirmations: Number(confirmations),
    blockNumber: Number(receiptBlock),
  };
}

/**
 * Bind getLock() state to the verified tx/calldata and decide refund
 * eligibility. `lock` is the getLock tuple
 * [sender, recipient, token, amount, secretHash, timelockUnix, revealed,
 * refunded] or an object with those fields. Unknown/mismatched state is
 * never refundable; expiry follows the contract (now >= timelockUnix).
 */
export function bindHtlcLockState({ verified, lock, nowSecs } = {}) {
  const fail = (reason) => ({ ok: false, reason, canRefund: false, isExpired: null });
  if (!verified?.ok || !verified.parsed) return fail("receipt_not_verified");
  const fields = Array.isArray(lock)
    ? { sender: lock[0], recipient: lock[1], token: lock[2], amount: lock[3],
        secretHash: lock[4], timelockUnix: lock[5], revealed: lock[6], refunded: lock[7] }
    : lock;
  if (!fields || typeof fields !== "object") return fail("lock_state_missing");
  const { parsed } = verified;
  if (!eqAddr(fields.sender, verified.sender)) return fail("lock_sender_mismatch");
  if (!eqAddr(fields.recipient, parsed.recipient)) return fail("lock_recipient_mismatch");
  const expectedToken = parsed.kind === "native" ? ZERO_ADDRESS : parsed.token;
  if (!eqAddr(fields.token, expectedToken)) return fail("lock_token_mismatch");
  const amount = toBigInt(fields.amount);
  if (amount === null || amount <= 0n || amount !== verified.amount) {
    return fail("lock_amount_mismatch");
  }
  if (typeof fields.secretHash !== "string"
      || fields.secretHash.toLowerCase() !== parsed.secretHash.toLowerCase()) {
    return fail("lock_secret_hash_mismatch");
  }
  const timelock = toBigInt(fields.timelockUnix);
  if (timelock === null || timelock !== BigInt(parsed.timelockUnix)) {
    return fail("lock_timelock_mismatch");
  }
  if (typeof fields.revealed !== "boolean" || typeof fields.refunded !== "boolean") {
    return fail("lock_flags_malformed");
  }
  const now = typeof nowSecs === "number" && Number.isFinite(nowSecs)
    ? Math.floor(nowSecs) : null;
  if (now === null) return fail("clock_unknown");
  const isExpired = now >= parsed.timelockUnix;
  return {
    ok: true,
    sender: fields.sender,
    recipient: fields.recipient,
    token: fields.token,
    amount,
    timelockUnix: parsed.timelockUnix,
    revealed: fields.revealed,
    refunded: fields.refunded,
    isExpired,
    canRefund: isExpired && fields.revealed === false && fields.refunded === false,
  };
}

/** Refund calldata for a verified lock id — refund selector only. */
export function htlcRefundCalldata(lockId) {
  if (typeof lockId !== "string" || !HASH_RE.test(lockId)) return null;
  return HTLC_REFUND_SELECTOR + lockId.slice(2).toLowerCase();
}
