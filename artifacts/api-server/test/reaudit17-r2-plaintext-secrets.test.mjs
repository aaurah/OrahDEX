import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  formatWipeReport,
  wipeLegacyPlaintextSecrets,
} from "../scripts/wipe-legacy-plaintext-secrets.mjs";

const IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "operator",
};

const SECRET_A = "aa".repeat(32);
const SECRET_B = "bb".repeat(32);
const REDEEM = "76a914" + "cd".repeat(20) + "88ac";

function baseState() {
  return {
    htlc_locks: [
      { id: "h1", secret: SECRET_A, redeem_script: REDEEM, status: "complete", funding_txid: "tx1" },
      { id: "h2", secret: SECRET_B, redeem_script: REDEEM, status: "expired", funding_txid: null },
      { id: "h3", secret: "", redeem_script: "", status: "refunded", funding_txid: "tx3" },
    ],
    bsv_intent_sessions: [
      { id: "i1", secret: SECRET_A, redeem_script: REDEEM, status: "CLAIMED", funding_txid: "tx4" },
      { id: "i2", secret: SECRET_B, redeem_script: "", status: "CANCELLED", funding_txid: null },
    ],
  };
}

function fakePool(state, { identity = {}, absent = [] } = {}) {
  let snapshot = null;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const queries = [];
  const client = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
      queries.push(q);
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
            snapshot_at: "2026-12-24T00:00:00Z",
          }],
          rowCount: 1,
        };
      }
      if (q.includes("to_regclass")) {
        return { rows: [{ reg: absent.includes(params[0]) ? null : params[0] }], rowCount: 1 };
      }
      if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
      const table = ["htlc_locks", "bsv_intent_sessions"].find((t) => q.includes(`from ${t}`) || q.startsWith(`update ${t}`));
      if (table && q.startsWith("select")) {
        const terminal = params[0];
        const rows = state[table];
        const bears = (r) => r.secret.length > 0 || r.redeem_script.length > 0;
        return {
          rows: [{
            total_rows: rows.length,
            secret_rows: rows.filter((r) => r.secret.length > 0).length,
            redeem_rows: rows.filter((r) => r.redeem_script.length > 0).length,
            plaintext_rows: rows.filter(bears).length,
            terminal_plaintext: rows.filter((r) => bears(r) && terminal.includes(r.status)).length,
            active_plaintext: rows.filter((r) => bears(r) && !terminal.includes(r.status)).length,
            funded_plaintext: rows.filter((r) => bears(r) && r.funding_txid !== null).length,
          }],
          rowCount: 1,
        };
      }
      if (table && q.startsWith("update")) {
        const terminal = params[0];
        let rowCount = 0;
        for (const row of state[table]) {
          const bears = row.secret.length > 0 || row.redeem_script.length > 0;
          if (!bears) continue;
          if (terminal && !terminal.includes(row.status)) continue;
          row.secret = "";
          row.redeem_script = "";
          rowCount++;
        }
        return { rows: [], rowCount };
      }
      throw new Error(`unexpected query: ${q}`);
    },
    release() {},
  };
  return { pool: { connect: async () => client }, queries };
}

test("dry-run reports counts only and writes nothing", async () => {
  const state = baseState();
  const { pool, queries } = fakePool(state);
  const report = await wipeLegacyPlaintextSecrets({ pool });
  assert.equal(report.dryRun, true);
  assert.equal(report.committed, false);
  assert.equal(report.total, 4);
  assert.equal(report.terminalPlaintext, 4);
  assert.equal(report.activePlaintext, 0);
  assert.equal(report.fundedPlaintext, 2);
  assert.equal(report.wouldWipe, 4);
  assert.equal(report.wiped, 0);
  assert.ok(queries[0].startsWith("begin read only"));
  assert.ok(!queries.some((q) => q.startsWith("update")));
  assert.deepEqual(state, baseState());
  const out = formatWipeReport(report);
  assert.ok(!out.includes(SECRET_A) && !out.includes(SECRET_B) && !out.includes(REDEEM));
});

test("confirmed wipe clears terminal rows and is idempotent", async () => {
  const state = baseState();
  const { pool } = fakePool(state);
  const report = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 4, expectedIdentity: IDENTITY,
  });
  assert.equal(report.committed, true);
  assert.equal(report.wiped, 4);
  for (const rows of Object.values(state)) {
    for (const row of rows) {
      assert.equal(row.secret, "");
      assert.equal(row.redeem_script, "");
    }
  }
  const rerun = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 0, expectedIdentity: IDENTITY,
  });
  assert.equal(rerun.committed, true);
  assert.equal(rerun.total, 0);
  assert.equal(rerun.wiped, 0);
});

test("identity mismatch refuses and leaves rows untouched", async () => {
  const state = baseState();
  const { pool } = fakePool(state, { identity: { databaseName: "someone-elses-db" } });
  await assert.rejects(
    wipeLegacyPlaintextSecrets({
      pool, confirmed: true, expectedTotal: 4, expectedIdentity: IDENTITY,
    }),
    /identity does not match/,
  );
  assert.deepEqual(state, baseState());
});

test("expected-total mismatch rolls back with no writes", async () => {
  const state = baseState();
  const { pool, queries } = fakePool(state);
  const report = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 3, expectedIdentity: IDENTITY,
  });
  assert.equal(report.committed, false);
  assert.equal(report.expectedTotalMismatch, 1);
  assert.equal(report.wiped, 0);
  assert.ok(!queries.some((q) => q.startsWith("update")));
  assert.deepEqual(state, baseState());
});

test("active plaintext rows block confirmed wipe unless explicitly included", async () => {
  const state = baseState();
  state.htlc_locks.push({
    id: "h4", secret: SECRET_A, redeem_script: REDEEM, status: "funded", funding_txid: "tx5",
  });
  state.bsv_intent_sessions.push({
    id: "i3", secret: SECRET_B, redeem_script: REDEEM, status: "PENDING_FUNDING", funding_txid: null,
  });
  const { pool } = fakePool(state);

  const dry = await wipeLegacyPlaintextSecrets({ pool });
  assert.equal(dry.total, 6);
  assert.equal(dry.activePlaintext, 2);
  assert.equal(dry.wouldWipe, 4);

  const blocked = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 6, expectedIdentity: IDENTITY,
  });
  assert.equal(blocked.committed, false);
  assert.equal(blocked.activeBlocked, 1);
  assert.equal(blocked.wiped, 0);
  assert.equal(state.htlc_locks[0].secret, SECRET_A);

  const wrongActive = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 6,
    includeActive: true, expectedActive: 1, expectedIdentity: IDENTITY,
  });
  assert.equal(wrongActive.committed, false);
  assert.equal(wrongActive.expectedActiveMismatch, 1);
  assert.equal(state.htlc_locks[0].secret, SECRET_A);

  const wiped = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 6,
    includeActive: true, expectedActive: 2, expectedIdentity: IDENTITY,
  });
  assert.equal(wiped.committed, true);
  assert.equal(wiped.wiped, 6);
  for (const rows of Object.values(state)) {
    for (const row of rows) assert.equal(row.secret, "");
  }
});

test("absent table is reported and blocks confirmed wipe until acknowledged", async () => {
  const state = baseState();
  const { pool } = fakePool(state, { absent: ["bsv_intent_sessions"] });
  const dry = await wipeLegacyPlaintextSecrets({ pool });
  assert.equal(dry.tables.find((t) => t.table === "bsv_intent_sessions").tableAbsent, true);
  assert.equal(dry.total, 2);

  const blocked = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 2, expectedIdentity: IDENTITY,
  });
  assert.equal(blocked.committed, false);
  assert.equal(blocked.absentBlocked, 1);
  assert.equal(state.htlc_locks[0].secret, SECRET_A);

  const wiped = await wipeLegacyPlaintextSecrets({
    pool, confirmed: true, expectedTotal: 2,
    acknowledgeAbsentTables: true, expectedIdentity: IDENTITY,
  });
  assert.equal(wiped.committed, true);
  assert.equal(wiped.wiped, 2);
});

test("confirmed wipe requires expected-total and include-active requires expected-active", async () => {
  const { pool } = fakePool(baseState());
  await assert.rejects(
    wipeLegacyPlaintextSecrets({ pool, confirmed: true, expectedIdentity: IDENTITY }),
    /expected-total/,
  );
  await assert.rejects(
    wipeLegacyPlaintextSecrets({
      pool, confirmed: true, expectedTotal: 4, includeActive: true, expectedIdentity: IDENTITY,
    }),
    /expected-active/,
  );
});

test("plaintext writers stay hard-disabled ahead of any insert", () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const bridge = read("../src/routes/bridge.ts");
  assert.match(bridge, /router\.post\("\/htlc\/create", \(_req, res\) => \{\s*res\.status\(503\)/);
  assert.ok(!bridge.includes(".insert("), "bridge route must not insert htlc_locks rows");
  for (const rel of ["../src/routes/bsvIntent.ts", "../src/routes/swaps.ts"]) {
    const src = read(rel);
    assert.match(src, /const BSV_HTLC_INTENTS_ENABLED = false;/);
    const guard = src.indexOf("if (!BSV_HTLC_INTENTS_ENABLED)");
    const insert = src.indexOf(".insert(bsvIntentSessionsTable)");
    assert.ok(guard >= 0 && insert > guard, `${rel}: disable guard must precede insert`);
  }
});
