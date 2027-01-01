// H1 (REAUDIT29): HTLC recovery signing guard — pure + provider-injected
// so it is behaviourally testable without a browser wallet.
//
// A refund may only be signed when ALL of these hold, verified against
// the wallet that will actually sign (not just UI state):
//   - server says canRefund with refund(bytes32) calldata for this lockId
//   - the signing account IS the lock sender (contract is sender-only)
//   - the wallet is on the lock's chain (switch, then re-verify)
// Unknown chain / sender / calldata shape blocks; nothing defaults to
// Ethereum or to whichever account happens to be selected.

export const HTLC_REFUND_SELECTOR = "0x7249fbb6";

export const HTLC_RECOVERY_CHAINS = Object.freeze({
  1:        { name: "Ethereum",          nativeSymbol: "ETH", explorerBase: "https://etherscan.io" },
  11155111: { name: "Sepolia (testnet)", nativeSymbol: "ETH", explorerBase: "https://sepolia.etherscan.io" },
  137:      { name: "Polygon",           nativeSymbol: "POL", explorerBase: "https://polygonscan.com" },
  56:       { name: "BNB Chain",         nativeSymbol: "BNB", explorerBase: "https://bscscan.com" },
  8453:     { name: "Base",              nativeSymbol: "ETH", explorerBase: "https://basescan.org" },
  42161:    { name: "Arbitrum One",      nativeSymbol: "ETH", explorerBase: "https://arbiscan.io" },
});

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export function htlcChainMeta(chainId) {
  return Number.isSafeInteger(chainId)
    ? HTLC_RECOVERY_CHAINS[chainId] ?? null
    : null;
}
function eqAddr(a, b) {
  return typeof a === "string" && typeof b === "string"
    && ADDRESS_RE.test(a) && ADDRESS_RE.test(b)
    && a.toLowerCase() === b.toLowerCase();
}

/** The sender a refund must be signed by, or null if unproven. */
export function htlcRefundSender(info) {
  const sender = info?.lockSender ?? info?.sender;
  return typeof sender === "string" && ADDRESS_RE.test(sender)
    && sender.toLowerCase() !== "0x0000000000000000000000000000000000000000"
    ? sender : null;
}

/**
 * Validate server lock info before any wallet interaction.
 * Returns { ok:true, sender, chainId, meta } or { ok:false, reason, message }.
 */
export function validateHtlcRefundInfo(info) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  if (!info || typeof info !== "object") {
    return fail("info_missing", "Look up the lock again before refunding.");
  }
  const meta = htlcChainMeta(info.chainId);
  if (!meta) {
    return fail("chain_unsupported",
      `Chain ${String(info.chainId)} is not supported for HTLC recovery. No transaction was sent.`);
  }
  if (info.canRefund !== true || info.lockStateVerified !== true
      || info.isExpired !== true || info.revealed !== false || info.refunded !== false) {
    return fail("not_refundable",
      "This lock is not verified as expired and refundable. No transaction was sent.");
  }
  if (typeof info.contractAddress !== "string" || !ADDRESS_RE.test(info.contractAddress)) {
    return fail("contract_invalid", "The HTLC contract address could not be verified. No transaction was sent.");
  }
  if (typeof info.lockId !== "string" || !HASH_RE.test(info.lockId)) {
    return fail("lock_id_invalid", "The lock ID could not be verified. No transaction was sent.");
  }
  const expected = HTLC_REFUND_SELECTOR + info.lockId.slice(2).toLowerCase();
  if (typeof info.refundCalldata !== "string"
      || info.refundCalldata.toLowerCase() !== expected) {
    return fail("calldata_mismatch",
      "The refund calldata does not match this lock. No transaction was sent.");
  }
  const sender = htlcRefundSender(info);
  if (!sender) {
    return fail("sender_unknown",
      "The lock sender could not be verified, so the refund signer cannot be checked. No transaction was sent.");
  }
  // Server-reported sender fields must agree with each other.
  if (info.sender && info.lockSender && !eqAddr(info.sender, info.lockSender)) {
    return fail("sender_conflict",
      "The lock sender could not be verified. No transaction was sent.");
  }
  return { ok: true, sender, chainId: info.chainId, meta };
}

/**
 * Decide what a connected (wagmi) wallet must do before signing.
 * action: "block" | "switch" | "send". Sender mismatch always blocks —
 * never fall through to another provider/account.
 */
export function htlcRefundSendDecision({ info, connectedAddress, walletChainId } = {}) {
  const validated = validateHtlcRefundInfo(info);
  if (!validated.ok) return { action: "block", ...validated };
  if (!connectedAddress) return { action: "block", reason: "wallet_not_connected",
    message: "Connect the wallet that created this lock before refunding." };
  if (!eqAddr(connectedAddress, validated.sender)) {
    return { action: "block", reason: "sender_mismatch",
      message: `This lock can only be refunded by its sender (${validated.sender}). `
        + "Switch to that account and try again. No transaction was sent." };
  }
  if (walletChainId !== validated.chainId) {
    return { action: "switch", sender: validated.sender,
      chainId: validated.chainId, meta: validated.meta };
  }
  return { action: "send", sender: validated.sender,
    chainId: validated.chainId, meta: validated.meta };
}

function parseChainIdHex(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const n = Number.parseInt(value, 16);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Injected-provider path: verify chain (switch + re-read) and sender
 * account with the provider itself, then return the exact `from`.
 * Throws with a user-facing message; never sends a transaction.
 */
export async function ensureHtlcRefundWallet({ provider, info } = {}) {
  const validated = validateHtlcRefundInfo(info);
  if (!validated.ok) throw new Error(validated.message);
  if (!provider || typeof provider.request !== "function") {
    throw new Error("No wallet detected. Connect via 'EVM Wallets' first, or install MetaMask.");
  }
  const targetHex = "0x" + validated.chainId.toString(16);
  let current = parseChainIdHex(await provider.request({ method: "eth_chainId" }));
  if (current !== validated.chainId) {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: targetHex }],
    });
    current = parseChainIdHex(await provider.request({ method: "eth_chainId" }));
    if (current !== validated.chainId) {
      throw new Error(
        `Wallet is not on ${validated.meta.name} (chain ${validated.chainId}) after switching. `
        + "No transaction was sent.");
    }
  }
  let accounts = await provider.request({ method: "eth_accounts" });
  if (!Array.isArray(accounts) || accounts.length === 0) {
    accounts = await provider.request({ method: "eth_requestAccounts" });
  }
  const from = Array.isArray(accounts)
    ? accounts.find((a) => eqAddr(a, validated.sender)) : undefined;
  if (!from) {
    throw new Error(
      `This lock can only be refunded by its sender (${validated.sender}). `
      + "Switch to that account and try again. No transaction was sent.");
  }
  // Re-verify chain after any account prompt — prompts can change state.
  current = parseChainIdHex(await provider.request({ method: "eth_chainId" }));
  if (current !== validated.chainId) {
    throw new Error(
      `Wallet left ${validated.meta.name} (chain ${validated.chainId}) before signing. `
      + "No transaction was sent.");
  }
  return { from, chainId: validated.chainId, meta: validated.meta };
}
