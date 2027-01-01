import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import {
  canonicalDecimal, exactDecimalEqual, canonicalEvmWallet, depositEventIdentity, settlementTransitionDecision,
  withdrawalResumeDecision, WITHDRAWAL_RECORDED_MESSAGE,
} from "../src/lib/escrowDwR2.mjs";
import {
  claimWithdrawalAttempt, executeClaimedWithdrawal, resumeReservedWithdrawals,
} from "../src/lib/withdrawalAttempts.ts";
import { validateJournal } from "../src/migrations/runMigrations.mjs";

const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const repo = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OWNER_CHECKSUM = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
const DEPOSIT = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TX = "0x" + "cd".repeat(32);

// Gates for the in-process guard checks in this file only.
process.env.TRADING_KILL_SWITCH = "false";
process.env.WITHDRAWALS_ENABLED = "true";
process.env.WITHDRAWAL_MAX_PER_REQUEST = "10";
process.env.WITHDRAWAL_DAILY_CAP_PER_WALLET = "10";
process.env.WITHDRAWAL_DAILY_CAP_SYSTEM = "10";
process.env.WITHDRAWAL_WALLET_ALLOWLIST = OWNER; // R30-T5: allowlist required

// ── REL-01/02 ────────────────────────────────────────────────────────────────
test("REL-01 settlement transitions: legal, duplicate, stale, terminal", () => {
  assert.equal(settlementTransitionDecision("signed_unknown", "submitted").allowed, true);
  assert.equal(settlementTransitionDecision("submitted", "confirmed").allowed, true);
  assert.equal(settlementTransitionDecision("submitted", "submitted").allowed, false);
  assert.equal(settlementTransitionDecision("confirmed", "reverted").allowed, false);
  assert.equal(settlementTransitionDecision("withheld", "submitted").allowed, false);
  assert.equal(settlementTransitionDecision("withheld", "superseded").allowed, true);
  assert.equal(settlementTransitionDecision(null, "bogus").allowed, false);
});

const nodeRequire = createRequire(import.meta.url);
async function loadTs(rel, dependencies, env = {}) {
  const ts = nodeRequire("typescript");
  const source = readFileSync(new URL(rel, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, Buffer, console, setTimeout, clearTimeout,
    process: { env },
    require(name) { return name in dependencies ? dependencies[name] : nodeRequire(name); },
  });
  return exports;
}

function fakeSettlementDb(state) {
  return {
    async query(text, params = []) {
      const q = text.replace(/\s+/g, " ").toLowerCase();
      if (q.includes("to_regclass('evm_settlement_submissions')")) {
        return { rows: [{ table_ok: state.schemaOk, column_count: state.schemaOk ? 7 : 0, index_ok: state.schemaOk }] };
      }
      if (q.startsWith("update evm_settlement_submissions")) {
        const [id, status, allowedFrom] = params;
        const row = state.rows.get(id);
        if (!row || !allowedFrom.includes(row.status)) return { rows: [] };
        row.status = status;
        return { rows: [{ settlement_id: id, status }] };
      }
      throw new Error(`unexpected query: ${q}`);
    },
  };
}

test("REL-01 mark verifies exactly one expected row; REL-02 schema verified not created", async () => {
  const state = { schemaOk: true, rows: new Map([["s1", { status: "signed_unknown" }]]) };
  const mod = await loadTs("../src/lib/evmSettlementSubmission.ts", {
    "@workspace/db": { pool: fakeSettlementDb(state) },
    "./escrowRelayerGuard.mjs": await import("../src/lib/escrowRelayerGuard.mjs"),
    "./escrowDwR2.mjs": await import("../src/lib/escrowDwR2.mjs"),
  });
  const db = fakeSettlementDb(state);
  await mod.markSettlementSubmission("S1", "submitted", db);
  assert.equal(state.rows.get("s1").status, "submitted");
  // Duplicate mark and missing row are rejected, not silently zero-row.
  await assert.rejects(mod.markSettlementSubmission("s1", "submitted", db), /did not apply/);
  await assert.rejects(mod.markSettlementSubmission("missing", "submitted", db), /did not apply/);
  await mod.markSettlementSubmission("s1", "confirmed", db);
  await assert.rejects(mod.markSettlementSubmission("s1", "reverted", db), /did not apply/);
  // Missing schema fails closed before any transition.
  state.schemaOk = false;
  await assert.rejects(mod.verifySettlementSubmissionJournal(db), /fail closed/);
  const source = src("lib/evmSettlementSubmission.ts");
  assert.ok(!source.includes("CREATE TABLE"), "runtime must not create the journal");
  assert.ok(!source.includes("CREATE INDEX"), "runtime must not create journal indexes");
});

// ── DEP-01/02 ────────────────────────────────────────────────────────────────
test("DEP-02 canonical wallet identity is lowercase and strict", () => {
  assert.equal(canonicalEvmWallet(OWNER_CHECKSUM), OWNER);
  assert.equal(canonicalEvmWallet(OWNER), OWNER);
  assert.throws(() => canonicalEvmWallet("0x123"), /Invalid EVM/);
  assert.throws(() => canonicalEvmWallet(""), /Invalid EVM/);
});

test("DEP-01 event identity binds log index, recipient, asset, amount", () => {
  const base = { chainId: 1, txHash: TX, eventIndex: 3, recipient: DEPOSIT, asset: "ETH", amount: "1.0" };
  const a = depositEventIdentity(base);
  assert.equal(a.key, depositEventIdentity({ ...base, amount: "1" }).key);
  assert.notEqual(a.key, depositEventIdentity({ ...base, eventIndex: 4 }).key);
  assert.notEqual(a.key, depositEventIdentity({ ...base, recipient: OWNER }).key);
  assert.notEqual(a.key, depositEventIdentity({ ...base, asset: "USDT" }).key);
  assert.notEqual(a.key, depositEventIdentity({ ...base, amount: "2" }).key);
  assert.equal(depositEventIdentity({ ...base, eventIndex: -1 }).eventIndex, -1);
  assert.throws(() => depositEventIdentity({ ...base, eventIndex: undefined }), /eventIndex/);
  assert.throws(() => depositEventIdentity({ ...base, amount: "0" }), /positive/);
});

function fakeDepositDb() {
  const events = new Map(); // chain:tx:eventIndex -> row
  const addresses = new Map(); // lower(user_wallet) -> deposit_address
  const credits = [];
  const legacy = new Set(); // chain:tx with legacy row
  const query = async (text, params = []) => {
    const q = text.replace(/\s+/g, " ").toLowerCase();
    if (q.includes("to_regclass('evm_deposit_addresses')")) {
      return { rows: [{ addresses_ok: true, verified_ok: true, column_count: 3, event_index_ok: true, wallet_index_ok: true, address_index_ok: true }] };
    }
    if (q === "begin" || q === "commit" || q === "rollback") return { rows: [] };
    if (q.startsWith("select deposit_address from evm_deposit_addresses")) {
      const found = addresses.get(params[0]);
      if (Array.isArray(found)) return { rows: found.map((d) => ({ deposit_address: d })) };
      return { rows: found ? [{ deposit_address: found }] : [] };
    }
    if (q.startsWith("insert into evm_deposit_addresses")) {
      if (addresses.has(params[0])) return { rows: [] };
      addresses.set(params[0], params[1]);
      return { rows: [{ deposit_address: params[1] }] };
    }
    if (q.includes("event_index is null") && q.startsWith("select 1")) {
      return { rows: legacy.has(`${params[0]}:${params[1]}`) ? [{}] : [] };
    }
    if (q.startsWith("insert into evm_deposits_verified")) {
      const [txHash, chainId, userWallet, asset, amount, depositAddress, eventIndex, recipient] = params;
      const key = `${chainId}:${txHash}:${eventIndex}`;
      if (events.has(key)) return { rows: [] };
      events.set(key, { user_wallet: userWallet, asset, amount, deposit_address: depositAddress, recipient });
      return { rows: [{ tx_hash: txHash }] };
    }
    if (q.startsWith("select user_wallet, asset")) {
      const row = events.get(`${params[0]}:${params[1]}:${params[2]}`);
      return { rows: row ? [row] : [] };
    }
    throw new Error(`unexpected query: ${q}`);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  return { pool, events, addresses, credits, legacy };
}

async function loadDepositModule(fake) {
  return loadTs("../src/lib/depositAddresses.ts", {
    "@workspace/db": { pool: fake.pool },
    "@noble/secp256k1": { getPublicKey: () => new Uint8Array(65).fill(7) },
    "@noble/hashes/sha3.js": { keccak_256: () => new Uint8Array(32).fill(9) },
    "./canonicalCredit.js": {
      creditBalanceCanonical: async (_client, wallet, asset, amount) => {
        fake.credits.push({ wallet, asset, amount });
      },
    },
    "./reservedLedgerIdentity.mjs": await import("../src/lib/reservedLedgerIdentity.mjs"),
    "./spotTradingFlags.mjs": await import("../src/lib/spotTradingFlags.mjs"),
    "./dwPolicy.mjs": await import("../src/lib/dwPolicy.mjs"),
    "./escrowDwR2.mjs": await import("../src/lib/escrowDwR2.mjs"),
  }, {
    EVM_WALLET_SECRET: "test-only-secret",
    TRADING_KILL_SWITCH: "false",
    DEPOSIT_CREDITING_ENABLED: "true",
    DEPOSIT_CREDIT_MAX_PER_EVENT: "10",
    DEPOSIT_WALLET_ALLOWLIST: OWNER,
  });
}

test("DEP-01 multiple events in one tx credit once each; replay/mismatch/legacy refused", async () => {
  const fake = fakeDepositDb();
  fake.addresses.set(OWNER, DEPOSIT);
  const mod = await loadDepositModule(fake);
  const ev = (eventIndex, amount, extra = {}) => ({
    txHash: TX, chainId: 1, eventIndex, userWallet: OWNER_CHECKSUM,
    asset: "ETH", amount, recipient: DEPOSIT, depositAddress: DEPOSIT, ...extra,
  });
  // Two distinct transfer events in the SAME transaction both credit.
  assert.equal(await mod.recordAndCreditDeposit(ev(3, "1")), true);
  assert.equal(await mod.recordAndCreditDeposit(ev(4, "2")), true);
  assert.equal(fake.credits.length, 2);
  assert.equal(fake.credits[0].wallet, OWNER, "credit uses canonical wallet");
  // Exact replay: no second credit.
  assert.equal(await mod.recordAndCreditDeposit(ev(3, "1")), false);
  assert.equal(fake.credits.length, 2);
  // Replay with wrong amount / asset / recipient is refused loudly.
  await assert.rejects(mod.recordAndCreditDeposit(ev(3, "9")), /replay does not match/);
  await assert.rejects(mod.recordAndCreditDeposit(ev(3, "1", { asset: "USDT" })), /replay does not match/);
  await assert.rejects(
    mod.recordAndCreditDeposit(ev(5, "1", { recipient: OWNER })), /not the owner's deposit address/);
  assert.equal(fake.credits.length, 2);
  // Legacy tx-level row (pre-0011, e.g. reorg-era history) blocks event
  // credit of that transaction until operator reconciliation.
  const legacyTx = "0x" + "ef".repeat(32);
  fake.legacy.add(`1:${legacyTx}`);
  await assert.rejects(
    mod.recordAndCreditDeposit({ ...ev(0, "1"), txHash: legacyTx }), /legacy tx-level/);
  assert.equal(fake.credits.length, 2);
});

test("DEP-01 reorg: same event replay never double-credits; replacement tx is a distinct event requiring finality", async () => {
  const fake = fakeDepositDb();
  fake.addresses.set(OWNER, DEPOSIT);
  const mod = await loadDepositModule(fake);
  const ev = (txHash) => ({
    txHash, chainId: 1, eventIndex: 3, userWallet: OWNER, asset: "ETH",
    amount: "1", recipient: DEPOSIT, depositAddress: DEPOSIT,
  });
  assert.equal(await mod.recordAndCreditDeposit(ev(TX)), true);
  // Reorg re-presentation of the identical event: replay, no double credit.
  assert.equal(await mod.recordAndCreditDeposit(ev(TX)), false);
  assert.equal(fake.credits.length, 1);
  // A reorg replacement transaction has a different hash and therefore a
  // distinct event identity: callers must only credit after finality
  // (watcher requires 6 confirmations + depositEventDecision), and a
  // post-finality reorg is operator reconciliation, never auto-recredit.
  const replacement = "0x" + "ab".repeat(32);
  assert.notEqual(depositEventIdentity({ chainId: 1, txHash: TX, eventIndex: 3, recipient: DEPOSIT, asset: "ETH", amount: "1" }).key,
    depositEventIdentity({ chainId: 1, txHash: replacement, eventIndex: 3, recipient: DEPOSIT, asset: "ETH", amount: "1" }).key);
  assert.ok(src("lib/evmDepositWatcher.ts").includes("const CONFIRMATIONS = 6"));
});

test("DEP-02 checksummed and lowercase wallet share one deposit address", async () => {
  const fake = fakeDepositDb();
  const mod = await loadDepositModule(fake);
  const first = await mod.getOrCreateDepositAddress(OWNER_CHECKSUM);
  const second = await mod.getOrCreateDepositAddress(OWNER);
  assert.equal(first.isNew, true);
  assert.equal(second.isNew, false);
  assert.equal(second.depositAddress, first.depositAddress);
  assert.deepEqual([...fake.addresses.keys()], [OWNER]);
  assert.equal(await mod.getDepositAddress(OWNER_CHECKSUM), first.depositAddress);
  const source = src("lib/depositAddresses.ts");
  assert.ok(!source.includes("CREATE TABLE"), "runtime must not create deposit tables");
});

test("DEP-01 authoritative ownership: wrong owner, missing and duplicate registry refused", async () => {
  const ev = (extra = {}) => ({
    txHash: TX, chainId: 1, eventIndex: 3, userWallet: OWNER,
    asset: "ETH", amount: "1", recipient: DEPOSIT, depositAddress: DEPOSIT, ...extra,
  });
  // Internally consistent but unregistered: refused, nothing credited.
  let fake = fakeDepositDb();
  let mod = await loadDepositModule(fake);
  await assert.rejects(mod.recordAndCreditDeposit(ev()), /no unique registered/);
  assert.equal(fake.credits.length, 0);
  // Registered to a different deposit address: refused.
  fake = fakeDepositDb();
  fake.addresses.set(OWNER, "0xcccccccccccccccccccccccccccccccccccccccc");
  mod = await loadDepositModule(fake);
  await assert.rejects(mod.recordAndCreditDeposit(ev()), /not the registered deposit address/);
  assert.equal(fake.credits.length, 0);
  // Duplicate registry rows for the owner: refused.
  fake = fakeDepositDb();
  fake.addresses.set(OWNER, [DEPOSIT, DEPOSIT]);
  mod = await loadDepositModule(fake);
  await assert.rejects(mod.recordAndCreditDeposit(ev()), /no unique registered/);
  assert.equal(fake.credits.length, 0);
  // Correct registered owner credits; recordVerifiedDeposit same binding.
  fake = fakeDepositDb();
  fake.addresses.set(OWNER, DEPOSIT);
  mod = await loadDepositModule(fake);
  assert.equal(await mod.recordVerifiedDeposit(ev({ eventIndex: 9 })), true);
  assert.equal(await mod.recordAndCreditDeposit(ev()), true);
  assert.equal(fake.credits.length, 1);
  const source = src("lib/depositAddresses.ts");
  assert.ok(source.includes("FOR SHARE"), "ownership checked under lock in credit tx");
});

test("DEP-02 exact decimal: float-colliding amounts stay distinct", () => {
  assert.equal(canonicalDecimal("1.000"), "1");
  assert.equal(canonicalDecimal("0.100000000000000001"), "0.100000000000000001");
  assert.equal(exactDecimalEqual("1", "1.000"), true);
  // These collapse to the same float64; exact comparison must not.
  assert.equal(Number("1.000000000000000001"), Number("1"));
  assert.equal(exactDecimalEqual("1.000000000000000001", "1"), false);
  assert.equal(exactDecimalEqual("123456789012345678.123456789012345678",
    "123456789012345678.123456789012345679"), false);
  assert.equal(canonicalDecimal("1234567890123456789"), null, "beyond numeric(36,18)");
  assert.equal(canonicalDecimal("1.1234567890123456789"), null);
  assert.equal(canonicalDecimal("1e3"), null);
  const base = { chainId: 1, txHash: TX, eventIndex: 3, recipient: DEPOSIT, asset: "ETH" };
  assert.notEqual(depositEventIdentity({ ...base, amount: "1.000000000000000001" }).key,
    depositEventIdentity({ ...base, amount: "1" }).key);
  assert.throws(() => depositEventIdentity({ ...base, amount: "1234567890123456789" }), /numeric/);
  assert.ok(!src("lib/depositAddresses.ts").includes("Number(row.amount)"));
});

// ── WD-01/02 ─────────────────────────────────────────────────────────────────
test("WD-02 recorded wording does not overstate submission", () => {
  assert.equal(WITHDRAWAL_RECORDED_MESSAGE,
    "Withdrawal request recorded. Processing has been scheduled. " +
    "On-chain submission and confirmation have not yet been verified.");
  const route = src("routes/withdrawals.ts");
  assert.ok(route.includes("WITHDRAWAL_RECORDED_MESSAGE"));
  assert.ok(!route.includes("processing on-chain now"));
});

test("WD-01 resume decision: only reserved may resume", () => {
  assert.equal(withdrawalResumeDecision("reserved").allowed, true);
  for (const state of ["broadcasting", "broadcast", "confirmed", "no_broadcast"]) {
    assert.equal(withdrawalResumeDecision(state).allowed, false, state);
  }
});

function fakeWithdrawalDb() {
  const attempts = new Map();
  const requests = new Map();
  const db = {
    attempts, requests,
    addAttempt(id, withdrawalId, state = "reserved") {
      attempts.set(id, { id, withdrawal_id: withdrawalId, state, txid: null, claimed_by: null, claim_expires_at: null });
      requests.set(withdrawalId, { id: withdrawalId, status: "processing", txid: null, note: null });
    },
    async query(text, params = []) {
      const q = text.replace(/\s+/g, " ").toLowerCase();
      if (q.includes("set claimed_by = $2")) {
        const a = attempts.get(params[0]);
        const now = Date.now();
        if (!a || a.state !== "reserved") return { rows: [] };
        if (a.claim_expires_at && a.claim_expires_at > now && a.claimed_by !== params[1]) return { rows: [] };
        a.claimed_by = params[1];
        a.claim_expires_at = now + params[2] * 1000;
        return { rows: [{ id: a.id }] };
      }
      if (q.includes("set state = 'broadcasting'") && q.includes("claimed_by = $2")) {
        const a = attempts.get(params[0]);
        if (!a || a.state !== "reserved" || a.claimed_by !== params[1]
            || !(a.claim_expires_at > Date.now())) return { rows: [] };
        a.state = "broadcasting";
        if (params[2]) a.txid = params[2];
        return { rows: [{ id: a.id }] };
      }
      if (q.includes("set claimed_by = null")) {
        const a = attempts.get(params[0]);
        if (a && a.state === "reserved" && a.claimed_by === params[1]) {
          a.claimed_by = null; a.claim_expires_at = null;
        }
        return { rows: [] };
      }
      if (q.startsWith("update withdrawal_attempts")) {
        const a = attempts.get(params[0]);
        const preds = params[3];
        if (!a || (Array.isArray(preds) && !preds.includes(a.state))) return { rows: [] };
        a.state = params[1]; if (params[2]) a.txid = params[2];
        return { rows: [{ id: a.id }] };
      }
      if (q.startsWith("update withdrawal_requests")) {
        const r = requests.get(params.at(-1)) ?? requests.get(params[1]);
        if (r) {
          if (q.includes("status = 'completed'")) { r.status = "completed"; r.txid = params[0]; }
          else if (q.includes("status = 'pending'")) r.status = "pending";
          else if (q.includes("status = 'processing'")) { r.status = "processing"; if (params[1]) r.txid = r.txid ?? params[0]; }
        }
        return { rows: r ? [{ id: r.id }] : [] };
      }
      if (q.includes("from withdrawal_requests w")) {
        return { rows: db.resumeRows ?? [] };
      }
      if (q.includes("sum(amount)")) {
        return { rows: [{ wallet_used: "0", system_used: "0" }] };
      }
      throw new Error(`unexpected query: ${q}`);
    },
  };
  return db;
}

const JOB = {
  id: "w1", attemptId: "a1", walletAddress: OWNER,
  row: { network: "eth", asset: "ETH", amount: "0.5", recipient: DEPOSIT },
};
const deps = (processFn) => ({
  process: processFn, minConfirmations: () => 6, gateAllowed: () => true,
});

test("WD-01 two workers: exactly one claims and broadcasts", async () => {
  const db = fakeWithdrawalDb();
  db.addAttempt("a1", "w1");
  let broadcasts = 0;
  const processFn = async ({ guard }) => {
    await guard({ txid: "0xtx1" });
    broadcasts++;
    return { status: "processing", broadcastState: "broadcast", txid: "0xtx1" };
  };
  const [r1, r2] = await Promise.all([
    executeClaimedWithdrawal(db, JOB, "worker-1", deps(processFn)),
    executeClaimedWithdrawal(db, JOB, "worker-2", deps(processFn)),
  ]);
  assert.equal(broadcasts, 1);
  assert.deepEqual([r1.outcome, r2.outcome].sort(), ["applied", "not_claimed"]);
  assert.equal(db.attempts.get("a1").state, "broadcast");
});

test("WD-01 exit after commit / during signing: reserved attempt resumes after restart", async () => {
  const db = fakeWithdrawalDb();
  db.addAttempt("a1", "w1");
  // Worker 1 claims then "dies" during signing (throws before guard).
  const died = await executeClaimedWithdrawal(db, JOB, "worker-1", deps(async () => {
    throw new Error("process exited during signing");
  }));
  assert.equal(died.outcome, "released");
  assert.equal(db.attempts.get("a1").state, "reserved");
  assert.equal(db.attempts.get("a1").claimed_by, null);
  // Restarted worker resumes the same attempt and broadcasts once.
  let broadcasts = 0;
  const resumed = await executeClaimedWithdrawal(db, JOB, "worker-2", deps(async ({ guard }) => {
    await guard({ txid: "0xtx2" }); broadcasts++;
    return { status: "processing", broadcastState: "broadcast", txid: "0xtx2" };
  }));
  assert.equal(resumed.outcome, "applied");
  assert.equal(broadcasts, 1);
});

test("WD-01 broadcast response lost / DB down after broadcast: never rebroadcast", async () => {
  const db = fakeWithdrawalDb();
  db.addAttempt("a1", "w1");
  const lost = await executeClaimedWithdrawal(db, JOB, "worker-1", deps(async ({ guard }) => {
    await guard({ txid: "0xtx3" });
    throw new Error("broadcast response lost");
  }));
  assert.equal(lost.outcome, "uncertain");
  assert.equal(db.attempts.get("a1").state, "broadcasting");
  // A restarted worker cannot claim or rebroadcast the uncertain attempt.
  let broadcasts = 0;
  const again = await executeClaimedWithdrawal(db, JOB, "worker-2", deps(async ({ guard }) => {
    await guard({}); broadcasts++;
    return { status: "processing", broadcastState: "broadcast", txid: "0xdup" };
  }));
  assert.equal(again.outcome, "not_claimed");
  assert.equal(broadcasts, 0);
});

test("WD-01 expired lease reclaim cannot double-broadcast (guard is claim-bound)", async () => {
  const db = fakeWithdrawalDb();
  db.addAttempt("a1", "w1");
  assert.equal(await claimWithdrawalAttempt(db, "a1", "worker-1", 600), true);
  assert.equal(await claimWithdrawalAttempt(db, "a1", "worker-2", 600), false);
  // Lease expires; worker-2 reclaims. Worker-1's guard must now fail.
  db.attempts.get("a1").claim_expires_at = Date.now() - 1;
  assert.equal(await claimWithdrawalAttempt(db, "a1", "worker-2", 600), true);
  const { makeBroadcastGuard } = await import("../src/lib/withdrawalAttempts.ts");
  await assert.rejects(makeBroadcastGuard(db, "a1", "worker-1")({ txid: "0xold" }), /claim lost/);
  await makeBroadcastGuard(db, "a1", "worker-2")({ txid: "0xnew" });
  assert.equal(db.attempts.get("a1").state, "broadcasting");
  assert.equal(db.attempts.get("a1").txid, "0xnew");
});

test("WD-01 resume scan: reserved resumes, broadcasting left unresolved, gate off no-ops", async () => {
  const db = fakeWithdrawalDb();
  db.addAttempt("a1", "w1", "reserved");
  db.addAttempt("a2", "w2", "broadcasting");
  db.resumeRows = [
    { id: "w1", wallet_address: OWNER, asset: "ETH", amount: "0.5", network: "eth", recipient: DEPOSIT, attempt_id: "a1", attempt_state: "reserved" },
    { id: "w2", wallet_address: OWNER, asset: "ETH", amount: "0.5", network: "eth", recipient: DEPOSIT, attempt_id: "a2", attempt_state: "broadcasting" },
  ];
  let broadcasts = 0;
  const result = await resumeReservedWithdrawals(db, "resume-1", deps(async ({ guard }) => {
    await guard({ txid: "0xtx4" }); broadcasts++;
    return { status: "processing", broadcastState: "broadcast", txid: "0xtx4" };
  }));
  assert.deepEqual(result, { resumed: 1, skipped: 0, unresolved: 1 });
  assert.equal(broadcasts, 1);
  assert.equal(db.attempts.get("a2").state, "broadcasting");
  const gated = await resumeReservedWithdrawals(db, "resume-1", {
    ...deps(async () => { throw new Error("must not run"); }), gateAllowed: () => false,
  });
  assert.deepEqual(gated, { resumed: 0, skipped: 0, unresolved: 0 });
});

// ── INT-01 sibling parity + migration ────────────────────────────────────────
test("INT-01 sibling surfaces cannot bypass gates", () => {
  // Cloudflare matcher stays disabled for the API-only pilot.
  const cloud = repo("artifacts/orahdex-cloud-api/src/orders.ts");
  assert.ok(cloud.includes("matching_disabled"));
  // Legacy HTLC settlement routes hard-disabled.
  const htlc = src("routes/evmSettlement.ts");
  assert.ok((htlc.match(/SPOT_ONLY_PRODUCT_DISABLED/g) ?? []).length >= 2);
  // Withdrawal alias re-dispatches into the gated handler; admin bulk and
  // single retry use the same claim-bound execution; deposit watcher and
  // deposit routes stay gated/410.
  const withdrawals = src("routes/withdrawals.ts");
  assert.ok(withdrawals.includes('req.url = "/withdrawals"'));
  assert.ok(withdrawals.includes("executeClaimedWithdrawal"));
  const admin = src("routes/admin.ts");
  assert.ok(admin.includes("executeClaimedWithdrawal"));
  assert.ok(!admin.includes("makeBroadcastGuard(pool"));
  // INT-01 admin bulk retry: privileged policy + treasury audit precede
  // claim-bound execution; per-item halt/envelope rechecked; no direct
  // processWithdrawal call anywhere in admin/withdrawals routes.
  const bulkAt = admin.indexOf('router.post("/retry-pending-withdrawals"');
  const bulk = admin.slice(bulkAt);
  assert.ok(bulk.indexOf("requirePrivilegedLedgerPolicy") < bulk.indexOf("executeClaimedWithdrawal"));
  assert.ok(bulk.indexOf("insertPrivilegedTreasuryAudit") < bulk.indexOf("executeClaimedWithdrawal"));
  assert.ok(bulk.includes("withdrawalEnvelopeDecision"));
  assert.ok(!admin.includes("processWithdrawal({"), "admin must not broadcast directly");
  assert.ok(!withdrawals.includes("processWithdrawal({"), "withdrawals must not broadcast directly");
  assert.ok(!withdrawals.includes("makeBroadcastGuard(pool"));
  const watcher = src("lib/evmDepositWatcher.ts");
  assert.ok(watcher.includes("EVM_DEPOSIT_WATCHER_ACTIVE"));
  assert.ok(watcher.includes('spotGateDecision("depositCrediting"'));
  assert.ok(src("routes/deposit.ts").includes("EXCHANGE_DEPOSITS_DISABLED"));
  // App resume tick exists and is gate-checked inside resume.
  assert.ok(src("app.ts").includes("resumeReservedWithdrawals"));
});

test("migration 0011 is journaled, additive and claim/event aware", () => {
  const journal = JSON.parse(repo("lib/db/drizzle/meta/_journal.json"));
  const tags = journal.entries.map((e) => e.tag);
  assert.ok(tags.includes("0011_escrow_dw_r2")); // 0012/0013 appended after
  assert.doesNotThrow(() => validateJournal(journal, tags));
  const sql = repo("lib/db/drizzle/0011_escrow_dw_r2.sql");
  for (const needle of [
    "evm_settlement_submissions", "evm_deposits_verified_event_uidx",
    "evm_deposit_addresses_user_wallet_lower_uidx",
    "evm_deposit_addresses_deposit_address_lower_uidx",
    '"claimed_by"', '"claim_expires_at"', '"event_index"', '"recipient"',
  ]) assert.ok(sql.includes(needle), needle);
  assert.ok(!/DROP TABLE|DELETE FROM|TRUNCATE/i.test(sql));
  // Replacement indexes built before old PK drop (fail leaves PK intact).
  assert.ok(sql.indexOf("evm_deposits_verified_event_uidx")
    < sql.indexOf("DROP CONSTRAINT"));
});

test("ESC-01/02 recovery doc exists and forbids live-contract mutation", () => {
  const doc = repo("docs/escrow-fee-refund-recovery.md");
  assert.ok(doc.includes("immutable"));
  assert.ok(doc.includes("replacement"));
  assert.ok(doc.includes("pull pattern"));
  const contract = repo("artifacts/orahdex-contracts/contracts/OrahDEXOrderbookEscrow.sol");
  assert.ok(contract.includes("address public immutable feeRecipient;"));
});
