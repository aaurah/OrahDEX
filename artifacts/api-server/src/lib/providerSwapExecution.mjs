/**
 * providerSwapExecution.mjs — safe provider-swap (SimpleSwap/LetsExchange/…)
 * execution core: supported coin+network registry, request validation, and
 * an idempotent intent state machine over an injected store + provider.
 *
 * Live execution stays behind providerSwapExecutionDecision() in
 * spotTradingFlags.mjs (hard-closed, no env re-enable) until a durable
 * intent journal, verified provider keys and a re-audit land together.
 * This module is the verified-up-to-the-gate implementation: with a mock
 * provider/store it creates exactly one provider exchange per idempotency
 * key, never blind-retries an unknown submission, and never credits the
 * internal ledger. Provider swaps are custodial third-party exchanges:
 * the user sends funds to the provider's deposit address.
 */

// Curated from leCoinNetwork.ts (LetsExchange coin/network codes) — only
// coin+network pairs with an executor adapter may be selectable. A8 is
// deliberately absent: no provider lists it; A8/ETH trades on the orderbook.
export const PROVIDER_SWAP_SUPPORTED = Object.freeze({
  BTC: ["BTC"], ETH: ["ETH"], BSV: ["BSV"], BCH: ["BCH"], LTC: ["LTC"],
  XRP: ["XRP"], XLM: ["XLM"], ADA: ["ADA"], DOT: ["DOT"], SOL: ["SOL"],
  DOGE: ["DOGE"], TRX: ["TRC20"], AVAX: ["AVAX"], ATOM: ["COSMOS"],
  NEAR: ["NEAR"], ALGO: ["ALGO"], FIL: ["FIL"], ETC: ["ETC"],
  DASH: ["DASH"], ZEC: ["ZEC"], XMR: ["XMR"], TON: ["TON"],
  APT: ["APTOS"], SUI: ["SUI"], BNB: ["BEP20"], MATIC: ["POL"],
  POL: ["POL"], ARB: ["ARBITRUM"], OP: ["OPTIMISM"],
  USDT: ["ERC20"], USDC: ["ERC20"], DAI: ["ERC20"],
});

export const PROVIDER_SWAP_VENUES = Object.freeze([
  "letsexchange", "changenow", "stealthex", "changelly",
]);

const EVM_NETWORKS = new Set(["ETH", "ERC20", "BEP20", "POL", "ARBITRUM", "OPTIMISM", "AVAX", "ETC"]);
const ADDRESS_RE = {
  evm: /^0x[0-9a-fA-F]{40}$/,
  btcLike: /^(bc1|tb1|ltc1|bch|bitcoincash:)?[a-zA-Z0-9]{25,62}$/,
  xrp: /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/,
  sol: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  trx: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
};

export function isSupportedProviderPair(coinFrom, networkFrom, coinTo, networkTo) {
  const from = PROVIDER_SWAP_SUPPORTED[String(coinFrom ?? "").toUpperCase()];
  const to = PROVIDER_SWAP_SUPPORTED[String(coinTo ?? "").toUpperCase()];
  return Boolean(
    from?.includes(String(networkFrom ?? "").toUpperCase()) &&
    to?.includes(String(networkTo ?? "").toUpperCase()) &&
    String(coinFrom).toUpperCase() !== String(coinTo).toUpperCase(),
  );
}

export function validateProviderAddress(address, network) {
  const value = String(address ?? "").trim();
  const net = String(network ?? "").toUpperCase();
  if (!value || /\s/.test(value) || value.length < 10 || value.length > 200) return false;
  if (EVM_NETWORKS.has(net)) return ADDRESS_RE.evm.test(value);
  if (["BTC", "BCH", "LTC", "DOGE", "BSV", "DASH", "ZEC"].includes(net)) return ADDRESS_RE.btcLike.test(value);
  if (net === "XRP") return ADDRESS_RE.xrp.test(value);
  if (net === "SOL") return ADDRESS_RE.sol.test(value);
  if (net === "TRC20") return ADDRESS_RE.trx.test(value);
  return true; // other networks: length/no-whitespace only, provider re-validates
}

function fail(code, error) {
  return { ok: false, code, error, orderCreated: false, retrySafe: true };
}

/** Validate one provider-swap create request against a fresh quote. */
export function validateProviderSwapRequest(input = {}, now = Date.now()) {
  const coinFrom = String(input.coinFrom ?? "").toUpperCase();
  const coinTo = String(input.coinTo ?? "").toUpperCase();
  const networkFrom = String(input.networkFrom ?? "").toUpperCase();
  const networkTo = String(input.networkTo ?? "").toUpperCase();
  const venue = String(input.venue ?? "").toLowerCase();
  const amount = Number(input.amount);
  const recipient = String(input.recipient ?? "").trim();
  const refundAddress = String(input.refundAddress ?? "").trim();
  const idempotencyKey = String(input.idempotencyKey ?? "");
  const quote = input.quote ?? {};

  if (!PROVIDER_SWAP_VENUES.includes(venue)) {
    return fail("PROVIDER_SWAP_VENUE_UNSUPPORTED", `Venue ${venue || "(missing)"} has no verified execution adapter.`);
  }
  if (!isSupportedProviderPair(coinFrom, networkFrom, coinTo, networkTo)) {
    return fail(
      "PROVIDER_SWAP_PAIR_UNSUPPORTED",
      `${coinFrom || "?"} (${networkFrom || "?"}) → ${coinTo || "?"} (${networkTo || "?"}) is not a provider-supported coin+network pair. A8 is not provider-listed; trade A8/ETH on the orderbook.`,
    );
  }
  if (!Number.isFinite(amount) || amount <= 0) return fail("PROVIDER_SWAP_AMOUNT_INVALID", "Amount must be positive.");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
    return fail("PROVIDER_SWAP_IDEMPOTENCY_KEY_INVALID", "A 16–128 character idempotency key is required.");
  }
  if (!validateProviderAddress(recipient, networkTo)) {
    return fail("PROVIDER_SWAP_RECIPIENT_INVALID", `Recipient is not a valid ${networkTo} address.`);
  }
  if (!validateProviderAddress(refundAddress, networkFrom)) {
    return fail("PROVIDER_SWAP_REFUND_INVALID", `Refund address is not a valid ${networkFrom} address.`);
  }
  const expiresAt = Number(quote.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return fail("PROVIDER_SWAP_QUOTE_EXPIRED", "Quote expired; request a fresh quote before creating an exchange.");
  }
  const minAmount = Number(quote.minAmount);
  const maxAmount = Number(quote.maxAmount);
  if (Number.isFinite(minAmount) && amount < minAmount) {
    return fail("PROVIDER_SWAP_AMOUNT_BELOW_MIN", `Amount is below the provider minimum ${minAmount} ${coinFrom}.`);
  }
  if (Number.isFinite(maxAmount) && maxAmount > 0 && amount > maxAmount) {
    return fail("PROVIDER_SWAP_AMOUNT_ABOVE_MAX", `Amount exceeds the provider maximum ${maxAmount} ${coinFrom}.`);
  }
  const estimatedOutput = Number(quote.estimatedOutput);
  const minReceived = Number(input.minReceived ?? quote.minReceived ?? estimatedOutput);
  if (!(estimatedOutput > 0) || !(minReceived > 0) || minReceived > estimatedOutput) {
    return fail("PROVIDER_SWAP_QUOTE_INVALID", "Quote output/min-received is not truthful for this amount.");
  }
  const value = {
    venue, coinFrom, coinTo, networkFrom, networkTo, amount,
    recipient, refundAddress, idempotencyKey, estimatedOutput, minReceived,
    quoteExpiresAt: expiresAt,
  };
  value.fingerprint = JSON.stringify([
    venue, coinFrom, networkFrom, coinTo, networkTo, amount, recipient, refundAddress,
  ]);
  return { ok: true, value };
}

/**
 * Create at most one provider exchange per idempotency key.
 * store: { get(key), put(intent), update(key, patch) } — durable impl must
 * make put() atomic (unique key); the in-memory store is for tests only.
 * provider: { create(value) -> {providerId, depositAddress, depositExtraId?} }
 * A provider error with definite===true (or 4xx status) is a definite
 * rejection; anything else is unknown_submission and is NEVER retried
 * automatically — the same key returns the recorded intent.
 */
export async function createProviderSwap({ gate, store, provider, request, now = Date.now() }) {
  if (!gate?.allowed) {
    return {
      ok: false, status: 503, code: gate?.code ?? "PROVIDER_SWAP_EXECUTION_DISABLED",
      error: gate?.error ?? "Provider swap execution is disabled.",
      orderCreated: false, retrySafe: true, intent: null,
    };
  }
  const validated = validateProviderSwapRequest(request, now);
  if (!validated.ok) return { ...validated, status: 400, intent: null };
  const value = validated.value;

  const existing = await store.get(value.idempotencyKey);
  if (existing) {
    if (existing.fingerprint !== value.fingerprint) {
      return {
        ok: false, status: 409, code: "PROVIDER_SWAP_IDEMPOTENCY_CONFLICT",
        error: "Idempotency key was already used for a different swap.",
        orderCreated: existing.state === "created", retrySafe: false, intent: existing,
      };
    }
    return { ok: true, status: 200, code: null, error: null, orderCreated: existing.state === "created", retrySafe: false, intent: existing, duplicate: true };
  }

  const intent = {
    idempotencyKey: value.idempotencyKey, fingerprint: value.fingerprint,
    state: "pending_submission", venue: value.venue,
    coinFrom: value.coinFrom, networkFrom: value.networkFrom,
    coinTo: value.coinTo, networkTo: value.networkTo, amount: value.amount,
    recipient: value.recipient, refundAddress: value.refundAddress,
    estimatedOutput: value.estimatedOutput, minReceived: value.minReceived,
    quoteExpiresAt: value.quoteExpiresAt,
    providerId: null, depositAddress: null, createdAt: now,
  };
  try {
    await store.put(intent); // journal BEFORE the provider call
  } catch (err) {
    // Concurrent duplicate lost the atomic insert race: return the winner's
    // recorded intent instead of calling the provider a second time.
    const winner = await store.get(value.idempotencyKey);
    if (!winner) throw err;
    if (winner.fingerprint !== value.fingerprint) {
      return {
        ok: false, status: 409, code: "PROVIDER_SWAP_IDEMPOTENCY_CONFLICT",
        error: "Idempotency key was already used for a different swap.",
        orderCreated: winner.state === "created", retrySafe: false, intent: winner,
      };
    }
    return { ok: true, status: 200, code: null, error: null, orderCreated: winner.state === "created", retrySafe: false, intent: winner, duplicate: true };
  }

  try {
    const created = await provider.create(value);
    const patch = {
      state: "created", providerId: String(created.providerId),
      depositAddress: String(created.depositAddress),
      depositExtraId: created.depositExtraId ?? null,
    };
    await store.update(value.idempotencyKey, patch);
    return { ok: true, status: 201, code: null, error: null, orderCreated: true, retrySafe: false, intent: { ...intent, ...patch } };
  } catch (err) {
    const definite = err?.definite === true || (Number(err?.status) >= 400 && Number(err?.status) < 500);
    const patch = definite
      ? { state: "failed_definite", providerError: String(err?.message ?? "Provider rejected the exchange.") }
      : { state: "unknown_submission", providerError: "Provider submission outcome unknown; do not retry with a new key." };
    await store.update(value.idempotencyKey, patch);
    return {
      ok: false, status: definite ? 422 : 502,
      code: definite ? "PROVIDER_SWAP_REJECTED" : "PROVIDER_SWAP_UNKNOWN_SUBMISSION",
      error: patch.providerError,
      orderCreated: false, retrySafe: false, intent: { ...intent, ...patch },
    };
  }
}

/** Status is bound to the recorded intent: unknown key/id pairs 404. */
export async function getProviderSwapStatus({ store, provider, idempotencyKey, providerId }) {
  const intent = await store.get(String(idempotencyKey ?? ""));
  if (!intent || !intent.providerId || intent.providerId !== String(providerId ?? "")) {
    return { ok: false, status: 404, code: "PROVIDER_SWAP_NOT_FOUND", error: "No recorded provider swap matches that key and provider id." };
  }
  const live = await provider.status(intent.providerId);
  return { ok: true, status: 200, intent, providerStatus: live?.status ?? "unknown" };
}

/** Test-only store. Production requires a durable, atomic journal. */
export function createMemoryProviderSwapStore() {
  const rows = new Map();
  return {
    async get(key) { return rows.get(key) ?? null; },
    async put(intent) {
      if (rows.has(intent.idempotencyKey)) throw new Error("duplicate idempotency key");
      rows.set(intent.idempotencyKey, { ...intent });
    },
    async update(key, patch) { rows.set(key, { ...rows.get(key), ...patch }); },
  };
}
