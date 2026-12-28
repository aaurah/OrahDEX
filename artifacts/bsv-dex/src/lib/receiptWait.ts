/**
 * Resilient transaction-receipt polling.
 *
 * A submitted transaction's outcome is only known from its receipt. RPC
 * proxy failures (null responses, timeouts, 429/5xx, malformed payloads)
 * mean "unknown", never "failed": viem's waitForTransactionReceipt turned
 * a null proxy response into `null is not an object (evaluating
 * 'e.message')` and the UI reported a mined approval as not confirmed.
 * This poller keeps asking by hash until the deadline, then reports the
 * outcome as unknown so the caller can tell the user to verify the
 * receipt before retrying instead of resubmitting.
 */

export class ReceiptConfirmationUnknownError extends Error {
  readonly txHash: string;
  constructor(txHash: string) {
    super(
      `Confirmation is unknown for submitted transaction ${txHash}. ` +
      "It may already have succeeded on-chain; verify its receipt before retrying and do not resubmit.",
    );
    this.name = "ReceiptConfirmationUnknownError";
    this.txHash = txHash;
  }
}

export function isReceiptConfirmationUnknown(error: unknown): boolean {
  return (
    error instanceof ReceiptConfirmationUnknownError ||
    (typeof error === "object" && error !== null &&
      (error as { name?: unknown }).name === "ReceiptConfirmationUnknownError")
  );
}

export interface ReceiptLike {
  status?: string;
  blockNumber?: bigint | number | string | null;
  [key: string]: unknown;
}

function blockNumberValue(value: ReceiptLike["blockNumber"]): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.floor(value));
  if (typeof value === "string" && value.trim() !== "") {
    try { return BigInt(value); } catch { return null; }
  }
  return null;
}

export async function waitForReceiptResilient<T extends ReceiptLike>(params: {
  txHash: string;
  getReceipt: () => Promise<T | null | undefined>;
  getBlockNumber?: () => Promise<bigint | number | string | null | undefined>;
  confirmations?: number;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<T> {
  const confirmations = Math.max(1, Math.floor(params.confirmations ?? 1));
  const timeoutMs = params.timeoutMs ?? 180_000;
  const pollMs = params.pollMs ?? 3_000;
  const sleep = params.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = params.now ?? Date.now;
  const deadline = now() + timeoutMs;

  for (;;) {
    let receipt: T | null | undefined;
    try {
      receipt = await params.getReceipt();
    } catch {
      receipt = null; // RPC/proxy error or not-yet-mined: unknown, keep polling.
    }
    if (receipt && typeof receipt === "object" &&
        (receipt.status === "success" || receipt.status === "reverted")) {
      if (confirmations <= 1 || !params.getBlockNumber) return receipt;
      const minedAt = blockNumberValue(receipt.blockNumber);
      if (minedAt === null) return receipt;
      let head: bigint | null = null;
      try {
        head = blockNumberValue(await params.getBlockNumber());
      } catch {
        head = null; // Unknown head: keep polling, do not fail the tx.
      }
      if (head !== null && head - minedAt + 1n >= BigInt(confirmations)) return receipt;
    }
    const remaining = deadline - now();
    if (remaining <= 0) throw new ReceiptConfirmationUnknownError(params.txHash);
    await sleep(Math.min(pollMs, remaining));
  }
}
