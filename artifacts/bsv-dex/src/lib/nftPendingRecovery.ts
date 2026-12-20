/**
 * nftPendingRecovery.ts — NFT02 durable recovery for paid NFT flows.
 *
 * A payment tx hash kept only in component state is lost on reload,
 * stranding an already-paid mint/buy. Persist it (per flow + target +
 * actor) in localStorage so reopening the sheet offers "retry recording
 * (no new payment)" and the backend can return the original result
 * idempotently. Cleared on success or on a reverted payment.
 */

export interface PendingRecoveryStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export function pendingRecoveryKey(kind: string, targetId: string, actor: string): string {
  return `orahdex:nft-pending:${kind}:${targetId}:${String(actor ?? "").toLowerCase()}`;
}

function defaultStore(): PendingRecoveryStore | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadPendingTx(
  kind: string, targetId: string, actor: string | null | undefined,
  store: PendingRecoveryStore | null = defaultStore(),
): string | null {
  if (!store || !actor) return null;
  try {
    const v = store.getItem(pendingRecoveryKey(kind, targetId, actor));
    return v && TX_HASH_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function savePendingTx(
  kind: string, targetId: string, actor: string | null | undefined,
  txHash: string | null,
  store: PendingRecoveryStore | null = defaultStore(),
): void {
  if (!store || !actor) return;
  try {
    const key = pendingRecoveryKey(kind, targetId, actor);
    if (txHash && TX_HASH_RE.test(txHash)) store.setItem(key, txHash);
    else store.removeItem(key);
  } catch {
    /* storage unavailable — in-memory state still covers this session */
  }
}
