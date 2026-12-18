import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { requeueBsvPendingDeposit } from "../scripts/requeue-bsv-pending-deposit.mjs";
import {
  bsvAddressFromPrivateKey,
  encryptBsvWalletKey,
} from "../src/lib/bsvWalletCrypto.mjs";
import { fileURLToPath } from "node:url";

const SECRET = "requeue-test-secret-with-enough-entropy";
const PRIVATE_KEY = "01".padStart(64, "0");
const OTHER_PRIVATE_KEY = "02".padStart(64, "0");
const USER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BSV_ADDRESS = bsvAddressFromPrivateKey(PRIVATE_KEY);
const TXID = "a".repeat(64);
const REQUEUED_AT = "2026-12-18T09:10:00.000Z";
const EXPECTED_IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "readonly-check",
};

function makePool({
  encryptedKey = encryptBsvWalletKey(PRIVATE_KEY, SECRET),
  proofTries = 8,
  status = "stale",
  databaseIdentity = {
    database_name: EXPECTED_IDENTITY.databaseName,
    schema_name: EXPECTED_IDENTITY.schemaName,
    server_address: EXPECTED_IDENTITY.serverAddress,
    server_port: EXPECTED_IDENTITY.serverPort,
    database_user: EXPECTED_IDENTITY.databaseUser,
    snapshot_at: "2026-12-18T09:00:00Z",
  },
} = {}) {
  const state = {
    wallet: {
      evm_address: USER.toUpperCase().replace("0X", "0x"),
      bsv_address: BSV_ADDRESS,
      encrypted_key: encryptedKey,
    },
    pending: {
      txid: TXID,
      bsv_address: BSV_ADDRESS,
      user_wallet: USER,
      status,
      proof_tries: proofTries,
      detected_at: "2026-01-01T00:00:00Z",
      confirmed_at: "2026-01-02T00:00:00Z",
      block_height: 123,
    },
    updates: 0,
    rollbacks: 0,
    walletReads: 0,
  };

  const client = {
    async query(sql, params = []) {
      const query = sql.replace(/\s+/g, " ").trim();
      if (query === "BEGIN" || query === "COMMIT") return { rows: [], rowCount: 0 };
      if (/SELECT set_config/i.test(query)) return { rows: [] };
      if (/SELECT current_database\(\)/i.test(query)) return { rows: [{ ...databaseIdentity }] };
      if (query === "ROLLBACK") {
        state.rollbacks++;
        return { rows: [], rowCount: 0 };
      }
      if (/FROM internal_bsv_wallets/i.test(query)) {
        state.walletReads++;
        return { rows: state.wallet.bsv_address === params[0] ? [{ ...state.wallet }] : [] };
      }
      if (/FROM bsv_pending_deposits/i.test(query)) {
        return {
          rows: state.pending.txid === params[0] && state.pending.bsv_address === params[1]
            ? [{ ...state.pending }]
            : [],
        };
      }
      if (/^UPDATE bsv_pending_deposits/i.test(query)) {
        state.updates++;
        if (
          state.pending.txid === params[0] &&
          state.pending.bsv_address === params[1] &&
          ["stale", "mempool"].includes(state.pending.status) &&
          state.pending.proof_tries >= 8
        ) {
          state.pending.status = "mempool";
          state.pending.proof_tries = 0;
          state.pending.detected_at = REQUEUED_AT;
          state.pending.confirmed_at = null;
          state.pending.block_height = null;
          return { rows: [{ txid: TXID, requeued_at: REQUEUED_AT }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`Unexpected query: ${query}`);
    },
    release() {},
  };

  return { state, pool: { async connect() { return client; } } };
}

test("requeue resets only an exact proof-exhausted row with a verified matching wallet", async () => {
  const { pool, state } = makePool();

  const result = await requeueBsvPendingDeposit({
    pool,
    txid: TXID,
    bsvAddress: BSV_ADDRESS,
    currentSecret: SECRET,
    confirmed: true,
    expectedIdentity: EXPECTED_IDENTITY,
  });

  assert.deepEqual(result, {
    action: "requeued_pending_deposit",
    txid: TXID,
    bsvAddress: BSV_ADDRESS,
    previousStatus: "stale",
    previousProofTries: 8,
    proofTriesReset: true,
    requeuedAt: REQUEUED_AT,
  });
  assert.equal(state.pending.status, "mempool");
  assert.equal(state.pending.proof_tries, 0);
  assert.equal(state.pending.confirmed_at, null);
  assert.equal(state.pending.block_height, null);
  assert.equal(state.updates, 1);
});

test("requeue refuses overwritten wallet keys without changing the pending row", async () => {
  const { pool, state } = makePool({
    encryptedKey: encryptBsvWalletKey(OTHER_PRIVATE_KEY, SECRET),
  });
  const before = { ...state.pending };

  await assert.rejects(
    requeueBsvPendingDeposit({
      pool,
      txid: TXID,
      bsvAddress: BSV_ADDRESS,
      currentSecret: SECRET,
      confirmed: true,
      expectedIdentity: EXPECTED_IDENTITY,
    }),
    /one verified wallet row/,
  );

  assert.deepEqual(state.pending, before);
  assert.equal(state.updates, 0);
  assert.equal(state.rollbacks, 1);
});

test("requeue refuses rows that have not exhausted the proof budget", async () => {
  const { pool, state } = makePool({ proofTries: 7, status: "mempool" });

  await assert.rejects(
    requeueBsvPendingDeposit({
      pool,
      txid: TXID,
      bsvAddress: BSV_ADDRESS,
      currentSecret: SECRET,
      confirmed: true,
      expectedIdentity: EXPECTED_IDENTITY,
    }),
    /only proof-exhausted/,
  );

  assert.equal(state.pending.proof_tries, 7);
  assert.equal(state.pending.status, "mempool");
  assert.equal(state.updates, 0);
});

test("requeue requires explicit confirmation before connecting to the database", async () => {
  let connected = false;

  await assert.rejects(
    requeueBsvPendingDeposit({
      pool: { async connect() { connected = true; } },
      txid: TXID,
      bsvAddress: BSV_ADDRESS,
      currentSecret: SECRET,
      confirmed: false,
      expectedIdentity: EXPECTED_IDENTITY,
    }),
    /--confirm-bsv-pending-requeue/,
  );

  assert.equal(connected, false);
});

test("requeue refuses a mismatched database identity before looking up or changing rows", async () => {
  const { pool, state } = makePool({
    databaseIdentity: {
      database_name: EXPECTED_IDENTITY.databaseName,
      schema_name: EXPECTED_IDENTITY.schemaName,
      server_address: "10.0.0.2",
      server_port: EXPECTED_IDENTITY.serverPort,
      database_user: EXPECTED_IDENTITY.databaseUser,
      snapshot_at: "2026-12-18T09:00:00Z",
    },
  });
  const before = { ...state.pending };

  await assert.rejects(
    requeueBsvPendingDeposit({
      pool,
      txid: TXID,
      bsvAddress: BSV_ADDRESS,
      currentSecret: SECRET,
      confirmed: true,
      expectedIdentity: EXPECTED_IDENTITY,
    }),
    /database identity does not match/,
  );

  assert.deepEqual(state.pending, before);
  assert.equal(state.walletReads, 0);
  assert.equal(state.updates, 0);
  assert.equal(state.rollbacks, 1);
});

test("requeue requires expected database identity before connecting", async () => {
  let connected = false;

  await assert.rejects(
    requeueBsvPendingDeposit({
      pool: { async connect() { connected = true; } },
      txid: TXID,
      bsvAddress: BSV_ADDRESS,
      currentSecret: SECRET,
      confirmed: true,
    }),
    /Expected BSV database identity is required/,
  );

  assert.equal(connected, false);
});

test("requeue CLI refuses to run without the explicit mutation flag", () => {
  const run = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/requeue-bsv-pending-deposit.mjs", import.meta.url))],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--confirm-bsv-pending-requeue/);
  assert.doesNotMatch(run.stderr, /DATABASE_URL is required/);
  assert.doesNotMatch(run.stderr, /expected BSV database/);
});
