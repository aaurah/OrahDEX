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
  applyServerQuote,
  createProviderSwap,
  getProviderSwapStatus,
  validateProviderSwapEnvelope,
  validateProviderSwapRequest,
  recoverProviderSwapIntent,
  providerAssetIdentityString,
  isProviderSwapExposureState,
} from "./providerSwapExecution.mjs";

export const PROVIDER_SWAP_DISCLOSURE =
  "Custodial third-party exchange: you send funds to the provider deposit address, not wallet-to-wallet. A8 is not provider-supported; trade A8/ETH on the Trade tab.";

/** Operator key names to verify present (names only, never values). */
export const PROVIDER_SWAP_KEY_NAMES = Object.freeze({
  simpleswap: ["SIMPLESWAP_API_KEY"],
  changenow: ["CHANGENOW_API_KEY", "CHANGENOW_API", "Changenow_API"],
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
    acceptedOutput: intent.acceptedOutput == null ? null : String(intent.acceptedOutput),
    minReceived: intent.minReceived == null ? null : String(intent.minReceived),
    quoteExpiresAt: intent.quoteExpiresAt == null ? null : new Date(intent.quoteExpiresAt),
    recipient: intent.recipient,
    refundAddress: intent.refundAddress,
    providerId: intent.providerId ?? null,
    depositAddress: intent.depositAddress ?? null,
    depositExtraId: intent.depositExtraId ?? null,
    providerError: intent.providerError ?? null,
    ownerWallet: intent.ownerWallet ?? null,
    amountUsd: intent.amountUsd == null ? null : String(intent.amountUsd),
    payoutTx: intent.payoutTx ?? null,
    payoutAmount: intent.payoutAmount == null ? null : String(intent.payoutAmount),
    refundTx: intent.refundTx ?? null,
    refundAmount: intent.refundAmount == null ? null : String(intent.refundAmount),
    settlementStatus: intent.settlementStatus ?? null,
    settlementVerifiedAt: intent.settlementVerifiedAt == null ? null
      : new Date(intent.settlementVerifiedAt),
    // B2 persisted verified funded amount + signed refund-fee cap.
    fundedAmount: intent.fundedAmount == null ? null : String(intent.fundedAmount),
    maxRefundFee: intent.maxRefundFee == null ? null : String(intent.maxRefundFee),
    fundedTx: intent.fundedTx ?? null,
    fundedSource: intent.fundedSource ?? null,
    fundedVerifiedAt: intent.fundedVerifiedAt == null ? null
      : new Date(intent.fundedVerifiedAt),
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
    acceptedOutput: num(row.acceptedOutput),
    minReceived: num(row.minReceived),
    quoteExpiresAt: isoMs(row.quoteExpiresAt),
    recipient: row.recipient,
    refundAddress: row.refundAddress,
    providerId: row.providerId ?? null,
    depositAddress: row.depositAddress ?? null,
    depositExtraId: row.depositExtraId ?? null,
    providerError: row.providerError ?? null,
    ownerWallet: row.ownerWallet ?? null,
    // PS-R07: identity is deterministic from venue+coin+network, so the
    // journal row re-derives the exact signed asset binding on recovery.
    assetFrom: providerAssetIdentityString(row.venue, row.coinFrom, row.networkFrom),
    assetTo: providerAssetIdentityString(row.venue, row.coinTo, row.networkTo),
    amountUsd: num(row.amountUsd),
    payoutTx: row.payoutTx ?? null,
    payoutAmount: num(row.payoutAmount),
    refundTx: row.refundTx ?? null,
    refundAmount: num(row.refundAmount),
    settlementStatus: row.settlementStatus ?? null,
    settlementVerifiedAt: isoMs(row.settlementVerifiedAt),
    fundedAmount: num(row.fundedAmount),
    maxRefundFee: num(row.maxRefundFee),
    fundedTx: row.fundedTx ?? null,
    fundedSource: row.fundedSource ?? null,
    fundedVerifiedAt: isoMs(row.fundedVerifiedAt),
    createdAt: isoMs(row.createdAt),
    updatedAt: isoMs(row.updatedAt),
    // R30 T2a CAS version: journal updatedAt (ms), no schema change.
    version: isoMs(row.updatedAt),
  };
}

/**
 * Store over an injected executor so the atomicity contract is testable:
 * executor.insert(row) must insert-or-report-conflict atomically (unique
 * idempotency key) and return true only when this call inserted the row.
 */
export function createJournalProviderSwapStore(executor) {
  const ownerChains = new Map();
  const updateChains = new Map(); // R30 T2a per-key CAS serialization
  const reservedByOwner = new Map(); // fallback ledger when executor has no reserve()
  const reservedRows = new Map(); // key -> {owner, amountUsd, createdAt, state} (PS-R03)
  return {
    async get(key) {
      return journalRowToIntent(await executor.selectByKey(key));
    },
    // B1 settlement-tx uniqueness lookup (either leg, case-insensitive
    // for hex). Executor without it = core fails closed.
    async findBySettlementTx(tx, excludeKey) {
      if (typeof executor.selectBySettlementTx !== "function") return undefined;
      return journalRowToIntent(await executor.selectBySettlementTx(tx, excludeKey));
    },
    async put(intent) {
      const inserted = await executor.insert(intentToJournalRow(intent));
      if (!inserted) {
        const err = new Error("duplicate idempotency key");
        err.code = "PROVIDER_SWAP_JOURNAL_DUPLICATE";
        throw err;
      }
    },
    async reserve(intent, cap) {
      const row = intentToJournalRow(intent);
      if (typeof executor.reserve === "function") return executor.reserve(row, cap);
      // Fallback (tests/single process): serialize per owner so cap check +
      // insert cannot interleave. Production uses DB advisory-lock reserve.
      const owner = cap.ownerWallet;
      const run = async () => {
        const existing = await executor.selectByKey(row.idempotencyKey);
        if (existing) return { inserted: false, reason: "duplicate" };
        if (cap.maxDailyUsd != null) {
          let outstanding = 0, used = 0;
          for (const r of reservedRows.values()) {
            if (r.owner !== owner) continue;
            // PS-R09: created-but-unsettled exposure retained till terminal.
            if (isProviderSwapExposureState(r.state)) outstanding += r.amountUsd;
            if (r.state !== "failed_definite" && r.createdAt >= cap.now - 24 * 60 * 60 * 1000) used += r.amountUsd;
          }
          if (used + Number(cap.amountUsd ?? 0) > Number(cap.maxDailyUsd)
              || outstanding + Number(cap.amountUsd ?? 0) > Number(cap.maxDailyUsd)) {
            return { inserted: false, reason: "daily_cap" };
          }
        }
        const inserted = await executor.insert(row);
        if (!inserted) return { inserted: false, reason: "duplicate" };
        reservedByOwner.set(owner, (reservedByOwner.get(owner) ?? 0) + Number(cap.amountUsd ?? 0));
        reservedRows.set(row.idempotencyKey, { owner, amountUsd: Number(cap.amountUsd ?? 0), state: "pending_submission", createdAt: cap.now });
        return { inserted: true };
      };
      const prev = ownerChains.get(owner) ?? Promise.resolve();
      const next = prev.then(run, run);
      ownerChains.set(owner, next.catch(() => {}));
      return next;
    },
    // R30 T2a CAS update: expected {state, version} must still match
    // the journaled row or this is a no-op returning false (duplicate/
    // concurrent terminal callback loser). Serialized per key in
    // process; the DB executor additionally CASes atomically in SQL
    // and returns false on a cross-process race.
    async update(key, patch, expected) {
      const run = async () => {
      if (expected) {
        const current = await executor.selectByKey(key);
        if (!current) return false;
        if (expected.state != null && current.state !== expected.state)
          return false;
        if (expected.version != null
            && isoMs(current.updatedAt) !== expected.version)
          return false;
      }
      const tracked = reservedRows.get(key);
      const row = {};
      if (patch.state !== undefined) row.state = patch.state;
      if (patch.providerId !== undefined) row.providerId = patch.providerId;
      if (patch.depositAddress !== undefined) row.depositAddress = patch.depositAddress;
      if (patch.depositExtraId !== undefined) row.depositExtraId = patch.depositExtraId;
      if (patch.providerError !== undefined) row.providerError = patch.providerError;
      if (patch.acceptedOutput !== undefined) row.acceptedOutput = patch.acceptedOutput == null ? null : String(patch.acceptedOutput);
      if (patch.payoutTx !== undefined) row.payoutTx = patch.payoutTx;
      if (patch.payoutAmount !== undefined) row.payoutAmount = patch.payoutAmount == null ? null : String(patch.payoutAmount);
      if (patch.refundTx !== undefined) row.refundTx = patch.refundTx;
      if (patch.refundAmount !== undefined) row.refundAmount = patch.refundAmount == null ? null : String(patch.refundAmount);
      if (patch.settlementStatus !== undefined) row.settlementStatus = patch.settlementStatus;
      if (patch.settlementVerifiedAt !== undefined) row.settlementVerifiedAt = patch.settlementVerifiedAt == null ? null : new Date(patch.settlementVerifiedAt);
      if (patch.fundedAmount !== undefined) row.fundedAmount = patch.fundedAmount == null ? null : String(patch.fundedAmount);
      if (patch.maxRefundFee !== undefined) row.maxRefundFee = patch.maxRefundFee == null ? null : String(patch.maxRefundFee);
      if (patch.fundedTx !== undefined) row.fundedTx = patch.fundedTx;
      if (patch.fundedSource !== undefined) row.fundedSource = patch.fundedSource;
      if (patch.fundedVerifiedAt !== undefined) row.fundedVerifiedAt = patch.fundedVerifiedAt == null ? null : new Date(patch.fundedVerifiedAt);
      const applied = await executor.updateByKey(key, row, expected);
      if (applied === false) return false;
      if (tracked && patch.state !== undefined) tracked.state = patch.state;
      return true;
      };
      const prev = updateChains.get(key) ?? Promise.resolve();
      const next = prev.then(run, run);
      updateChains.set(key, next.catch(() => {}));
      return next;
    },
  };
}

function providerFailure(result, venue) {
  // Definite only on an explicit provider 4xx. Timeouts, 5xx, missing
  // id/deposit address and status-less client failures are unknown: the
  // exchange may exist, so the intent must never be blind-retried.
  const status = Number(result?.status);
  const err = new Error(result?.error ?? `${venue} create failed`);
  if (Number.isFinite(status) && status > 0) err.status = status;
  return err;
}

function createdOrThrow(result, venue) {
  const ex = result?.exchange;
  if (!result?.ok || !ex?.id || !ex?.depositAddress) throw providerFailure(result, venue);
  return {
    providerId: String(ex.id),
    depositAddress: String(ex.depositAddress),
    depositExtraId: ex.depositExtraId ?? null,
    estimatedAmount: ex.estimatedAmount ?? null,
    binding: ex.binding ?? null,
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
  // Execution venues only; quote-only venues get no adapter, so a flip
  // cannot revive them. Exactly one venue per intent, no fallback.
  const adapters = {};
  for (const venue of ["simpleswap", "changenow", "changelly"]) {
    const client = clients[venue];
    if (!client) continue;
    adapters[venue] = {
      async create(value) {
        return createdOrThrow(await client.create({
          from: value.coinFrom, to: value.coinTo, amount: value.amount,
          address: value.recipient, refundAddress: value.refundAddress,
          networkFrom: value.networkFrom, networkTo: value.networkTo,
          assetFrom: value.assetFrom ?? null, assetTo: value.assetTo ?? null,
          rateId: value.rateId ?? null, rateType: value.rateType ?? null,
          minReceived: value.minReceived ?? null,
          estimatedOutput: value.estimatedOutput ?? null,
        }), venue);
      },
      async status(providerId) {
        const live = await client.status(providerId);
        // PS-PAY-01: payout evidence travels with status; status alone
        // never settles (see providerSwapPayoutReconciliation).
        // Distinct legs stay distinct: refundHash is never folded into
        // txTo and payoutHash never into refundHash (PS-PAY-02).
        return { status: live?.status ?? "unknown",
          // H3: bound exchange id + evidence label travel with status;
          // a client that cannot bind its response id yields null here
          // and the core treats the status as unknown (fail closed).
          providerId: live?.providerId ?? null,
          evidenceSource: live?.evidenceSource ?? "provider_reported",
          payoutAmountSemantics: live?.payoutAmountSemantics ?? null,
          txTo: live?.txTo ?? live?.payoutHash ?? null,
          payoutAmount: live?.payoutAmount ?? live?.amountTo ?? null,
          recipient: live?.recipient ?? live?.payoutAddress ?? null,
          refundHash: live?.refundHash ?? null,
          refundAmount: live?.refundAmount ?? null,
          refundFee: live?.refundFee ?? live?.refund_fee ?? null,
          refundAddress: live?.refundAddress ?? null,
          // R30 T2a actual funded/original-deposit amount (never the
          // expected/intended amount); parsers only fill this from
          // amount_from/amountFrom actual-deposit fields.
          // B2 echo only, never funded proof (see evidence parsers).
          fundedAmount: null,
          providerReportedFundedAmount:
            live?.providerReportedFundedAmount ?? live?.fundedAmount ?? null };
      },
    };
  }
  return adapters;
}

/**
 * Gate-first single-venue execution: closed gate (incl. kill switch) makes
 * zero store/provider calls; validation rejects unsupported/A8 pairs before
 * journaling; the journal row lands before the one provider call.
 */
export async function executeProviderSwapIntent({ gate, gateProvider, store, adapters, request, quoteProvider, envelope, now = Date.now(), nowProvider }) {
  if (!gate?.allowed) {
    return { ok: false, status: 503, code: gate?.code ?? "PROVIDER_SWAP_EXECUTION_DISABLED",
      error: gate?.error ?? "Provider swap execution is disabled.",
      orderCreated: false, retrySafe: true, intent: null, disclosure: PROVIDER_SWAP_DISCLOSURE };
  }
  const validated = validateProviderSwapRequest(request, now);
  if (!validated.ok) return { ...validated, status: 400, intent: null, disclosure: PROVIDER_SWAP_DISCLOSURE };
  const provider = adapters?.[validated.value.venue];
  if (!provider || typeof quoteProvider !== "function") {
    return { ok: false, status: 400, code: "PROVIDER_SWAP_VENUE_UNSUPPORTED",
      error: "Venue has no verified execution adapter/server quote.",
      orderCreated: false, retrySafe: true, intent: null, disclosure: PROVIDER_SWAP_DISCLOSURE };
  }
  // PS-03: existing intent recovers before envelope/quote/cap checks, so a
  // retry never depends on a fresh quote or remaining daily capacity.
  const recovered = await recoverProviderSwapIntent({ store, value: validated.value });
  if (recovered) return { ...recovered, disclosure: PROVIDER_SWAP_DISCLOSURE };
  // F5 envelope before quote/journal/provider: allowlist + caps. PS-R08:
  // USD valuation is fetched only after allowlist/route checks inside the
  // envelope validator's inputs are known, from a fresh identity-bound
  // observed price; a caller-supplied amountUsd is never trusted.
  let valuation = envelope?.valuation ?? null;
  let envCheck = validateProviderSwapEnvelope({
    value: validated.value, valuation,
    dailyUsdUsed: envelope?.dailyUsdUsed ?? 0, env: envelope?.env ?? {}, now,
  });
  if (!envCheck.ok && envCheck.code === "PROVIDER_SWAP_USD_VALUATION_UNAVAILABLE"
      && !valuation && typeof envelope?.valuationProvider === "function") {
    try { valuation = await envelope.valuationProvider(validated.value); }
    catch { valuation = null; }
    envCheck = validateProviderSwapEnvelope({
      value: validated.value, valuation,
      dailyUsdUsed: envelope?.dailyUsdUsed ?? 0, env: envelope?.env ?? {}, now,
    });
  }
  if (!envCheck.ok) return { ...envCheck, status: 403, intent: null, disclosure: PROVIDER_SWAP_DISCLOSURE };
  // F3 fresh server re-quote; client quote fields never used.
  let quote;
  try { quote = await quoteProvider(validated.value); } catch { quote = null; }
  const quoted = applyServerQuote(validated.value, quote, now);
  if (!quoted.ok) return { ...quoted, status: 422, intent: null, disclosure: PROVIDER_SWAP_DISCLOSURE };
  const value = { ...quoted.value, amountUsd: envCheck.amountUsd, maxDailyUsd: envCheck.maxDailyUsd };
  const result = await createProviderSwap({ gate, gateProvider, store, provider, value, now, nowProvider });
  return { ...result, disclosure: PROVIDER_SWAP_DISCLOSURE };
}

/** Status bound to the journaled intent key + provider id + venue. */
export async function providerSwapIntentStatus({ store, adapters, idempotencyKey, providerId, ownerWallet, verifyEvmTransfer }) {
  const owner = String(ownerWallet ?? "").trim().toLowerCase();
  const intent = await store.get(owner ? `${owner}:${String(idempotencyKey ?? "")}` : String(idempotencyKey ?? ""));
  const provider = intent ? adapters?.[intent.venue] : null;
  if (!intent || !provider) {
    return { ok: false, status: 404, code: "PROVIDER_SWAP_NOT_FOUND", error: "No recorded provider swap matches that key and provider id." };
  }
  return getProviderSwapStatus({ store, provider, idempotencyKey, providerId, ownerWallet, verifyEvmTransfer });
}
