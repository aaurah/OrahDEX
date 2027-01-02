// PS-PAY-02 + Bridge B-01/B-02 behavioural regression tests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  providerSwapPayoutReconciliation,
  getProviderSwapStatus,
  createMemoryProviderSwapStore,
} from "../src/lib/providerSwapExecution.mjs";
import {
  createProviderSwapAdapters,
  intentToJournalRow,
  journalRowToIntent,
  createJournalProviderSwapStore,
} from "../src/lib/providerSwapJournal.mjs";

const RECIP = "0x1111111111111111111111111111111111111111";
const REFUND = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333";
const PAY_TX = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REF_TX = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
// R30 T2a: fundedAmount is the verified original-deposit amount;
// intended amount alone no longer binds a refund.
const intent = { amount: 0.01, fundedAmount: 0.01, minReceived: 29, recipient: RECIP, refundAddress: REFUND,
  networkTo: "eth", networkFrom: "eth" };

test("settled: amount mandatory, >= minReceived, distinct payout tx", () => {
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX }).reason, "payout_amount_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX, payoutAmount: "" }).reason,
    "payout_amount_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", refundHash: REF_TX, payoutAmount: 30 }).reason,
    "payout_evidence_missing"); // refund hash is not payout evidence
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX, payoutAmount: 28 }).reason,
    "payout_below_min_received");
  const ok = providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX, payoutAmount: 29, recipient: RECIP });
  assert.equal(ok.terminalState, "terminal_settled");
  assert.equal(ok.payoutVerified, true);
  assert.equal(ok.evidence.kind, "payout");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX, payoutAmount: 30,
      recipient: REFUND }).reason, "payout_recipient_mismatch");
});

test("failure: no close without distinct refund tx + amount", () => {
  for (const status of ["failed", "expired", "cancelled", "refunded", "error"]) {
    assert.equal(providerSwapPayoutReconciliation(intent, { status }).reason,
      "refund_evidence_missing", status);
    assert.equal(providerSwapPayoutReconciliation(intent,
      { status, txTo: PAY_TX, payoutAmount: 30 }).reason,
      "refund_evidence_missing", status); // payout tx is not refund evidence
    assert.equal(providerSwapPayoutReconciliation(intent,
      { status, refundHash: REF_TX }).reason, "refund_amount_missing", status);
  }
  const ok = providerSwapPayoutReconciliation(intent,
    { status: "expired", refundHash: REF_TX, refundAmount: 0.01,
      refundAddress: REFUND });
  assert.equal(ok.terminalState, "terminal_failed");
  assert.equal(ok.refundVerified, true);
  assert.equal(ok.evidence.kind, "refund");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 1,
      refundAddress: RECIP }).reason, "refund_address_mismatch");
});

test("same hash as both legs is confusion, never verified", () => {
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", refundHash: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      payoutAmount: 30 }).reason, "payout_refund_evidence_confused");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", payoutHash: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", refundHash: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      refundAmount: 1 }).reason, "payout_refund_evidence_confused");
});

test("status flow persists evidence with terminal state; missing retains exposure", async () => {
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${OWNER}:k1`, ownerWallet: OWNER,
    state: "created", providerId: "ss-1", depositAddress: RECIP,
    venue: "simpleswap", coinFrom: "ETH", coinTo: "ETH",
    quoteExpiresAt: Date.now() + 60_000, ...intent });
  const failed = await getProviderSwapStatus({ store,
    provider: { async status() { return { status: "failed", providerId: "ss-1" }; } },
    idempotencyKey: "k1", providerId: "ss-1", ownerWallet: OWNER });
  assert.equal(failed.intent.state, "created");
  assert.equal(failed.terminal, false);
  const refunded = await getProviderSwapStatus({ store,
    provider: { async status() {
      return { status: "refunded", providerId: "ss-1", refundHash: REF_TX, refundAmount: 0.01, refundAddress: REFUND };
    } },
    idempotencyKey: "k1", providerId: "ss-1", ownerWallet: OWNER,
    verifyEvmTransfer: async () => ({ ok: true, amountRaw: "10000000000000000", confirmations: 5 }) });
  assert.equal(refunded.intent.state, "terminal_failed");
  assert.equal(refunded.intent.refundTx, REF_TX);
  assert.equal(refunded.intent.refundAmount, 0.01);
  assert.equal(refunded.intent.settlementStatus, "refunded");
  assert.ok(refunded.intent.settlementVerifiedAt > 0);
  assert.equal(refunded.settlementEvidence.kind, "refund");
});

test("journal row round-trips evidence; adapter keeps legs distinct", async () => {
  const row = intentToJournalRow({ idempotencyKey: "k", fingerprint: "f",
    state: "terminal_settled", venue: "simpleswap", coinFrom: "eth",
    networkFrom: "eth", coinTo: "usdt", networkTo: "eth", amount: 1,
    recipient: RECIP, refundAddress: REFUND, payoutTx: PAY_TX,
    payoutAmount: 29.5, settlementStatus: "finished",
    settlementVerifiedAt: 1234 });
  assert.equal(row.payoutTx, PAY_TX);
  assert.equal(row.payoutAmount, "29.5");
  const back = journalRowToIntent({ ...row, createdAt: new Date(1),
    updatedAt: new Date(2) });
  assert.equal(back.payoutTx, PAY_TX);
  assert.equal(back.payoutAmount, 29.5);
  assert.equal(back.settlementVerifiedAt, 1234);

  const rows = new Map();
  const store = createJournalProviderSwapStore({
    async insert(r) { rows.set(r.idempotencyKey, r); return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async updateByKey(k, patch) { rows.set(k, { ...rows.get(k), ...patch }); },
  });
  await store.put({ idempotencyKey: "k2", fingerprint: "f", state: "created",
    venue: "simpleswap", coinFrom: "eth", networkFrom: "eth", coinTo: "usdt",
    networkTo: "eth", amount: 1, recipient: RECIP, refundAddress: REFUND });
  await store.update("k2", { state: "terminal_failed", refundTx: REF_TX,
    refundAmount: 0.5, settlementStatus: "refunded",
    settlementVerifiedAt: 99 });
  assert.equal(rows.get("k2").refundTx, REF_TX);
  assert.equal(rows.get("k2").refundAmount, "0.5");

  const adapters = createProviderSwapAdapters({ simpleswap: {
    async create() { throw new Error("unused"); },
    async status() { return { status: "refunded", providerId: "id", refundHash: REF_TX,
      refundAmount: 2, refundAddress: REFUND }; },
  } });
  const live = await adapters.simpleswap.status("id");
  assert.equal(live.txTo, null); // refund never folded into payout
  assert.equal(live.refundHash, REF_TX);
});


test("PR210: recipient/refund address mandatory, not only when reported", () => {
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX, payoutAmount: 30 }).reason,
    "payout_recipient_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: PAY_TX, payoutAmount: 30, recipient: "  " }).reason,
    "payout_recipient_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.01 }).reason,
    "refund_address_missing");
});

test("PR210: refund bound to funded less documented fee; partial retains", () => {
  const partial = providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.009,
      refundAddress: REFUND });
  assert.equal(partial.terminalState, null);
  assert.equal(partial.refundVerified, false);
  assert.equal(partial.reason, "refund_partial_exposure_retained");
  assert.equal(partial.refundExpectedMin, 0.01);
  // Documented fee explains the shortfall exactly.
  const withFee = providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.009,
      refundFee: 0.001, refundAddress: REFUND });
  assert.equal(withFee.terminalState, "terminal_failed");
  assert.equal(withFee.evidence.refundFee, 0.001);
  assert.equal(withFee.evidence.fundedAmount, 0.01);
  // Fee smaller than shortfall still partial; over-refund and bad fee reject.
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.009,
      refundFee: 0.0005, refundAddress: REFUND }).reason,
    "refund_partial_exposure_retained");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.02,
      refundAddress: REFUND }).reason, "refund_amount_exceeds_funded");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.009,
      refundFee: -1, refundAddress: REFUND }).reason, "refund_fee_invalid");
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, fundedAmount: undefined },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
      refundAddress: REFUND }).reason, "refund_funded_amount_unproven");
});

test("PR210: tx hash format + case-insensitive leg equality", () => {
  for (const bad of ["0xp", "0x" + "a".repeat(63), "a".repeat(64),
      "0x" + "g".repeat(64), PAY_TX + " "]) {
    // trailing space trims to valid; skip it in invalid set below
    if (bad.endsWith(" ")) continue;
    assert.equal(providerSwapPayoutReconciliation(intent,
      { status: "finished", txTo: bad, payoutAmount: 30,
        recipient: RECIP }).reason, "payout_tx_invalid", bad);
  }
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: "0xr", refundAmount: 0.01,
      refundAddress: REFUND }).reason, "refund_tx_invalid");
  // Same hash, different case / 0x presentation = same leg confusion.
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0x" + "AB".repeat(32),
      refundHash: "ab".repeat(32), payoutAmount: 30,
      recipient: RECIP }).reason, "payout_refund_evidence_confused");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", payoutHash: "0X" + "CD".repeat(32),
      refundHash: "0x" + "cd".repeat(32), refundAmount: 0.01,
      refundAddress: REFUND }).reason, "payout_refund_evidence_confused");
  // Distinct valid hashes settle; uppercase EVM hash is well-formed.
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0x" + "AB".repeat(32),
      refundHash: REF_TX, payoutAmount: 30,
      recipient: RECIP }).terminalState, "terminal_settled");
});

test("bridge B-01/B-02 source guards: tri-state, strict chain, eth_chainId", () => {
  const bridge = readFileSync(
    new URL("../src/routes/bridge.ts", import.meta.url), "utf8");
  assert.ok(!bridge.includes("isExpired: true, revealed: true"),
    "manufactured terminal state removed");
  assert.ok(bridge.includes("revealed: boolean | null"));
  assert.ok(bridge.includes("lockStateVerified"));
  assert.ok(bridge.includes("refundCalldata: canRefund ? refundCalldata : null"));
  assert.ok(!bridge.includes("RPC_FALLBACKS[chainId] ?? RPC_FALLBACKS[1]"));
  assert.ok(!bridge.includes("parseInt(chainIdStr"));
  assert.ok(bridge.includes("/^[0-9]+$/"));
  assert.ok(bridge.includes("getChainId()"));
  assert.ok(bridge.includes("Unsupported chainId"));
  // PR210: approved contract check on tx.to, fail closed unconfigured.
  assert.ok(bridge.includes("approvedContract"));
  assert.ok(bridge.includes("contractAddress.toLowerCase() !== approvedContract.toLowerCase()"));
  assert.ok(bridge.includes("No approved HTLC contract configured"));
  assert.ok(bridge.includes("not the approved HTLC contract"));
  // PR210/H1: canRefund requires verified expiry (bindHtlcLockState,
  // behaviourally tested in htlc-recovery.test.mjs); unknown state is
  // reported with a note and no calldata.
  assert.ok(bridge.includes("bindHtlcLockState"));
  assert.ok(bridge.includes("verifyHtlcLockReceipt"));
  assert.ok(bridge.includes("Unable to verify lock state"));
  const ui = readFileSync(new URL(
    "../../bsv-dex/src/components/trading/HtlcLockRecovery.tsx",
    import.meta.url), "utf8");
  assert.ok(ui.includes("boolean | null"));
  assert.ok(ui.includes("Unable to verify lock state"));
  const migration = readFileSync(new URL(
    "../../../lib/db/drizzle/0013_provider_swap_settlement_evidence.sql",
    import.meta.url), "utf8");
  assert.ok(migration.includes("ADD COLUMN IF NOT EXISTS"));
  assert.ok(!/DROP|DELETE/i.test(migration));
});

test("PR211: refund fee cap 10% / signed cap; funded basis label", () => {
  // Fee 20% of funded explaining a matching shortfall still rejects.
  const over = providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.008,
      refundFee: 0.002, refundAddress: REFUND });
  assert.equal(over.terminalState, null);
  assert.equal(over.reason, "refund_fee_exceeds_cap");
  assert.equal(over.fundedBasis, "verified_funded_amount");
  assert.equal(over.feeCapBasis, "default_10pct_of_funded");
  // Exactly 10% is allowed (existing withFee case); signed lower cap binds.
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, maxRefundFee: 0.0005 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.009,
      refundFee: 0.001, refundAddress: REFUND }).reason,
    "refund_fee_exceeds_cap");
  // Signed cap above 10% does not raise the hard ceiling.
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, maxRefundFee: 0.005 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.008,
      refundFee: 0.002, refundAddress: REFUND }).reason,
    "refund_fee_exceeds_cap");
  // R30 T2a: intended amount/amountFrom fallback deleted — neither
  // closes a refund; only verified fundedAmount does.
  for (const patch of [
      { fundedAmount: undefined, amount: 0.01 },
      { fundedAmount: undefined, amount: undefined, amountFrom: 0.01 }]) {
    const r = providerSwapPayoutReconciliation({ ...intent, ...patch },
      { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
        refundAddress: REFUND });
    assert.equal(r.terminalState, null);
    assert.equal(r.reason, "refund_funded_amount_unproven");
  }
  const okBasis = providerSwapPayoutReconciliation(
    { ...intent, amount: undefined, fundedAmount: 0.01 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
      refundAddress: REFUND });
  assert.equal(okBasis.terminalState, "terminal_failed");
  assert.equal(okBasis.evidence.fundedBasis, "verified_funded_amount");
});

test("PR211: unknown network tx hash fails closed, ADA known", () => {
  for (const net of ["unknownnet", "", undefined, "eth-foo"]) {
    assert.equal(providerSwapPayoutReconciliation(
      { ...intent, networkTo: net },
      { status: "finished", txTo: PAY_TX, payoutAmount: 30,
        recipient: RECIP }).reason, "payout_tx_invalid", String(net));
    assert.equal(providerSwapPayoutReconciliation(
      { ...intent, networkFrom: net },
      { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
        refundAddress: REFUND }).reason, "refund_tx_invalid", String(net));
  }
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, networkFrom: "ada" },
    { status: "refunded", refundHash: "c".repeat(64), refundAmount: 0.01,
      refundAddress: REFUND }).terminalState, "terminal_failed");
});

test("PR211: bridge sender/lock binding source guards", () => {
  const bridge = readFileSync(
    new URL("../src/routes/bridge.ts", import.meta.url), "utf8");
  // H1: binding moved into bindHtlcLockState (sender/recipient/token/
  // amount/secretHash/timelock), behaviourally tested in
  // htlc-recovery.test.mjs; route still surfaces both sender fields.
  assert.ok(bridge.includes("bindHtlcLockState"));
  assert.ok(bridge.includes("sender: tx.from, lockSender, lockRecipient"));
});

test("PR211 r2: invalid signed maxRefundFee rejects, never defaults", () => {
  for (const bad of ["abc", "", -0.001, NaN, Infinity, true, {}]) {
    const r = providerSwapPayoutReconciliation(
      { ...intent, maxRefundFee: bad },
      { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
        refundAddress: REFUND });
    assert.equal(r.terminalState, null, String(bad));
    assert.equal(r.reason, "refund_fee_cap_invalid", String(bad));
  }
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
      refundAddress: REFUND }).terminalState, "terminal_failed");
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, maxRefundFee: 0 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.009,
      refundFee: 0.001, refundAddress: REFUND }).reason,
    "refund_fee_exceeds_cap");
});

test("PR211 r2: Solana hash case-sensitive, hex still insensitive", () => {
  const solTx = "A".repeat(64);
  const solMutated = "a".repeat(64);
  const solIntent = { ...intent, networkTo: "sol", networkFrom: "sol",
    recipient: "11111111111111111111111111111111",
    refundAddress: "22222222222222222222222222222222" };
  assert.equal(providerSwapPayoutReconciliation(solIntent,
    { status: "finished", txTo: solTx, refundHash: solMutated,
      payoutAmount: 30, recipient: solIntent.recipient }).terminalState,
    "terminal_settled");
  assert.equal(providerSwapPayoutReconciliation(solIntent,
    { status: "finished", txTo: solTx, refundHash: solTx,
      payoutAmount: 30, recipient: solIntent.recipient }).reason,
    "payout_refund_evidence_confused");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0x" + "AB".repeat(32),
      refundHash: "ab".repeat(32), payoutAmount: 30,
      recipient: RECIP }).reason, "payout_refund_evidence_confused");
});

test("PR211 r2: fundedAmount preferred over intended amount", () => {
  const ok = providerSwapPayoutReconciliation(
    { ...intent, amount: 0.01, amountFrom: 0.01, fundedAmount: 0.008 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.008,
      refundAddress: REFUND });
  assert.equal(ok.terminalState, "terminal_failed");
  assert.equal(ok.evidence.fundedBasis, "verified_funded_amount");
  assert.equal(ok.evidence.fundedAmount, 0.008);
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, amount: 0.01, fundedAmount: 0.008 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
      refundAddress: REFUND }).reason, "refund_amount_exceeds_funded");
  assert.equal(providerSwapPayoutReconciliation(
    { ...intent, amount: 0.01, fundedAmount: 0 },
    { status: "refunded", refundHash: REF_TX, refundAmount: 0.01,
      refundAddress: REFUND }).reason, "refund_funded_amount_unproven");
});
