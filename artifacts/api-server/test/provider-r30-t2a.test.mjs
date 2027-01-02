// R30 T2a behavioural tests: journal CAS (expected state+version,
// duplicate terminal callbacks idempotent, loser no-op) and verified
// refund closure bound to amount+recipient+original deposit with the
// funded-amount fallback deleted. Gates OFF; no provider is called.
import test from "node:test";
import assert from "node:assert/strict";
import {
  providerSwapPayoutReconciliation,
  getProviderSwapStatus,
  createMemoryProviderSwapStore,
} from "../src/lib/providerSwapExecution.mjs";
import { createJournalProviderSwapStore } from "../src/lib/providerSwapJournal.mjs";
import {
  parseSimpleSwapStatus, parseChangeNowStatus, parseChangellyStatus,
} from "../src/lib/providerStatusEvidence.mjs";

const RECIP = "0x1111111111111111111111111111111111111111";
const REFUND = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333";
const DEPOSIT = "0x4444444444444444444444444444444444444444";
const PAY_TX = "0x" + "a".repeat(64);
const REF_TX = "0x" + "b".repeat(64);
const baseIntent = { venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01, minReceived: 29,
  recipient: RECIP, refundAddress: REFUND };
const refundLive = { status: "refunded", providerId: "ss-1",
  refundHash: REF_TX, refundAmount: 0.01, refundAddress: REFUND,
  providerReportedFundedAmount: 0.01 };
const payoutLive = { status: "finished", providerId: "ss-1", txTo: PAY_TX,
  payoutAmount: 29.5, recipient: RECIP };
const okVerifier = async () => ({ ok: true, amountRaw: "1", confirmations: 5 });

async function statusStore(over = {}) {
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${OWNER}:t2a`, ownerWallet: OWNER,
    state: "created", providerId: "ss-1", depositAddress: DEPOSIT,
    quoteExpiresAt: Date.now() + 60_000, fundedAmount: 0.01,
    ...baseIntent, ...over });
  return store;
}
const status = (store, live, verifyEvmTransfer = okVerifier) =>
  getProviderSwapStatus({ store,
    provider: { async status() { return live; } },
    idempotencyKey: "t2a", providerId: "ss-1", ownerWallet: OWNER,
    verifyEvmTransfer });

// ── CAS: memory + journal stores ─────────────────────────────────────
test("T2a CAS memory: stale state/version loser is no-op, winner applies", async () => {
  const store = await statusStore();
  const read = await store.get(`${OWNER}:t2a`);
  assert.equal(await store.update(`${OWNER}:t2a`,
    { state: "terminal_failed" }, { state: "pending_submission", version: read.version }), false);
  assert.equal(await store.update(`${OWNER}:t2a`,
    { state: "terminal_failed" }, { state: "created", version: read.version + 9 }), false);
  assert.equal((await store.get(`${OWNER}:t2a`)).state, "created");
  assert.equal(await store.update(`${OWNER}:t2a`,
    { state: "terminal_failed", refundTx: REF_TX },
    { state: "created", version: read.version }), true);
  const after = await store.get(`${OWNER}:t2a`);
  assert.equal(after.state, "terminal_failed");
  assert.ok(after.version > read.version);
  // Duplicate terminal callback with the old expectation loses.
  assert.equal(await store.update(`${OWNER}:t2a`,
    { state: "terminal_settled", payoutTx: PAY_TX },
    { state: "created", version: read.version }), false);
  assert.equal((await store.get(`${OWNER}:t2a`)).refundTx, REF_TX);
});

test("T2a CAS journal: concurrent duplicate terminal updates, one winner", async () => {
  const rows = new Map();
  const executor = {
    async insert(row) { if (rows.has(row.idempotencyKey)) return false;
      rows.set(row.idempotencyKey, { ...row, updatedAt: new Date(1_000) }); return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async updateByKey(k, patch) {
      rows.set(k, { ...rows.get(k), ...patch, updatedAt: new Date(2_000) });
      return true;
    },
  };
  const store = createJournalProviderSwapStore(executor);
  await store.put({ idempotencyKey: "k", fingerprint: "f", state: "created",
    venue: "simpleswap", coinFrom: "eth", networkFrom: "eth", coinTo: "usdt",
    networkTo: "eth", amount: 0.01, recipient: RECIP, refundAddress: REFUND });
  const read = await store.get("k");
  assert.equal(read.version, 1_000); // updatedAt ms, no schema change
  const expected = { state: "created", version: read.version };
  const results = await Promise.all([
    store.update("k", { state: "terminal_failed", refundTx: REF_TX }, expected),
    store.update("k", { state: "terminal_settled", payoutTx: PAY_TX }, expected),
  ]);
  assert.deepEqual([...results].sort(), [false, true]);
  const winner = await store.get("k");
  assert.ok(["terminal_failed", "terminal_settled"].includes(winner.state));
  // Loser's evidence never landed.
  if (winner.state === "terminal_failed") assert.equal(winner.payoutTx, null);
  else assert.equal(winner.refundTx, null);
});

test("T2a CAS journal: executor reporting cross-process loss is honoured", async () => {
  const rows = new Map([["k", { idempotencyKey: "k", state: "created",
    updatedAt: new Date(5_000) }]]);
  const store = createJournalProviderSwapStore({
    async insert() { return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async updateByKey() { return false; }, // SQL CAS lost the race
  });
  assert.equal(await store.update("k", { state: "terminal_failed" },
    { state: "created", version: 5_000 }), false);
});

// ── Duplicate / concurrent terminal callbacks via status ─────────────
test("T2a status: duplicate refund callback idempotent, conflict no-op", async () => {
  const store = await statusStore();
  const first = await status(store, refundLive);
  assert.equal(first.intent.state, "terminal_failed");
  assert.equal(first.refundVerified, true);
  assert.equal(first.exposureOpen, false);
  const dup = await status(store, refundLive);
  assert.equal(dup.intent.state, "terminal_failed");
  assert.equal(dup.intent.refundTx, REF_TX);
  // Conflicting later payout word never overwrites the refund close.
  const conflict = await status(store, payoutLive);
  assert.equal(conflict.intent.state, "terminal_failed");
  assert.equal(conflict.intent.refundTx, REF_TX);
  assert.equal(conflict.payoutVerified, false);
  assert.equal(conflict.payoutReason, "already_terminal");
  assert.equal((await store.get(`${OWNER}:t2a`)).state, "terminal_failed");
});

test("T2a status: concurrent payout vs refund callbacks, exactly one closes", async () => {
  const store = await statusStore();
  let call = 0;
  const provider = { async status() { return call++ === 0 ? refundLive : payoutLive; } };
  const slowVerifier = async () => {
    await new Promise((r) => setTimeout(r, 15));
    return { ok: true, amountRaw: "1", confirmations: 5 };
  };
  const args = { store, provider, idempotencyKey: "t2a",
    providerId: "ss-1", ownerWallet: OWNER, verifyEvmTransfer: slowVerifier };
  const [a, b] = await Promise.all([
    getProviderSwapStatus(args), getProviderSwapStatus(args)]);
  const final = await store.get(`${OWNER}:t2a`);
  assert.ok(["terminal_failed", "terminal_settled"].includes(final.state));
  // Both callers report the winner's recorded state, never their own patch.
  assert.equal(a.intent.state, final.state);
  assert.equal(b.intent.state, final.state);
  assert.equal(a.terminal, true);
  assert.equal(b.terminal, true);
});

// ── Verified refund: funded fallback deleted ─────────────────────────
test("T2a refund: intended amount alone never closes; retry with funded does", async () => {
  const store = await statusStore({ fundedAmount: null });
  const unfundedLive = refundLive; // echo only, never proof (T2b B2)
  const unverified = await status(store, unfundedLive);
  assert.equal(unverified.intent.state, "created");
  assert.equal(unverified.terminal, false);
  assert.equal(unverified.exposureOpen, true);
  assert.equal(unverified.retryable, true);
  assert.equal(unverified.refundVerified, false);
  assert.equal(unverified.payoutReason, "refund_funded_amount_unproven");
  // Retryable: once verified funded is persisted it closes once.
  await store.update(`${OWNER}:t2a`, { fundedAmount: 0.01 });
  const retry = await status(store, refundLive);
  assert.equal(retry.intent.state, "terminal_failed");
  assert.equal(retry.refundVerified, true);
});

test("T2a refund: over-funded partial refund retains exposure", () => {
  const r = providerSwapPayoutReconciliation(
    { ...baseIntent, depositAddress: DEPOSIT, fundedAmount: 0.02 },
    { ...refundLive, providerReportedFundedAmount: 0.02, refundAmount: 0.01 });
  assert.equal(r.terminalState, null);
  assert.equal(r.reason, "refund_partial_exposure_retained");
  assert.equal(r.refundExpectedMin, 0.02);
});

test("T2a refund: conflicting funded evidence and wrong recipient reject", () => {
  // Provider echo differing from verified funded vetoes (T2b B2).
  const conflict = providerSwapPayoutReconciliation(
    { ...baseIntent, fundedAmount: 0.01, depositAddress: DEPOSIT },
    { ...refundLive, providerReportedFundedAmount: 0.02, refundAmount: 0.01 });
  assert.equal(conflict.terminalState, null);
  assert.equal(conflict.reason, "refund_funded_amount_mismatch");
  const wrongRecipient = providerSwapPayoutReconciliation(
    { ...baseIntent, depositAddress: DEPOSIT },
    { ...refundLive, refundAddress: RECIP });
  assert.equal(wrongRecipient.terminalState, null);
  assert.equal(wrongRecipient.reason, "refund_address_mismatch");
  // Boolean funded amount is not evidence.
  assert.equal(providerSwapPayoutReconciliation(
    { ...baseIntent, fundedAmount: true, depositAddress: DEPOSIT },
    refundLive).reason,
    "refund_funded_amount_unproven");
});

test("T2a refund: no journaled deposit address = exposure-open, never terminal", async () => {
  const store = await statusStore({ depositAddress: null });
  const r = await status(store, refundLive);
  assert.equal(r.intent.state, "created");
  assert.equal(r.exposureOpen, true);
  assert.equal(r.retryable, true);
  assert.equal(r.payoutReason, "refund_deposit_unbound");
});

test("T2a refund: on-chain floor is funded minus capped fee", async () => {
  const store = await statusStore();
  let seen = null;
  const r = await status(store,
    { ...refundLive, refundAmount: 0.0095, refundFee: 0.001 },
    async (args) => { seen = args; return { ok: true, confirmations: 3 }; });
  assert.equal(r.intent.state, "terminal_failed");
  assert.equal(seen.kind, "refund");
  assert.equal(seen.recipient, REFUND);
  assert.ok(Math.abs(seen.minAmount - 0.009) < 1e-12,
    `floor ${seen.minAmount} != funded-fee 0.009`);
});

test("T2a sibling: payout close unaffected by funded-evidence rule", async () => {
  const store = await statusStore();
  const r = await status(store, payoutLive);
  assert.equal(r.intent.state, "terminal_settled");
  assert.equal(r.payoutVerified, true);
});

// ── Parsers: actual deposit only, never expected ─────────────────────
test("T2a/T2b parsers: amount_from is echo only, never funded proof", () => {
  assert.equal(parseSimpleSwapStatus("ss-1",
    { id: "ss-1", status: "refunded", amount_from: "0.01" }).fundedAmount, null);
  assert.equal(parseSimpleSwapStatus("ss-1",
    { id: "ss-1", status: "refunded", amount_from: "0.01" }).providerReportedFundedAmount, 0.01);
  assert.equal(parseChangeNowStatus("cn-1",
    { id: "cn-1", status: "refunded", amountFrom: 0.02,
      expectedAmountFrom: 0.01 }).providerReportedFundedAmount, 0.02);
  assert.equal(parseChangeNowStatus("cn-1",
    { id: "cn-1", status: "refunded",
      expectedAmountFrom: 0.01 }).providerReportedFundedAmount, null);
  assert.equal(parseChangellyStatus("cl-1",
    [{ id: "cl-1", status: "refunded", amountFrom: 0.03,
       amountExpectedFrom: 0.01 }]).providerReportedFundedAmount, 0.03);
  assert.equal(parseChangellyStatus("cl-1",
    [{ id: "cl-1", status: "refunded",
       amountExpectedFrom: 0.01 }]).providerReportedFundedAmount, null);
});
