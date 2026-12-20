/**
 * nftPaidFlow.ts — re-audit 15 B1: never strand a payment.
 *
 * Paid mint/buy is pay-on-chain → sign challenge → submit to backend.
 * The old mobile flow paid first and then fired an unsigned mint that
 * always failed: payment lost. This orchestrator makes the ordering
 * explicit and recoverable:
 *
 *  - `preflight` runs before any payment and must throw for anything the
 *    backend cannot verify (unsupported chain/currency, non-EVM actor,
 *    undeliverable listing, sold out) — no payment is taken.
 *  - Once `pay` returns a tx hash, every later failure is wrapped in a
 *    PaidFlowError carrying that hash, and the caller retries with
 *    `existingTxHash` — submission is retried, payment is NOT repeated.
 *    The backend claims the tx single-use and only within its freshness
 *    window, so the retry must happen promptly.
 *
 * Pure / dependency-injected for unit tests.
 */

export class PaidFlowError extends Error {
  txHash: string;
  constructor(message: string, txHash: string) {
    super(message);
    this.name = "PaidFlowError";
    this.txHash = txHash;
  }
}

export interface PaidFlowDeps<T> {
  /** Throw before payment if this purchase cannot be recorded. */
  preflight: () => void | Promise<void>;
  /** Send the on-chain payment; resolves with the tx hash. */
  pay: () => Promise<string>;
  /** Wait for confirmation (optional; backend re-checks anyway). */
  wait?: (txHash: string) => Promise<unknown>;
  /** Sign + submit to the backend with this payment tx hash. */
  submit: (txHash: string) => Promise<T>;
}

export async function runPaidNftFlow<T>(
  deps: PaidFlowDeps<T>,
  existingTxHash?: string | null,
): Promise<{ txHash: string; result: T }> {
  let txHash = existingTxHash ?? null;
  if (!txHash) {
    await deps.preflight();
    txHash = await deps.pay();
    if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
      throw new Error("The wallet did not return a payment transaction hash.");
    }
  }
  try {
    if (deps.wait) await deps.wait(txHash);
    const result = await deps.submit(txHash);
    return { txHash, result };
  } catch (err: any) {
    throw new PaidFlowError(
      `${err?.message ?? "Recording the purchase failed."} ` +
        `Your payment transaction is ${txHash} — retry recording it (no new payment) ` +
        "within the hour, before the payment proof expires.",
      txHash,
    );
  }
}
