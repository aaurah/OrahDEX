import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { wipeLegacyPlaintextSecrets } from "../scripts/wipe-legacy-plaintext-secrets.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const deposit = read("../src/routes/deposit.ts");
const IDENTITY = {
  databaseName: "production-wallets", schemaName: "public",
  serverAddress: "10.0.0.1", serverPort: 5432, databaseUser: "operator",
};

// ── R18-1: dead deposit-credit handlers deleted, 410/503 stays ─────────────
test("R18-1 deposit credit handlers are deleted, not gated", () => {
  for (const gone of [
    'router.post("/deposit/bsv-verify"',
    'router.post("/deposit/solana-verify"',
    'router.post("/deposit/bsv-challenge"',
    'router.get("/deposit/bitcoin-address"',
    'router.get("/deposit/altchain-address"',
    'router.get("/deposit/solana-address"',
    "recordAndCreditDeposit", "isDepositAlreadyCredited",
    "creditAvailable", "getOrCreateWallet",
    "issueBsvDepositChallenge", "verifyBsvDepositSignature",
  ]) {
    assert.ok(!deposit.includes(gone), `deposit.ts must not contain ${gone}`);
  }
  // The 410 policy and legacy reads remain.
  assert.match(deposit, /EXCHANGE_DEPOSITS_DISABLED/);
  assert.match(deposit, /res\.status\(410\)/);
  assert.match(deposit, /router\.get\("\/deposit\/history"/);
  assert.match(deposit, /router\.get\("\/deposit\/bsv-pending"/);
});

// ── R18-2: funded refund-pending terminal rows block the wipe ──────────────
function fakePool(state) {
  let snapshot = null;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const client = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
      if (q.startsWith("begin")) { snapshot = clone(state); return { rows: [], rowCount: 0 }; }
      if (q === "commit") { snapshot = null; return { rows: [], rowCount: 0 }; }
      if (q === "rollback") {
        if (snapshot) Object.assign(state, snapshot);
        snapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (q.includes("set_config")) return { rows: [], rowCount: 0 };
      if (q.includes("current_database()")) {
        return { rows: [{
          database_name: IDENTITY.databaseName, schema_name: IDENTITY.schemaName,
          server_address: IDENTITY.serverAddress, server_port: IDENTITY.serverPort,
          database_user: IDENTITY.databaseUser, snapshot_at: "2026-12-24T00:00:00Z",
        }], rowCount: 1 };
      }
      if (q.includes("to_regclass")) return { rows: [{ reg: params[0] }], rowCount: 1 };
      if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
      const table = ["htlc_locks", "bsv_intent_sessions"]
        .find((t) => q.includes(`from ${t}`) || q.startsWith(`update ${t}`));
      const bears = (r) => r.secret.length > 0 || r.redeem_script.length > 0;
      if (table && q.startsWith("select")) {
        const [terminal, refundable] = params;
        const rows = state[table];
        return { rows: [{
          total_rows: rows.length,
          secret_rows: rows.filter((r) => r.secret.length > 0).length,
          redeem_rows: rows.filter((r) => r.redeem_script.length > 0).length,
          plaintext_rows: rows.filter(bears).length,
          terminal_plaintext: rows.filter((r) => bears(r) && terminal.includes(r.status)).length,
          active_plaintext: rows.filter((r) => bears(r) && !terminal.includes(r.status)).length,
          funded_plaintext: rows.filter((r) => bears(r) && r.funding_txid).length,
          funded_refundable_plaintext: rows.filter(
            (r) => bears(r) && r.funding_txid && refundable.includes(r.status)).length,
          funded_active_plaintext: rows.filter(
            (r) => bears(r) && r.funding_txid && !terminal.includes(r.status)).length,
        }], rowCount: 1 };
      }
      if (table && q.startsWith("update")) {
        const terminal = params[0];
        let rowCount = 0;
        for (const r of state[table]) {
          if (bears(r) && (!terminal || terminal.includes(r.status))) {
            r.secret = ""; r.redeem_script = ""; rowCount++;
          }
        }
        return { rows: [], rowCount };
      }
      throw new Error(`unexpected query: ${q}`);
    },
    release() {},
  };
  return { connect: async () => client };
}

const fundedExpiredState = () => ({
  htlc_locks: [
    // Funded + expired: redeem_script may be the only refund material.
    { id: "h1", secret: "aa".repeat(32), redeem_script: "76a914", status: "expired", funding_txid: "tx1" },
    // Funded + complete: settled, must not block.
    { id: "h2", secret: "bb".repeat(32), redeem_script: "76a914", status: "complete", funding_txid: "tx2" },
  ],
  bsv_intent_sessions: [
    { id: "i1", secret: "cc".repeat(32), redeem_script: "", status: "CLAIMED", funding_txid: "tx3" },
  ],
});

test("R18-2 funded expired plaintext blocks confirmed wipe", async () => {
  const state = fundedExpiredState();
  const dry = await wipeLegacyPlaintextSecrets({ pool: fakePool(state) });
  assert.equal(dry.total, 3);
  assert.equal(dry.fundedRefundablePlaintext, 1);
  assert.equal(dry.fundedBlocked, 1);

  const blocked = await wipeLegacyPlaintextSecrets({
    pool: fakePool(state), confirmed: true, expectedTotal: 3, expectedIdentity: IDENTITY,
  });
  assert.equal(blocked.committed, false);
  assert.equal(blocked.wiped, 0);
  assert.equal(blocked.fundedBlocked, 1);
  assert.ok(state.htlc_locks[0].secret.length > 0, "funded expired secret must survive");
});

test("R18-2 acknowledge with exact funded count allows wipe; wrong count refuses", async () => {
  const wrong = await wipeLegacyPlaintextSecrets({
    pool: fakePool(fundedExpiredState()), confirmed: true, expectedTotal: 3,
    expectedIdentity: IDENTITY,
    acknowledgeFundedTerminal: true, expectedFundedTerminal: 0,
  });
  assert.equal(wrong.committed, false);
  assert.equal(wrong.expectedFundedMismatch, 1);

  const state = fundedExpiredState();
  const ok = await wipeLegacyPlaintextSecrets({
    pool: fakePool(state), confirmed: true, expectedTotal: 3,
    expectedIdentity: IDENTITY,
    acknowledgeFundedTerminal: true, expectedFundedTerminal: 1,
  });
  assert.equal(ok.committed, true);
  assert.equal(ok.wiped, 3);

  await assert.rejects(
    wipeLegacyPlaintextSecrets({
      pool: fakePool(fundedExpiredState()),
      acknowledgeFundedTerminal: true,
    }),
    /--expected-funded-terminal/,
  );
});

// ── R18-3: operator scripts dry-run by default, confirm + identity ─────────
test("R18-3 recover-locked-funds: no mainnet default, confirm + expected-count", () => {
  const src = read("../../orahdex-contracts/scripts/recover-locked-funds.mjs");
  assert.match(src, /--confirm-cancel-all/);
  assert.match(src, /--expected-count/);
  assert.match(src, /no mainnet default/);
  assert.match(src, /DRY-RUN: listing only/);
  assert.doesNotMatch(src, /let chain = "ethereum"/);
});

test("R18-3 deploy scripts: no deploy on invocation, chain identity verified", () => {
  const hardhat = read("../../orahdex-contracts/scripts/deploy.ts");
  assert.match(hardhat, /ORAHDEX_CONFIRM_DEPLOY_CHAIN_ID/);
  assert.match(hardhat, /DRY-RUN: would deploy/);

  const standalone = read("../../orahdex-contracts/scripts/deploy-escrow-standalone.mjs");
  assert.match(standalone, /--confirm-deploy/);
  assert.match(standalone, /--expected-chain-id/);
  assert.match(standalone, /DRY-RUN: would deploy/);
  assert.doesNotMatch(standalone, /let chainKey = "sepolia"/);
  assert.doesNotMatch(standalone, /Trying RPC: \$\{rpcUrl\}/);

  const htlc = read("../../../contracts/deploy.ts");
  assert.match(htlc, /ORAHDEX_CONFIRM_DEPLOY_CHAIN_ID/);
  assert.match(htlc, /getChainId\(\)/);
  assert.match(htlc, /DRY-RUN: would deploy/);
  assert.doesNotMatch(htlc, /RPC:\s+\$\{RPC_URL\}/);
});

test("R18-3 seedDex: dry-run default, confirm + expected database", () => {
  const src = read("../../../scripts/src/seedDex.ts");
  assert.match(src, /--confirm-seed-dex/);
  assert.match(src, /--expected-database/);
  assert.match(src, /DRY-RUN: would DELETE all markets/);
  // The wipe must come after the dry-run/identity guards.
  assert.ok(src.indexOf("DRY-RUN") < src.indexOf("db.delete(marketsTable)"));
});
