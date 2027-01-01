export declare const HTLC_LOCK_ETH_SELECTOR: string;
export declare const HTLC_LOCK_TOKEN_SELECTOR: string;
export declare const HTLC_REFUND_SELECTOR: string;
export declare const HTLC_LOCKED_TOPIC: string;
export declare const HTLC_MIN_CONFIRMATIONS: number;
export interface HtlcRecoveryChain {
  name: string;
  nativeSymbol: string;
  explorerBase: string;
}
export declare const HTLC_RECOVERY_CHAINS: Readonly<Record<number, HtlcRecoveryChain>>;
export declare function isEvmAddress(value: unknown): boolean;
export interface ParsedHtlcLock {
  ok: true;
  kind: "native" | "token";
  selector: string;
  lockId: string;
  secretHash: string;
  recipient: string;
  token: string | null;
  amount: bigint | null;
  timelockUnix: number;
}
export declare function parseHtlcLockCalldata(
  input: unknown,
): ParsedHtlcLock | { ok: false; reason: string };
export interface VerifiedHtlcLockReceipt {
  ok: true;
  parsed: ParsedHtlcLock;
  sender: string;
  amount: bigint;
  confirmations: number;
  blockNumber: number;
}
export declare function verifyHtlcLockReceipt(args: {
  tx: unknown;
  receipt: unknown;
  approvedContract: unknown;
  canonicalBlockHash: unknown;
  headBlockNumber: unknown;
}): VerifiedHtlcLockReceipt
  | { ok: false; reason: string; confirmations?: number };
export interface BoundHtlcLockState {
  ok: true;
  sender: string;
  recipient: string;
  token: string;
  amount: bigint;
  timelockUnix: number;
  revealed: boolean;
  refunded: boolean;
  isExpired: boolean;
  canRefund: boolean;
}
export declare function bindHtlcLockState(args: {
  verified: unknown;
  lock: unknown;
  nowSecs: number;
}): BoundHtlcLockState
  | { ok: false; reason: string; canRefund: false; isExpired: null };
export declare function htlcRefundCalldata(lockId: unknown): string | null;
