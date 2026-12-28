/**
 * providerSwapJournal.mjs — durable intent journal store + venue adapters
 * for the provider-swap core in providerSwapExecution.mjs (PR #156).
 *
 * Execution remains hard-gated OFF (spotTradingFlags.mjs): this wiring is
 * the verified-up-to-the-gate enable path. Exactly one venue is called per
 * intent — the old auto-fallback loop is gone, because falling through to a
 * second venue after an unknown outcome could create two exchanges.
 * Provider swaps are custodial third-party exchanges: the user sends funds
 * to the provider deposit address; nothing credits the internal ledger.
 * API keys are referenced by name only and never read here.
 */
import {
  createProviderSwap,
  getProviderSwapStatus,
  validateProviderSwapRequest,
} from "./providerSwapExecution.mjs";

export const PROVIDER_SWAP_DISCLOSURE =
  "Custodial third-party exchange: you send funds to the provider deposit address, not wallet-to-wallet. A8 is not provider-supported; trade A8/ETH on the Trade tab.";

/** Operator key names to verify present (names only, never values). */
export const PROVIDER_SWAP_KEY_NAMES = Object.freeze({
  letsexchange: ["LETSEXCHANGE_API_KEY"],
  changenow: ["CHANGENOW_API_KEY"],
  stealthex: ["STEALTHEX_API_KEY"],
  changelly: ["CHANGELLY_API_KEY", "CHANGELLY_PRIVATE_KEY"],
});

const num = (v) => (v == null ? null : Number(v));
const isoMs = (v) => (v == null ? null : v instanceof Date ? v.getTime() : Number(v));

export function intentToJournalRow(intent) {
  return {
    idempotencyKey: intent.idempotencyKey,
    fingerprint: intent.fingerprint,
    state: intent.state,
    venue: intent.venue,
    coinFrom: intent.coinFrom,
    networkFrom: intent.networkFrom,
    coinTo: intent.coinTo,
    networkTo: intent.networkTo,
    amount: String(intent.amount),
    estimatedOutput: intent.estimatedOutput == null ? null : String(intent.estimatedOutput),
    minReceived: intent.minReceived == null ? null : String(intent.minReceived),
    quoteExpiresAt: intent.quoteExpiresAt == null ? null : new Date(intent.quoteExpiresAt),
    recipient: intent.recipient,
    refundAddress: intent.refundAddress,
    providerId: intent.providerId ?? null,
    depositAddress: intent.depositAddress ?? null,
    depositExtraId: intent.depositExtraId ?? null,
    providerError: intent.providerError ?? null,
  };
}

export function journalRowToIntent(row) {
  if (!row) return null;
  return {
    idempotencyKey: row.idempotencyKey,
    fingerprint: row.fingerprint,
    state: row.state,
    venue: row.venue,
    coinFrom: row.coinFrom,
    networkFrom: row.networkFrom,
    coinTo: row.coinTo,
    networkTo: row.networkTo,
    amount: num(row.amount),
    estimatedOutput: num(row.estimatedOutput),
    minReceived: num(row.minReceived),
    quoteExpiresAt: isoMs(row.quoteExpiresAt),
    recipient: row.recipient,
    refundAddress: row.refundAddress,
    providerId: row.providerId ?? null,
    depositAddress: row.depositAddress ?? null,
    depositExtraId: row.depositExtraId ?? null,
    providerError: row.providerError ?? null,
    createdAt: isoMs(row.createdAt),
    updatedAt: isoMs(row.updatedAt),
  };
}

/**
 * Store over an injected executor so the atomicity contract is testable:
 * executor.insert(row) must insert-or-report-conflict atomically (unique
 * idempotency key) and return true only when this call inserted the row.
 */
export function createJournalProviderSwapStore(executor) {
  return {
    async get(key) {
      return journalRowToIntent(await executor.selectByKey(key));
    },
    async put(intent) {
      const inserted = await executor.insert(intentToJournalRow(intent));
      if (!inserted) {
        const err = new Error("duplicate idempotency key");
        err.code = "PROVIDER_SWAP_JOURNAL_DUPLICATE";
        throw err;
      }
    },
    async update(key, patch) {
      const row = {};
      if (patch.state !== undefined) row.state = patch.state;
      if (patch.providerId !== undefined) row.providerId = patch.providerId;
      if (patch.depositAddress !== undefined) row.depositAddress = patch.depositAddress;
      if (patch.depositExtraId !== undefined) row.depositExtraId = patch.depositExtraId;
      if (patch.providerError !== undefined) row.providerError = patch.providerError;
      await executor.updateByKey(key, row);
    },
  };
}

function providerFailure(result, venue) {
  // Definite only on an explicit provider 4xx. Timeouts, 5xx, missing
  // id/deposit address and status-less client failures are unknown: the
  // exchange may exist, so the intent must never be blind-retried.
  const status = Number(result?.status);
  const err = new Error(result?.error ?? `${venue} create failed`);
  if (status >= 400 && status < 500) err.status = status;
  return err;
}

function createdOrThrow(result, venue) {
  const ex = result?.exchange;
  if (!result?.ok || !ex?.id || !ex?.depositAddress) throw providerFailure(result, venue);
  return {
    providerId: String(ex.id),
    depositAddress: String(ex.depositAddress),
    depositExtraId: ex.depositExtraId ?? null,
  };
}

/**
 * Adapters over the existing venue clients (injected for mocking).
 * clients: { letsexchange:{create,status}, changenow:{create,status},
 *            stealthex:{create,status}, changelly:{create,status} }
 * Each create(value) resolves {ok, exchange:{id,depositAddress,...}} or
 * {ok:false, error, status?}; status(id) resolves {status} or null.
 */
export function createProviderSwapAdapters(clients) {
  const wrap = (venue, client, mapArgs) => ({
    async create(value) {
      return createdOrThrow(await client.create(mapArgs(value)), venue);
    },
    async status(providerId) {
      const live = await client.status(providerId);
      return { status: live?.status ?? "unknown" };
    },
  });
  const base = (value) => ({
    from: value.coinFrom, to: value.coinTo, amount: value.amount,
    address: value.recipient, refundAddress: value.refundAddress,
  });
  return {
    letsexchange: wrap("letsexchange", clients.letsexchange, (v) => ({
      ...base(v), networkFrom: v.networkFrom, networkTo: v.networkTo,
    })),
    changenow: wrap("changenow", clients.changenow, base),
    stealthex: wrap("stealthex", clients.stealthex, base),
    changelly: wrap("changelly", clients.changelly, base),
  };
}

/**
 * Gate-first single-venue execution: closed gate (incl. kill switch) makes
 * zero store/provider calls; validation rejects unsupported/A8 pairs before
 * journaling; the journal row lands before the one provider call.
 */
export async function executeProviderSwapIntent({ gate, store, adapters, request, now = Date.now() }) {
  if (!gate?.allowed) {
    return {
      ok: false, status: 503, code: gate?.code ?? "PROVIDER_SWAP_EXECUTION_DISABLED",
      error: gate?.error ?? "Provider swap execution is disabled.",
      orderCreated: false, retrySafe: true, intent: null,
      disclosure: PROVIDER_SWAP_DISCLOSURE,
    };
  }
  const validated = validateProviderSwapRequest(request, now);
  if (!validated.ok) return { ...validated, status: 400, intent: null, disclosure: PROVIDER_SWAP_DISCLOSURE };
  const provider = adapters?.[validated.value.venue];
  if (!provider) {
    return {
      ok: false, status: 400, code: "PROVIDER_SWAP_VENUE_UNSUPPORTED",
      error: `Venue ${validated.value.venue} has no verified execution adapter.`,
      orderCreated: false, retrySafe: true, intent: null,
      disclosure: PROVIDER_SWAP_DISCLOSURE,
    };
  }
  const result = await createProviderSwap({ gate, store, provider, request, now });
  return { ...result, disclosure: PROVIDER_SWAP_DISCLOSURE };
}

/** Status bound to the journaled intent key + provider id + venue. */
export async function providerSwapIntentStatus({ store, adapters, idempotencyKey, providerId }) {
  const intent = await store.get(String(idempotencyKey ?? ""));
  const provider = intent ? adapters?.[intent.venue] : null;
  if (!intent || !provider) {
    return { ok: false, status: 404, code: "PROVIDER_SWAP_NOT_FOUND", error: "No recorded provider swap matches that key and provider id." };
  }
  return getProviderSwapStatus({ store, provider, idempotencyKey, providerId });
}
