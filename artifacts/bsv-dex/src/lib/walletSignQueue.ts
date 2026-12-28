/**
 * Single in-flight wallet-signature queue.
 *
 * Wallet prompts (personal_sign deeplinks on iOS especially) must never race
 * each other: two concurrent sign requests can stack universal-link popups and
 * strand one request. Every signature prompt in the app funnels through this
 * serial queue, and identical in-flight requests can be deduped by key so a
 * double-tap or duplicate effect signs once, not twice.
 */

let chain: Promise<unknown> = Promise.resolve();
const inFlight = new Map<string, Promise<unknown>>();

export interface WalletSignWaitOptions {
  /** Bound the prompt wait once this task owns the queue slot. */
  timeoutMs?: number;
  /** Stop waiting locally (e.g. user tapped Stop / closed the prompt). */
  signal?: AbortSignal;
}

/**
 * Default bound for a wallet prompt. Some wallets (WalletConnect deeplinks
 * especially) never reject when the user cancels in the wallet app, so an
 * unbounded wait leaves the Buy/Sell button loading forever AND poisons this
 * queue: every later signature queues behind a promise that never settles.
 * Racing the wait inside the queue slot settles the slot on timeout/abort;
 * a late signature is ignored and cannot continue the caller's flow.
 */
export const WALLET_SIGN_WAIT_TIMEOUT_MS = 90_000;

async function boundedWalletSign<T>(
  task: () => Promise<T>,
  options: WalletSignWaitOptions,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? WALLET_SIGN_WAIT_TIMEOUT_MS;
  const signal = options.signal;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        const abort = () => {
          const error = new Error("Wallet signing was stopped. No order was submitted.");
          error.name = "AbortError";
          reject(error);
        };
        if (signal.aborted) abort();
        else {
          abortListener = abort;
          signal.addEventListener("abort", abort, { once: true });
        }
      })
    : new Promise<never>(() => {});
  try {
    return await Promise.race([
      task(),
      abortPromise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(
            "Wallet did not respond. No order was submitted. " +
            "If you cancelled in the wallet, tap Buy/Sell again; " +
            "otherwise check the wallet for a pending signature before retrying.",
          )),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

/** Run `task` only after every previously queued signature has settled. */
export function runWalletSignExclusive<T>(
  task: () => Promise<T>,
  options: WalletSignWaitOptions = {},
): Promise<T> {
  const run = () => boundedWalletSign(task, options);
  const result = chain.then(run, run);
  // Keep the chain alive across rejections (a declined sign must not block
  // the next explicit sign) without leaking unhandled rejections.
  chain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Share one in-flight signature request per key. Concurrent callers with the
 * same key receive the same promise; once it settles the key is released, so
 * a later explicit request signs again. Results are never cached beyond the
 * in-flight window. The task itself is not queued here — the actual prompt
 * inside it goes through runWalletSignExclusive at the signing primitive, so
 * wrapping the whole task would deadlock against that inner queue slot.
 */
export function dedupeWalletSign<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key);
  if (existing) return existing as Promise<T>;
  const result = task();
  inFlight.set(key, result);
  const release = () => {
    if (inFlight.get(key) === result) inFlight.delete(key);
  };
  result.then(release, release);
  return result;
}
