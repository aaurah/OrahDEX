/**
 * htlcSigningGuard — R30-T5 signing guard for HTLCSettlementCard.
 *
 * The card must never prompt a wallet signature (approve/lock) toward an
 * unverified or arbitrary contract. A lock instruction is signable only
 * when it is bound to the session's own contract address on a supported
 * chain, with well-formed token/amount/calldata/timelock. Anything else
 * fails closed: no button, no sign prompt, manual settlement message.
 * This preserves the H1 closure (server contract comes only from
 * EVM_HTLC_CONTRACT_* env, null when unset) on the client side, so a
 * tampered/mismatched session payload cannot redirect approvals.
 */

export interface HtlcLockLike {
  contractAddress: string | null;
  lockId: string;
  amount: string;
  tokenAddress: string | null;
  timelockUnix: number;
  calldata: string;
}

const SUPPORTED_CHAIN_IDS = new Set([1, 137, 56]);
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function isUsableAddress(value: unknown): value is string {
  return typeof value === "string"
    && EVM_ADDRESS_RE.test(value)
    && value.toLowerCase() !== ZERO_ADDRESS;
}

export function htlcSigningGuard(input: {
  lock: HtlcLockLike;
  sessionContractAddress: string | null;
  chainId: number;
  nowSeconds?: number;
}): { allowed: boolean; reason: string | null } {
  const deny = (reason: string) => ({ allowed: false, reason });
  const { lock, sessionContractAddress, chainId } = input;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (!SUPPORTED_CHAIN_IDS.has(chainId)) {
    return deny("Unsupported chain for HTLC settlement — manual settlement required.");
  }
  if (!isUsableAddress(sessionContractAddress)) {
    return deny("HTLC contract is not verified for this session — manual settlement required.");
  }
  if (!isUsableAddress(lock?.contractAddress)) {
    return deny("HTLC contract is not verified for this lock — manual settlement required.");
  }
  if (lock.contractAddress.toLowerCase() !== sessionContractAddress.toLowerCase()) {
    return deny("Lock contract does not match the session contract — refusing to sign.");
  }
  if (lock.tokenAddress !== null) {
    if (!isUsableAddress(lock.tokenAddress)) {
      return deny("Token address is not verified — refusing to approve.");
    }
    if (lock.tokenAddress.toLowerCase() === lock.contractAddress.toLowerCase()) {
      return deny("Token address equals the HTLC contract — refusing to approve.");
    }
  }
  if (typeof lock.amount !== "string" || !/^\d+$/.test(lock.amount) || BigInt(lock.amount) <= 0n) {
    return deny("Lock amount is invalid — refusing to sign.");
  }
  if (typeof lock.lockId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(lock.lockId)) {
    return deny("Lock ID is invalid — refusing to sign.");
  }
  if (typeof lock.calldata !== "string"
      || !/^0x[0-9a-fA-F]{8,}$/.test(lock.calldata)
      || lock.calldata.length % 2 !== 0) {
    return deny("Lock calldata is invalid — refusing to sign.");
  }
  if (!Number.isSafeInteger(lock.timelockUnix) || lock.timelockUnix <= now) {
    return deny("Lock timelock has expired — refusing to sign.");
  }
  return { allowed: true, reason: null };
}
