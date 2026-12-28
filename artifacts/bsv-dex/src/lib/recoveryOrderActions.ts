export interface RecoveryOrderRef {
  escrowAddress: string;
  orderKey: string;
  lockTxHash: string;
}

const ADDRESS_RE = /^0x[a-f\d]{40}$/i;
const HASH_RE = /^0x[a-f\d]{64}$/i;

/** Parse `evm-order:1:<escrow>:<orderKey>:<lockTxHash>`; null if malformed. */
export function parseRecoveryOrderRef(fundingRef: unknown): RecoveryOrderRef | null {
  const parts = String(fundingRef ?? "").split(":");
  if (parts.length !== 5 || parts[0] !== "evm-order" || parts[1] !== "1") return null;
  const [, , escrowAddress, orderKey, lockTxHash] = parts;
  if (!ADDRESS_RE.test(escrowAddress) || !HASH_RE.test(orderKey) || !HASH_RE.test(lockTxHash)) return null;
  return {
    escrowAddress: escrowAddress.toLowerCase(),
    orderKey: orderKey.toLowerCase(),
    lockTxHash: lockTxHash.toLowerCase(),
  };
}

export function isRecoveryQuarantined(order: { status?: unknown; fundingRef?: unknown }): boolean {
  return order?.status === "recovery_quarantined" && parseRecoveryOrderRef(order.fundingRef) !== null;
}

/**
 * Signed-activation request for POST /orders/recover-evm. The proof context
 * and body must carry the exact order key + lock hash the server verifies;
 * only ever built from an explicit user tap, never on load/refresh.
 */
export function buildRecoveryActivation(order: { status?: unknown; fundingRef?: unknown }, walletAddress: string) {
  if (!isRecoveryQuarantined(order) || !ADDRESS_RE.test(walletAddress)) return null;
  const ref = parseRecoveryOrderRef(order.fundingRef)!;
  return {
    context: { action: "orders.activate-recovered-evm", lockTxHash: ref.lockTxHash, orderKey: ref.orderKey },
    body: { walletAddress, activateOrderKey: ref.orderKey, lockTxHash: ref.lockTxHash },
  };
}
