import assert from "node:assert/strict";
import test from "node:test";
import {
  bsvAddressFromPrivateKey,
  decryptBsvWalletKey,
  encryptBsvWalletKey,
  privateKeyMatchesBsvAddress,
} from "../src/lib/bsvWalletCrypto.mjs";
import {
  classifyBsvWalletRows,
  quarantineExitCode,
  quarantineUndecryptableBsvWallets,
} from "../scripts/quarantine-undecryptable-bsv-wallets.mjs";

const IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "operator",
};
const CURRENT = "current-secret-for-tests-only";
const NEXT = "next-secret-for-tests-only";
const OLD = "older-secret-for-tests-only";

function walletRow(n, secret) {
  const privateKeyHex = String(n).padStart(64, "0");
  return {
    evm_address: `0x${String(n).padStart(40, "0")}`,
    bsv_address: bsvAddressFromPrivateKey(privateKeyHex),
    encrypted_key: encryptBsvWalletKey(privateKeyHex, secret),
  };
}

// Production shape 2026-12-20: 5 rows, current 0/5, next 3/5, 2 fail both.
function baseState() {
  return {
    wallets: [
      walletRow(1, NEXT), walletRow(2, NEXT), walletRow(3, NEXT),
      walletRow(4, OLD), walletRow(5, OLD),
    ],
    credited: [],
    pending: [],
    quarantined: [],
  };
}

function fakePool(state, { identity = {} } = {}) {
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
        return {
          rows: [{
            database_name: identity.databaseName ?? IDENTITY.databaseName,
            schema_name: IDENTITY.schemaName,
            server_address: IDENTITY.serverAddress,
            server_port: IDENTITY.serverPort,
            database_user: IDENTITY.databaseUser,
            snapshot_at: "2026-12-20T00:00:00Z",
          }],
          rowCount: 1,
        };
      }
      if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
      if (q.startsWith("select evm_address, bsv_address, encrypted_key from internal_bsv_wallets")) {
        return { rows: clone(state.wallets), rowCount: state.wallets.length };
      }
      if (q.includes("to_regclass")) {
        return { rows: [{ credited: "bsv_deposits_credited", pending: "bsv_pending_deposits" }], rowCount: 1 };
      }
      if (q.includes("from bsv_deposits_credited")) {
        const c = state.credited.filter(
          (r) => params[0].includes(r.bsv_address) || params[1].includes(r.user_wallet.toLowerCase()),
        ).length;
        return { rows: [{ c }], rowCount: 1 };
      }
      if (q.includes("from bsv_pending_deposits")) {
        const c = state.pending.filter(
          (r) => params[0].includes(r.bsv_address) || params[1].includes(r.user_wallet.toLowerCase()),
        ).length;
        return { rows: [{ c }], rowCount: 1 };
      }
      if (q.startsWith("create table")) return { rows: [], rowCount: 0 };
      if (q.startsWith("insert into operator_quarantined_rows")) {
        const row = state.wallets.find(
          (w) => w.evm_address === params[3] && w.bsv_address === params[4]
            && w.encrypted_key === params[5],
        );
        if (!row || state.quarantined.some((x) => x.source_key === params[1])) {
          return { rows: [], rowCount: 0 };
        }
        state.quarantined.push({
          source_table: params[0], source_key: params[1], reason: params[2],
          row_snapshot: clone(row),
        });
        return { rows: [{ id: state.quarantined.length }], rowCount: 1 };
      }
      if (q.startsWith("delete from internal_bsv_wallets")) {
        const before = state.wallets.length;
        state.wallets = state.wallets.filter(
          (w) => !(w.evm_address === params[0] && w.bsv_address === params[1]
            && w.encrypted_key === params[2]),
        );
        return { rows: [], rowCount: before - state.wallets.length };
      }
      if (q.startsWith("update internal_bsv_wallets")) {
        const row = state.wallets.find(
          (w) => w.evm_address === params[1] && w.bsv_address === params[2]
            && w.encrypted_key === params[3],
        );
        if (!row) return { rows: [], rowCount: 0 };
        row.encrypted_key = params[0];
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${q}`);
    },
    release() {},
  };
  return { connect: async () => client };
}

const run = (state, opts = {}) => quarantineUndecryptableBsvWallets({
  pool: fakePool(state, opts.poolOpts),
  expectedIdentity: IDENTITY,
  minimumWalletRows: 5,
  currentSecret: CURRENT,
  nextSecret: NEXT,
  ...opts.args,
});

test("classify matches production shape: current 0, next 3, fail both 2", () => {
  const state = baseState();
  const c = classifyBsvWalletRows(state.wallets, CURRENT, NEXT);
  assert.equal(c.verifiedCurrent.length, 0);
  assert.equal(c.verifiedNextOnly.length, 3);
  assert.equal(c.failBoth.length, 2);
  assert.equal(c.duplicateRows, 0);
});

test("dry-run reports counts only and writes nothing", async () => {
  const state = baseState();
  const report = await run(state);
  assert.equal(report.status, "fail_both_found");
  assert.equal(report.walletRows, 5);
  assert.equal(report.verifiedCurrent, 0);
  assert.equal(report.verifiedNextOnly, 3);
  assert.equal(report.failBoth, 2);
  assert.equal(report.quarantinedRows, 0);
  assert.equal(quarantineExitCode(report), 2);
  assert.equal(state.wallets.length, 5);
  assert.equal(state.quarantined.length, 0);
  const printed = JSON.stringify(report);
  for (const row of state.wallets) {
    assert.ok(!printed.includes(row.bsv_address));
    assert.ok(!printed.includes(row.evm_address));
    assert.ok(!printed.includes(row.encrypted_key));
  }
});

const COMPOSITION = {
  expectedFailBoth: 2,
  expectedTotal: 5,
  expectedVerifiedCurrent: 0,
  expectedVerifiedNextOnly: 3,
};

test("confirmed run quarantines exactly the 2 and skips already-current survivors", async () => {
  const state = baseState();
  const survivorCiphertext = state.wallets.slice(0, 3).map((r) => r.encrypted_key);
  const report = await run(state, { args: { confirmed: true, ...COMPOSITION } });
  assert.equal(report.status, "quarantined");
  assert.equal(report.quarantinedRows, 2);
  // R17-7: survivors are already bsv2 under NEXT, so they are detected
  // and skipped instead of being re-encrypted (ciphertext untouched).
  assert.equal(report.alreadyCurrentRows, 3);
  assert.equal(report.reencryptedRows, 0);
  assert.equal(report.remainingRows, 3);
  assert.equal(quarantineExitCode(report), 0);
  assert.equal(state.quarantined.length, 2);
  assert.ok(state.quarantined.every((x) => x.reason === "undecryptable-both-secrets"));
  assert.deepEqual(state.wallets.map((r) => r.encrypted_key), survivorCiphertext);
  for (const row of state.wallets) {
    const pk = decryptBsvWalletKey(row.encrypted_key, NEXT);
    assert.ok(privateKeyMatchesBsvAddress(pk, row.bsv_address));
    assert.ok(row.encrypted_key.startsWith("bsv2:"));
  }
  const again = await run(state, {
    args: {
      confirmed: true,
      expectedFailBoth: 0,
      expectedTotal: 3,
      expectedVerifiedCurrent: 0,
      expectedVerifiedNextOnly: 3,
      minimumWalletRows: 3,
    },
  });
  assert.equal(again.status, "clean");
  assert.equal(again.failBoth, 0);
  assert.equal(again.quarantinedRows, 0);
  assert.equal(again.reencryptedRows, 0);
  assert.deepEqual(state.wallets.map((r) => r.encrypted_key), survivorCiphertext);
  assert.equal(state.wallets.length, 3);
});

test("confirmed run refuses on expected-count mismatch", async () => {
  const state = baseState();
  const report = await run(state, {
    args: {
      confirmed: true,
      expectedFailBoth: 1,
      expectedTotal: 5,
      expectedVerifiedCurrent: 1,
      expectedVerifiedNextOnly: 3,
    },
  });
  assert.equal(report.status, "expected_count_mismatch");
  assert.equal(state.wallets.length, 5);
  assert.equal(state.quarantined.length, 0);
});

test("credited/pending references to fail-both rows block confirmed run", async () => {
  const state = baseState();
  state.pending.push({ bsv_address: state.wallets[3].bsv_address, user_wallet: state.wallets[3].evm_address });
  const dry = await run(state);
  assert.equal(dry.status, "blocked");
  assert.equal(dry.blocked.pendingReferences, 1);
  const report = await run(state, { args: { confirmed: true, ...COMPOSITION } });
  assert.equal(report.status, "blocked");
  assert.equal(state.wallets.length, 5);
  assert.equal(state.quarantined.length, 0);
});

test("identity mismatch and wallet floor fail closed with exit 3", async () => {
  const state = baseState();
  const mismatch = await run(state, { poolOpts: { identity: { databaseName: "dev" } } });
  assert.equal(mismatch.status, "database_identity_mismatch");
  assert.equal(quarantineExitCode(mismatch), 3);
  const floor = await run(state, { args: { minimumWalletRows: 6 } });
  assert.equal(floor.status, "wallet_row_sanity_floor_failed");
  assert.equal(quarantineExitCode(floor), 3);
});

test("missing/equal secrets and missing expected count throw", async () => {
  await assert.rejects(run(baseState(), { args: { nextSecret: "" } }), /both required/);
  await assert.rejects(run(baseState(), { args: { nextSecret: CURRENT } }), /must differ/);
  await assert.rejects(run(baseState(), { args: { confirmed: true } }), /expected-fail-both/);
});
