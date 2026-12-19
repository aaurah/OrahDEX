/**
 * creatorCoinReserve.mjs — bonding-curve reserve math + per-coin
 * serialisation for creator-coin trades (re-audit 14 F-3).
 *
 * Trades previously read virtual_bsv/virtual_tokens unlocked and
 * read-modify-wrote them, so concurrent sells by different holders both
 * priced off the same reserve and both credited real ledger balances —
 * total credited could exceed the curve. The route now (a) locks the coin
 * row FOR UPDATE first inside the transaction (consistent lock order:
 * coin → balance/holding), (b) compare-and-swaps the reserve update, and
 * (c) serialises trades per coin in-process with the mutex below as
 * defence in depth for single-instance deployments. The invariant guard
 * refuses any quote that would drain or invert the reserve.
 */

export function calcBuy(vBsv, vTok, bsvIn) {
  const fee = bsvIn * 0.01;
  const bsvAfterFee = bsvIn - fee;
  const k = vBsv * vTok;
  const newVBsv = vBsv + bsvAfterFee;
  const newVTok = k / newVBsv;
  const tokensOut = vTok - newVTok;
  const pricePerToken = bsvIn / tokensOut;
  return { tokensOut: Math.floor(tokensOut), newVBsv, newVTok, fee, pricePerToken };
}

export function calcSell(vBsv, vTok, tokensIn) {
  const k = vBsv * vTok;
  const newVTok = vTok + tokensIn;
  const newVBsv = k / newVTok;
  const rawBsv = vBsv - newVBsv;
  const fee = rawBsv * 0.01;
  const bsvOut = rawBsv - fee;
  const pricePerToken = rawBsv / tokensIn;
  return { bsvOut, newVBsv, newVTok, fee, pricePerToken };
}

/**
 * Reserve invariant: reserves stay positive and finite, a sell never pays
 * out more than the curve releases, and k does not shrink beyond float
 * noise (fees keep k growing). Throws on violation — caller rolls back.
 */
export function assertReserveInvariant({ vBsv, vTok, newVBsv, newVTok, bsvOut }) {
  for (const [name, v] of Object.entries({ vBsv, vTok, newVBsv, newVTok })) {
    if (!Number.isFinite(v) || v <= 0) {
      throw new Error(`RESERVE_INVARIANT:${name} must be positive and finite`);
    }
  }
  if (bsvOut !== undefined) {
    if (!Number.isFinite(bsvOut) || bsvOut < 0) {
      throw new Error("RESERVE_INVARIANT:payout must be non-negative and finite");
    }
    if (bsvOut > vBsv - newVBsv + 1e-12) {
      throw new Error("RESERVE_INVARIANT:payout exceeds curve release");
    }
  }
  const kBefore = vBsv * vTok;
  const kAfter = newVBsv * newVTok;
  if (kAfter < kBefore * (1 - 1e-9)) {
    throw new Error("RESERVE_INVARIANT:constant product shrank");
  }
}

/**
 * Keyed async mutex. `run(key, fn)` executes fn strictly one-at-a-time per
 * key, in arrival order; different keys proceed concurrently. Errors do
 * not poison the queue.
 */
export function createKeyedMutex() {
  const tails = new Map();
  return {
    run(key, fn) {
      const prev = tails.get(key) ?? Promise.resolve();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const tail = prev.then(() => gate);
      tails.set(key, tail);
      return prev.then(async () => {
        try {
          return await fn();
        } finally {
          release();
          if (tails.get(key) === tail) tails.delete(key);
        }
      });
    },
    get size() {
      return tails.size;
    },
  };
}
