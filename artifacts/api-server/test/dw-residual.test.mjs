import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  completionEvidenceDecision,
  autoCompletionDecision,
  uncertainRefundDecision,
  depositEventDecision,
  depositEnvelopeDecision,
} from "../src/lib/dwPolicy.mjs";
import { claimLightningInvoice } from "../src/lib/lightningClaim.ts";
import { applyProcessResult } from "../src/lib/withdrawalAttempts.ts";
import { validateJournal } from "../src/migrations/runMigrations.mjs";

const W = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HOT = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const repo = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const ROW = { txid: null, network: "eth", asset: "ETH", amount: "0.5", recipient: W };
const SERVER_EVIDENCE = {
  source: "server", verified: true, txid: "0xabc", network: "eth", asset: "ETH",
  amount: "0.5", recipient: W, sender: HOT, confirmations: 12,
};

// DW-T01 (R01): caller evidence never completes; route verifies server-side.
test("DW-T01 caller-supplied evidence is rejected", () => {
  const { source, ...callerEvidence } = SERVER_EVIDENCE;
  assert.equal(completionEvidenceDecision({
    row: ROW, txid: "0xabc", evidence: callerEvidence,
  }).code, "DW_EVIDENCE_REQUIRED");
  assert.equal(completionEvidenceDecision({
    row: ROW, txid: "0xabc", evidence: { ...SERVER_EVIDENCE, source: "caller" },
  }).code, "DW_EVIDENCE_REQUIRED");
  const route = src("routes/withdrawals.ts");
  assert.ok(route.includes("verifyWithdrawalTxEvidence({"));
  assert.ok(!route.includes("evidence, reconciliation } = req.body"));
  assert.ok(route.includes("caller-supplied `evidence`/`reconciliation` are IGNORED"));
});

// DW-T02 (R01/R03): sender binding + server confirmation floor.
test("DW-T02 third-party sender and lowered floor are rejected", () => {
  assert.equal(completionEvidenceDecision({
    row: { ...ROW, senders: [HOT] }, txid: "0xabc",
    evidence: { ...SERVER_EVIDENCE, sender: W },
  }).code, "DW_EVIDENCE_SENDER_MISMATCH");
  // Evidence claiming its own floor of 1 cannot weaken the server floor.
  assert.equal(completionEvidenceDecision({
    row: ROW, txid: "0xabc", minConfirmations: 6,
    evidence: { ...SERVER_EVIDENCE, confirmations: 2, minConfirmations: 1 },
  }).code, "DW_EVIDENCE_CONFIRMATIONS");
  assert.equal(completionEvidenceDecision({
    row: { ...ROW, senders: [HOT] }, txid: "0xabc",
    evidence: SERVER_EVIDENCE, minConfirmations: 6,
  }).allowed, true);
  const processor = src("lib/withdrawalProcessor.ts");
  assert.ok(processor.includes("export async function verifyWithdrawalTxEvidence"));
  assert.ok(processor.includes("ERC20_TRANSFER_TOPIC"));
  assert.ok(processor.includes("getSolFinalizedTx"));
});

// DW-T03 (R01): atomic txid uniqueness in migration + schema.
test("DW-T03 txid uniqueness is a database constraint", () => {
  const migration = repo("lib/db/drizzle/0009_dw_residual_journals.sql");
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS "withdrawal_requests_txid_unique"\s+ON "withdrawal_requests" \(lower\("txid"\)\) WHERE "txid" IS NOT NULL/);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS "withdrawal_attempts_txid_unique"/);
  const schema = repo("lib/db/src/schema/withdrawals.ts");
  assert.ok(schema.includes('uniqueIndex("withdrawal_requests_txid_unique")'));
  assert.ok(schema.includes("withdrawalAttemptsTable"));
  assert.ok(schema.includes("depositEventsConsumedTable"));
  // Route also catches the unique violation instead of forcing completion.
  assert.ok(src("routes/withdrawals.ts").includes('updateErr?.code === "23505"'));
});

// DW-T04 (R02): uncertain refund needs server journal reconciliation.
test("DW-T04 uncertain refund caller assertion and live attempts denied", () => {
  const row = { status: "processing", txid: null };
  assert.equal(uncertainRefundDecision({ row, reconciliation: {
    verifiedNoBroadcast: true, method: "trust me", checkedAt: "2026-12-29",
  } }).code, "DW_RECONCILIATION_REQUIRED");
  for (const states of [["reserved"], ["broadcasting"], ["broadcast"], ["no_broadcast", "reserved"], []]) {
    assert.equal(uncertainRefundDecision({ row, reconciliation: {
      source: "server", verifiedNoBroadcast: true, journalVersion: 1,
      attemptStates: states, method: "journal", checkedAt: "2026-12-29",
    } }).allowed, false, states.join(","));
  }
  // Legacy rows without the journal fail closed even if all else matches.
  assert.equal(uncertainRefundDecision({ row, reconciliation: {
    source: "server", verifiedNoBroadcast: true, journalVersion: 0,
    attemptStates: ["no_broadcast"], method: "journal", checkedAt: "2026-12-29",
  } }).allowed, false);
  assert.equal(uncertainRefundDecision({ row, reconciliation: {
    source: "server", verifiedNoBroadcast: true, journalVersion: 1,
    attemptStates: ["no_broadcast", "no_broadcast"], method: "journal", checkedAt: "2026-12-29",
  } }).allowed, true);
  assert.ok(src("routes/withdrawals.ts").includes("serverReconciliation(client, wr)"));
});

// DW-T05 (R03): auto completion requires confirmed evidence on every path.
test("DW-T05 broadcast hash without finality never completes", () => {
  assert.equal(autoCompletionDecision({ row: ROW,
    result: { status: "completed", txid: "0xabc" } }).allowed, false);
  assert.equal(autoCompletionDecision({ row: ROW,
    result: { status: "processing", txid: "0xabc", evidence: SERVER_EVIDENCE } }).allowed, false);
  assert.equal(autoCompletionDecision({ row: ROW, minConfirmations: 6,
    result: { status: "completed", txid: "0xabc", evidence: SERVER_EVIDENCE } }).allowed, true);
  const processor = src("lib/withdrawalProcessor.ts");
  assert.ok(!processor.includes('still marked "completed"'));
  assert.ok(processor.includes("confirmations: floor"));
  assert.ok(processor.includes("awaiting confirmed on-chain evidence"));
  const vault = src("lib/orahVault.ts");
  assert.ok(vault.includes('receipt.status === "reverted"'));
  assert.ok(vault.includes("confirmed = confirmations >= minConfirmations"));
  // BSV + SOL verify evidence after broadcast instead of direct-completing.
  assert.ok(processor.split("verifyWithdrawalTxEvidence({ ...params, txid").length >= 4);
});

// DW-T06 (R04): every retry attempt reserves against the current envelope.
test("DW-T06 retry envelope applies to all statuses and bulk items", () => {
  const route = src("routes/withdrawals.ts");
  const retry = route.slice(route.indexOf("/admin/withdrawals/:id/retry"),
    route.indexOf("/admin/hot-wallet-status"));
  assert.ok(retry.indexOf("lockAndDailyWithdrawalUsage") < retry.indexOf('wr.status === "cancelled"'));
  assert.ok(retry.includes("reserveWithdrawalAttempt(client"));
  const admin = src("routes/admin.ts");
  const bulk = admin.slice(admin.indexOf("/retry-pending-withdrawals"));
  assert.ok(bulk.indexOf("withdrawalEnvelopeDecision") < bulk.indexOf("reserveWithdrawalAttempt"));
  assert.ok(bulk.includes("lockAndDailyWithdrawalUsage(claimClient"));
  const attempts = src("lib/withdrawalAttempts.ts");
  assert.ok(attempts.includes("FROM withdrawal_attempts"));
  assert.ok(attempts.includes("reserved_at >= date_trunc('day'"));
  assert.ok(!attempts.includes("created_at >= date_trunc"));
});

// DW-T07 (R05): Lightning deposit envelope inside the atomic claim.
test("DW-T07 lightning claim envelope denies inside transaction", async () => {
  const wallet = "0x" + "a".repeat(40);
  const rHash = "b".repeat(64);
  let credits = 0, rolledBack = false;
  const deps = {
    gate: () => ({ allowed: true, code: null, error: null }),
    envelope: (walletAddress, amount) => depositEnvelopeDecision(
      { walletAddress, amount }, { DEPOSIT_CREDIT_MAX_PER_EVENT: "0.0001", DEPOSIT_WALLET_ALLOWLIST: wallet }),
    async connect() {
      return {
        async query(sql) {
          if (sql === "ROLLBACK") rolledBack = true;
          if (sql.includes("FOR UPDATE")) {
            return { rows: [{ wallet_address: wallet, amount_sat: 12345, status: "pending" }] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
    async credit() { credits++; },
  };
  const denied = await claimLightningInvoice(deps, { rHash, wallet, amountSat: 12345 });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "DW_PER_EVENT_CAP");
  assert.equal(credits, 0);
  assert.equal(rolledBack, true);
  const route = src("routes/lightning.ts");
  assert.ok(route.includes("depositEnvelopeDecision({ walletAddress, amount: amountBtc }"));
  const claim = src("lib/lightningClaim.ts");
  assert.ok(claim.indexOf("deps.envelope") > claim.indexOf("FOR UPDATE"));
  assert.ok(claim.indexOf("deps.envelope") < claim.indexOf("deps.credit"));
});

// DW-T08 (R06): guard revalidates immediately before transmission.
test("DW-T08 guards sit at vault, BSV and SOL transmission boundaries", () => {
  const vault = src("lib/orahVault.ts");
  assert.ok(vault.indexOf("await params.guard();") < vault.indexOf("walletClient.writeContract"));
  assert.ok(vault.includes("vaultWithdraw requires a transmission guard"));
  const bsv = src("lib/bsvWallet.ts");
  assert.ok(bsv.indexOf("options.guard({ txid: signedTxid })") < bsv.indexOf("arcBroadcast(txHex)"));
  const sol = src("lib/solanaWallet.ts");
  assert.ok(sol.indexOf("await guard();") < sol.indexOf('rpcCall("sendTransaction"'));
  const processor = src("lib/withdrawalProcessor.ts");
  assert.ok(processor.includes("guard: async () => { assertWithdrawalsAllowed(); await params.guard?.(); }"));
  assert.ok(processor.includes("guard: async (info) => { assertWithdrawalsAllowed(); await params.guard?.(info); }"));
  assert.ok(src("lib/withdrawalAttempts.ts").includes('markAttemptState(db, attemptId, "broadcasting"'));
});

// DW-T09 (R07): consumed-event journal, scanners still evidence-free, disabled.
test("DW-T09 watcher events consumed atomically; watchers stay disabled", () => {
  for (const f of ["lib/evmDepositWatcher.ts", "lib/bsvDepositWatcher.ts"]) {
    const s = src(f);
    assert.ok(s.includes("INSERT INTO deposit_events_consumed"), f);
    assert.ok(s.includes("ON CONFLICT (event_key) DO NOTHING"), f);
    assert.ok(s.includes("already consumed"), f);
    assert.ok(s.indexOf("deposit_events_consumed") < s.lastIndexOf("creditBalanceCanonical"), f);
    // Scanner tick supplies no tx-level event, so credits stay refused.
    const tick = s.slice(s.indexOf("export async function scanTick"));
    assert.ok(!tick.includes("depositEvent:"), f);
  }
  const state = src("lib/moneyPathState.mjs");
  assert.ok(state.includes("BSV_DEPOSIT_WATCHER_ACTIVE = false"));
  assert.ok(state.includes("BSV_MEMPOOL_WATCHER_ACTIVE = false"));
  assert.ok(state.includes("EVM_DEPOSIT_WATCHER_ACTIVE = false"));
});

// DW-T10 (R07): exact amount, recipient binding, confirmation floor.
test("DW-T10 deposit event exact-amount and recipient binding", () => {
  const event = { verified: true, txId: "0xdef", outputId: "0", chainId: 1,
    ownerWallet: W, recipient: HOT, asset: "ETH", amount: "1", confirmations: 12 };
  assert.equal(depositEventDecision({ event, ownerWallet: W, asset: "ETH",
    amount: "0.5", depositAddress: HOT }).code, "DW_DEPOSIT_EVENT_AMOUNT");
  assert.equal(depositEventDecision({ event, ownerWallet: W, asset: "ETH",
    amount: "1", depositAddress: W }).code, "DW_DEPOSIT_EVENT_RECIPIENT");
  assert.equal(depositEventDecision({ event: { ...event, confirmations: 3 },
    ownerWallet: W, asset: "ETH", amount: "1", depositAddress: HOT,
    minConfirmations: 6 }).code, "DW_DEPOSIT_EVENT_CONFIRMATIONS");
  const ok = depositEventDecision({ event, ownerWallet: W, asset: "ETH",
    amount: "1", depositAddress: HOT, minConfirmations: 6 });
  assert.equal(ok.allowed, true);
  assert.equal(ok.eventKey, "1:0xdef:0");
});

// DW-T11 (R02/R03/R04): applyProcessResult state transitions on a fake DB.
test("DW-T11 attempt journal transitions for confirmed/unconfirmed/none", async () => {
  function fakeDb({ uniqueViolation = false } = {}) {
    const calls = [];
    return {
      calls,
      async query(sql, params) {
        calls.push({ sql, params });
        if (uniqueViolation && sql.includes("status = 'completed'")) {
          throw Object.assign(new Error("duplicate key"), { code: "23505" });
        }
        return { rows: [{ id: "w1" }] };
      },
    };
  }
  const row = { network: "eth", asset: "ETH", amount: "0.5", recipient: W };
  let db = fakeDb();
  let applied = await applyProcessResult(db, { id: "w1", attemptId: "a1", row,
    minConfirmations: 6,
    result: { status: "processing", broadcastState: "broadcast", txid: "0xabc" } });
  assert.equal(applied.status, "processing");
  assert.ok(db.calls.some((c) => c.sql.includes("withdrawal_attempts") && c.params[1] === "broadcast"));

  db = fakeDb();
  applied = await applyProcessResult(db, { id: "w1", attemptId: "a1", row,
    minConfirmations: 6,
    result: { status: "pending", broadcastState: "none", note: "No broadcast attempted: halted" } });
  assert.equal(applied.status, "pending");
  assert.ok(db.calls.some((c) => c.sql.includes("withdrawal_attempts") && c.params[1] === "no_broadcast"));

  db = fakeDb();
  applied = await applyProcessResult(db, { id: "w1", attemptId: "a1", row,
    minConfirmations: 6,
    result: { status: "completed", broadcastState: "broadcast", txid: "0xabc", evidence: SERVER_EVIDENCE } });
  assert.equal(applied.status, "completed");
  assert.ok(db.calls.some((c) => c.sql.includes("withdrawal_attempts") && c.params[1] === "confirmed"));

  db = fakeDb({ uniqueViolation: true });
  applied = await applyProcessResult(db, { id: "w1", attemptId: "a1", row,
    minConfirmations: 6,
    result: { status: "completed", broadcastState: "broadcast", txid: "0xabc", evidence: SERVER_EVIDENCE } });
  assert.equal(applied.status, "processing");
});

// DW-T12: migration 0009 journal consistency + additive journals.
test("DW-T12 migration journal matches files including 0009", () => {
  const dir = new URL("../../../lib/db/drizzle/", import.meta.url);
  const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8"));
  const tags = readdirSync(dir).filter((f) => f.endsWith(".sql"))
    .map((f) => f.replace(/\.sql$/, ""));
  assert.deepEqual(validateJournal(journal, tags).at(-1), "0013_provider_swap_settlement_evidence");
  const migration = repo("lib/db/drizzle/0009_dw_residual_journals.sql");
  assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS "withdrawal_attempts"'));
  assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS "deposit_events_consumed"'));
  assert.ok(migration.includes('"attempt_journal_version" integer NOT NULL DEFAULT 0'));
  assert.ok(!/DROP TABLE|DROP COLUMN|DELETE FROM/.test(migration));
});
