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

function makePool({ encryptedKey = encryptBsvWalletKey(PRIVATE_KEY, SECRET), proofTries = 8, status = "stale" } = {}) {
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
  };

  const client = {
    async query(sql, params = []) {
      const query = sql.replace(/\s+/g, " ").trim();
      if (query === "BEGIN" || query === "COMMIT") return { rows: [], rowCount: 0 };
      if (query === "ROLLBACK") {
        state.rollbacks++;
        return { rows: [], rowCount: 0 };
      }
      if (/FROM internal_bsv_wallets/i.test(query)) {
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
          state.pending.detected_at = "requeued";
          state.pending.confirmed_at = null;
          state.pending.block_height = null;
          return { rows: [{ txid: TXID }], rowCount: 1 };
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
  });

  assert.deepEqual(result, {
    txid: TXID,
    bsvAddress: BSV_ADDRESS,
    previousStatus: "stale",
    proofTriesReset: true,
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
    }),
    /--confirm-bsv-pending-requeue/,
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
});
