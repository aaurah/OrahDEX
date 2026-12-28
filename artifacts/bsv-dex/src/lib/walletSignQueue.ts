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

/** Run `task` only after every previously queued signature has settled. */
export function runWalletSignExclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = chain.then(task, task);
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
