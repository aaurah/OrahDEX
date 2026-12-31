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
const intent = { minReceived: 29, recipient: RECIP, refundAddress: REFUND,
  networkTo: "eth", networkFrom: "eth" };

test("settled: amount mandatory, >= minReceived, distinct payout tx", () => {
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xp" }).reason, "payout_amount_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xp", payoutAmount: "" }).reason,
    "payout_amount_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", refundHash: "0xr", payoutAmount: 30 }).reason,
    "payout_evidence_missing"); // refund hash is not payout evidence
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xp", payoutAmount: 28 }).reason,
    "payout_below_min_received");
  const ok = providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xp", payoutAmount: 29, recipient: RECIP });
  assert.equal(ok.terminalState, "terminal_settled");
  assert.equal(ok.payoutVerified, true);
  assert.equal(ok.evidence.kind, "payout");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xp", payoutAmount: 30,
      recipient: REFUND }).reason, "payout_recipient_mismatch");
});

test("failure: no close without distinct refund tx + amount", () => {
  for (const status of ["failed", "expired", "cancelled", "refunded", "error"]) {
    assert.equal(providerSwapPayoutReconciliation(intent, { status }).reason,
      "refund_evidence_missing", status);
    assert.equal(providerSwapPayoutReconciliation(intent,
      { status, txTo: "0xp", payoutAmount: 30 }).reason,
      "refund_evidence_missing", status); // payout tx is not refund evidence
    assert.equal(providerSwapPayoutReconciliation(intent,
      { status, refundHash: "0xr" }).reason, "refund_amount_missing", status);
  }
  const ok = providerSwapPayoutReconciliation(intent,
    { status: "expired", refundHash: "0xr", refundAmount: 0.01,
      refundAddress: REFUND });
  assert.equal(ok.terminalState, "terminal_failed");
  assert.equal(ok.refundVerified, true);
  assert.equal(ok.evidence.kind, "refund");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", refundHash: "0xr", refundAmount: 1,
      refundAddress: RECIP }).reason, "refund_address_mismatch");
});

test("same hash as both legs is confusion, never verified", () => {
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xsame", refundHash: "0xsame",
      payoutAmount: 30 }).reason, "payout_refund_evidence_confused");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded", payoutHash: "0xsame", refundHash: "0xsame",
      refundAmount: 1 }).reason, "payout_refund_evidence_confused");
});

test("status flow persists evidence with terminal state; missing retains exposure", async () => {
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${OWNER}:k1`, ownerWallet: OWNER,
    state: "created", providerId: "ss-1", depositAddress: RECIP,
    quoteExpiresAt: Date.now() + 60_000, ...intent });
  const failed = await getProviderSwapStatus({ store,
    provider: { async status() { return { status: "failed" }; } },
    idempotencyKey: "k1", providerId: "ss-1", ownerWallet: OWNER });
  assert.equal(failed.intent.state, "created");
  assert.equal(failed.terminal, false);
  const refunded = await getProviderSwapStatus({ store,
    provider: { async status() {
      return { status: "refunded", refundHash: "0xr", refundAmount: 0.01 };
    } },
    idempotencyKey: "k1", providerId: "ss-1", ownerWallet: OWNER });
  assert.equal(refunded.intent.state, "terminal_failed");
  assert.equal(refunded.intent.refundTx, "0xr");
  assert.equal(refunded.intent.refundAmount, 0.01);
  assert.equal(refunded.intent.settlementStatus, "refunded");
  assert.ok(refunded.intent.settlementVerifiedAt > 0);
  assert.equal(refunded.settlementEvidence.kind, "refund");
});

test("journal row round-trips evidence; adapter keeps legs distinct", async () => {
  const row = intentToJournalRow({ idempotencyKey: "k", fingerprint: "f",
    state: "terminal_settled", venue: "simpleswap", coinFrom: "eth",
    networkFrom: "eth", coinTo: "usdt", networkTo: "eth", amount: 1,
    recipient: RECIP, refundAddress: REFUND, payoutTx: "0xp",
    payoutAmount: 29.5, settlementStatus: "finished",
    settlementVerifiedAt: 1234 });
  assert.equal(row.payoutTx, "0xp");
  assert.equal(row.payoutAmount, "29.5");
  const back = journalRowToIntent({ ...row, createdAt: new Date(1),
    updatedAt: new Date(2) });
  assert.equal(back.payoutTx, "0xp");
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
  await store.update("k2", { state: "terminal_failed", refundTx: "0xr",
    refundAmount: 0.5, settlementStatus: "refunded",
    settlementVerifiedAt: 99 });
  assert.equal(rows.get("k2").refundTx, "0xr");
  assert.equal(rows.get("k2").refundAmount, "0.5");

  const adapters = createProviderSwapAdapters({ simpleswap: {
    async create() { throw new Error("unused"); },
    async status() { return { status: "refunded", refundHash: "0xr",
      refundAmount: 2, refundAddress: REFUND }; },
  } });
  const live = await adapters.simpleswap.status("id");
  assert.equal(live.txTo, null); // refund never folded into payout
  assert.equal(live.refundHash, "0xr");
});

test("bridge B-01/B-02 source guards: tri-state, strict chain, eth_chainId", () => {
  const bridge = readFileSync(
    new URL("../src/routes/bridge.ts", import.meta.url), "utf8");
  assert.ok(!bridge.includes("isExpired: true, revealed: true"),
    "manufactured terminal state removed");
  assert.ok(bridge.includes("revealed: boolean | null"));
  assert.ok(bridge.includes("lockStateVerified"));
  assert.ok(bridge.includes("refundCalldata: canRefund ? cancelCalldata : null"));
  assert.ok(!bridge.includes("RPC_FALLBACKS[chainId] ?? RPC_FALLBACKS[1]"));
  assert.ok(!bridge.includes("parseInt(chainIdStr"));
  assert.ok(bridge.includes("/^[0-9]+$/"));
  assert.ok(bridge.includes("getChainId()"));
  assert.ok(bridge.includes("Unsupported chainId"));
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
