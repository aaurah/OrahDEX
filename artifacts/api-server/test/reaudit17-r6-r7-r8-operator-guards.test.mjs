import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  bsvAddressFromPrivateKey,
  decryptBsvWalletKey,
  encryptBsvWalletKey,
  privateKeyMatchesBsvAddress,
} from "../src/lib/bsvWalletCrypto.mjs";
import { quarantineDuplicateRows } from "../scripts/quarantine-duplicate-rows.mjs";
import {
  quarantineUndecryptableBsvWallets,
} from "../scripts/quarantine-undecryptable-bsv-wallets.mjs";
import { sweepServerSecretRole } from "../src/lib/serverSecretRotation.mjs";
import {
  runServerSecretRotationCli,
  sanitiseRotationCliError as sanitiseRoleError,
} from "../scripts/reencrypt-server-secret-role.mjs";
import {
  sanitiseRotationCliError as sanitisePlatformError,
  sweepPlatformSecrets,
} from "../scripts/reencrypt-platform-secrets.mjs";
import {
  hotWalletSyncExitCode,
  syncHotWalletCache,
} from "../scripts/hotwallet-cache-sync.mjs";
import { deployVaultGuard } from "../scripts/deployVault.mjs";

const IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "operator",
};

function identityRow(overrides = {}) {
  return {
    database_name: IDENTITY.databaseName,
    schema_name: IDENTITY.schemaName,
    server_address: IDENTITY.serverAddress,
    server_port: IDENTITY.serverPort,
    database_user: IDENTITY.databaseUser,
    snapshot_at: "2026-12-24T00:00:00Z",
    ...overrides,
  };
}

// ── R17-6/R17-7: quarantine-duplicate-rows ──────────────────────────────────

const DUP_BSV_SECRET = "dup-test-bsv-secret-material";
const KEY_ONE = "01".padStart(64, "0");
const KEY_TWO = "02".padStart(64, "0");
const BSV_ONE = bsvAddressFromPrivateKey(KEY_ONE);
const BSV_TWO = bsvAddressFromPrivateKey(KEY_TWO);

function dupState() {
  return {
    bsvWallets: [
      { evm_address: "0xaa00000000000000000000000000000000000001", bsv_address: BSV_ONE, encrypted_key: encryptBsvWalletKey(KEY_ONE, DUP_BSV_SECRET) },
      { evm_address: "0xbb00000000000000000000000000000000000002", bsv_address: BSV_ONE, encrypted_key: "phantom-native" },
      { evm_address: "0xcc00000000000000000000000000000000000003", bsv_address: BSV_TWO, encrypted_key: encryptBsvWalletKey(KEY_TWO, DUP_BSV_SECRET) },
    ],
    balances: [
      { id: "1", wallet_address: "0xaa00000000000000000000000000000000000001", asset_symbol: "USDT", available: "1", locked: "0", seeded: "0" },
    ],
    quarantine: [],
  };
}

function dupPool(state, { optionalPresent = false } = {}) {
  const queries = [];
  const writes = [];
  let snapshot = null;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const rows = (list) => ({ rows: clone(list), rowCount: list.length });
  return {
    queries,
    writes,
    async connect() {
      return {
        async query(sql, params = []) {
          const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
          queries.push(q);
          if (q.startsWith("begin")) { snapshot = clone(state); return rows([]); }
          if (q === "commit") { snapshot = null; return rows([]); }
          if (q === "rollback") {
            if (snapshot) Object.assign(state, snapshot);
            snapshot = null;
            return rows([]);
          }
          if (q.startsWith("lock table") || q.includes("set_config")) return rows([]);
          if (q.includes("current_database()")) return rows([identityRow()]);
          if (q.includes("information_schema.columns")) return rows([{ column_name: "seeded" }]);
          if (q.includes("to_regclass")) {
            const present = optionalPresent ? "present" : null;
            return rows([{
              evm_deposit_addresses: present,
              credited: present,
              pending: present,
              evm_verified: present,
            }]);
          }
          if (q.startsWith("create table")) { writes.push(q); return rows([]); }
          if (q.startsWith("insert into operator_quarantined_rows")) {
            writes.push(q);
            const row = state.bsvWallets.find(
              (r) => r.evm_address === params[3] && r.bsv_address === params[4],
            );
            if (!row) return rows([]);
            state.quarantine.push({ source_key: params[1], row_snapshot: clone(row) });
            return rows([{ id: state.quarantine.length }]);
          }
          if (q.startsWith("delete from internal_bsv_wallets")) {
            writes.push(q);
            const before = state.bsvWallets.length;
            state.bsvWallets = state.bsvWallets.filter(
              (r) => !(r.evm_address === params[0] && r.bsv_address === params[1]),
            );
            return { rows: [], rowCount: before - state.bsvWallets.length };
          }
          if (q.includes("as bsv_groups")) {
            const seen = new Map();
            for (const r of state.bsvWallets) seen.set(r.bsv_address, (seen.get(r.bsv_address) ?? 0) + 1);
            return rows([{
              bsv_groups: [...seen.values()].filter((n) => n > 1).length,
              evm_groups: 0,
              balance_groups: 0,
            }]);
          }
          if (q.includes("from internal_bsv_wallets")) return rows(state.bsvWallets);
          if (q.includes("from user_balances")) return rows(state.balances);
          if (q.includes("from evm_deposit_addresses")) return rows([]);
          if (q.includes("from bsv_deposits_credited")) return rows([]);
          if (q.includes("from bsv_pending_deposits")) return rows([]);
          if (q.includes("from evm_deposits_verified")) return rows([]);
          throw new Error(`unexpected query: ${q}`);
        },
        release() {},
      };
    },
  };
}

const dupArgs = (pool, overrides = {}) => ({
  pool,
  expectedIdentity: IDENTITY,
  minimumWalletRows: 2,
  bsvSecret: DUP_BSV_SECRET,
  evmSecret: "dup-test-evm-secret-material",
  ...overrides,
});

test("R17-6 duplicates: absent tables reported per table; confirmed refuses without ack", async () => {
  const state = dupState();
  const pool = dupPool(state);
  const dry = await quarantineDuplicateRows(dupArgs(pool));
  assert.equal(dry.status, "duplicates_found");
  assert.deepEqual(dry.tableAbsent, {
    evm_deposit_addresses: true,
    bsv_deposits_credited: true,
    bsv_pending_deposits: true,
    evm_deposits_verified: true,
  });
  assert.equal(dry.absentTables.length, 4);

  const refused = await quarantineDuplicateRows(
    dupArgs(pool, { confirmed: true, expectedGroups: 1 }),
  );
  assert.equal(refused.status, "absent_tables_not_acknowledged");
  assert.equal(pool.writes.length, 0);
  assert.equal(state.bsvWallets.length, 3);
  assert.equal(state.quarantine.length, 0);
});

test("R17-7 duplicates: expected-groups mismatch rolls back; ack + exact count quarantines", async () => {
  const state = dupState();
  const pool = dupPool(state);
  await assert.rejects(
    quarantineDuplicateRows(dupArgs(pool, { confirmed: true, acknowledgeAbsentTables: true })),
    /--expected-groups must be/,
  );
  const mismatch = await quarantineDuplicateRows(dupArgs(pool, {
    confirmed: true,
    expectedGroups: 2,
    acknowledgeAbsentTables: true,
  }));
  assert.equal(mismatch.status, "expected_groups_mismatch");
  assert.equal(pool.writes.length, 0);
  assert.equal(state.bsvWallets.length, 3);

  const report = await quarantineDuplicateRows(dupArgs(pool, {
    confirmed: true,
    expectedGroups: 1,
    acknowledgeAbsentTables: true,
  }));
  assert.equal(report.status, "quarantined");
  assert.equal(report.quarantinedRows, 1);
  assert.equal(state.bsvWallets.length, 2);
  assert.equal(state.quarantine.length, 1);
});

// ── R17-6/R17-7: quarantine-undecryptable-bsv-wallets (#118) ────────────────

const CURRENT = "current-secret-for-tests-only";
const NEXT = "next-secret-for-tests-only";
const OLD = "older-secret-for-tests-only";

function legacyBsvCiphertext(privateKeyHex, secret) {
  const iv = randomBytes(16);
  const key = scryptSync(secret, "orahdex-bsv-salt-v1", 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(privateKeyHex, "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), enc.toString("hex")].join(":");
}

function bsvWalletRow(n, encryptedKey) {
  const privateKeyHex = String(n).padStart(64, "0");
  return {
    evm_address: `0x${String(n).padStart(40, "0")}`,
    bsv_address: bsvAddressFromPrivateKey(privateKeyHex),
    encrypted_key: encryptedKey,
  };
}

function bsvState() {
  return {
    wallets: [
      // Legacy-format survivor under NEXT: must be re-encrypted to bsv2.
      bsvWalletRow(1, legacyBsvCiphertext(String(1).padStart(64, "0"), NEXT)),
      bsvWalletRow(2, encryptBsvWalletKey(String(2).padStart(64, "0"), NEXT)),
      bsvWalletRow(3, encryptBsvWalletKey(String(3).padStart(64, "0"), NEXT)),
      bsvWalletRow(4, encryptBsvWalletKey(String(4).padStart(64, "0"), OLD)),
      bsvWalletRow(5, encryptBsvWalletKey(String(5).padStart(64, "0"), OLD)),
    ],
    credited: [],
    pending: [],
    quarantined: [],
  };
}

function bsvPool(state, { referencePresent = true } = {}) {
  const queries = [];
  let snapshot = null;
  const clone = (v) => JSON.parse(JSON.stringify(v));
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
      if (q.includes("current_database()")) return { rows: [identityRow()], rowCount: 1 };
      if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
      if (q.includes("to_regclass")) {
        const present = referencePresent ? "present" : null;
        return { rows: [{ credited: present, pending: present }], rowCount: 1 };
      }
      if (q.startsWith("select evm_address, bsv_address, encrypted_key from internal_bsv_wallets")) {
        return { rows: clone(state.wallets), rowCount: state.wallets.length };
      }
      if (q.includes("from bsv_deposits_credited")) return { rows: [{ c: 0 }], rowCount: 1 };
      if (q.includes("from bsv_pending_deposits")) return { rows: [{ c: 0 }], rowCount: 1 };
      if (q.startsWith("create table")) return { rows: [], rowCount: 0 };
      if (q.startsWith("insert into operator_quarantined_rows")) {
        const row = state.wallets.find(
          (w) => w.evm_address === params[3] && w.bsv_address === params[4]
            && w.encrypted_key === params[5],
        );
        if (!row) return { rows: [], rowCount: 0 };
        state.quarantined.push({ source_key: params[1], row_snapshot: clone(row) });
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
  return { queries, connect: async () => client };
}

const BSV_COMPOSITION = {
  expectedFailBoth: 2,
  expectedTotal: 5,
  expectedVerifiedCurrent: 0,
  expectedVerifiedNextOnly: 3,
};
const bsvRun = (state, opts = {}) => quarantineUndecryptableBsvWallets({
  pool: bsvPool(state, opts.poolOpts),
  expectedIdentity: IDENTITY,
  minimumWalletRows: 5,
  currentSecret: CURRENT,
  nextSecret: NEXT,
  ...opts.args,
});

test("R17-6 #118: absent reference tables reported; confirmed refuses without ack", async () => {
  const state = bsvState();
  const dry = await bsvRun(state, { poolOpts: { referencePresent: false } });
  assert.equal(dry.status, "fail_both_found");
  assert.deepEqual(dry.tableAbsent, {
    bsv_deposits_credited: true,
    bsv_pending_deposits: true,
  });

  const refused = await bsvRun(state, {
    poolOpts: { referencePresent: false },
    args: { confirmed: true, ...BSV_COMPOSITION },
  });
  assert.equal(refused.status, "absent_tables_not_acknowledged");
  assert.equal(state.wallets.length, 5);
  assert.equal(state.quarantined.length, 0);
});

test("R17-6/R17-7 #118: ack + composition quarantines, upgrades legacy, skips current, locks refs", async () => {
  const state = bsvState();
  const alreadyCurrentCiphertext = state.wallets.slice(1, 3).map((r) => r.encrypted_key);
  const pool = bsvPool(state);
  const report = await quarantineUndecryptableBsvWallets({
    pool,
    expectedIdentity: IDENTITY,
    minimumWalletRows: 5,
    currentSecret: CURRENT,
    nextSecret: NEXT,
    confirmed: true,
    ...BSV_COMPOSITION,
  });
  assert.equal(report.status, "quarantined");
  assert.equal(report.quarantinedRows, 2);
  assert.equal(report.reencryptedRows, 1); // only the legacy-format survivor
  assert.equal(report.alreadyCurrentRows, 2);
  assert.ok(state.wallets[0].encrypted_key.startsWith("bsv2:"));
  assert.ok(privateKeyMatchesBsvAddress(
    decryptBsvWalletKey(state.wallets[0].encrypted_key, NEXT),
    state.wallets[0].bsv_address,
  ));
  assert.deepEqual(
    state.wallets.slice(1).map((r) => r.encrypted_key),
    alreadyCurrentCiphertext,
  );
  const lock = pool.queries.find((q) => q.startsWith("lock table"));
  assert.ok(lock.includes("internal_bsv_wallets"));
  assert.ok(lock.includes("bsv_deposits_credited"));
  assert.ok(lock.includes("bsv_pending_deposits"));

  // Idempotent confirmed re-run: clean, ciphertext untouched.
  const ciphertext = state.wallets.map((r) => r.encrypted_key);
  const again = await bsvRun(state, {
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
  assert.equal(again.reencryptedRows, 0);
  assert.deepEqual(state.wallets.map((r) => r.encrypted_key), ciphertext);
});

test("R17-7 #118: changed NEXT changes composition and is refused; missing guards throw", async () => {
  const state = bsvState();
  const before = JSON.parse(JSON.stringify(state));
  const report = await bsvRun(state, {
    args: {
      confirmed: true,
      ...BSV_COMPOSITION,
      nextSecret: "a-different-next-secret-entirely",
    },
  });
  assert.equal(report.status, "expected_count_mismatch");
  assert.deepEqual(state, before);

  await assert.rejects(
    bsvRun(bsvState(), { args: { confirmed: true, expectedFailBoth: 2 } }),
    /--expected-total must be/,
  );
  await assert.rejects(
    bsvRun(bsvState(), {
      args: { confirmed: true, ...BSV_COMPOSITION, expectedTotal: 6 },
    }),
    /--expected-total must equal/,
  );
});

// ── R17-7: rotation sweeps ──────────────────────────────────────────────────

const ROLE_ENV = {
  EVM_WALLET_ENCRYPTION_KEY: "new-secret-value-for-rotation-tests-987654",
  EVM_WALLET_ENCRYPTION_KEY_NEXT: "old-secret-value-for-rotation-tests-012345",
};

function rotationPool({ absent = true } = {}) {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
      queries.push(q);
      if (q.startsWith("begin") || q === "commit" || q === "rollback") {
        return { rows: [], rowCount: 0 };
      }
      if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
      if (q.includes("set_config")) return { rows: [], rowCount: 0 };
      if (q.includes("current_database()")) return { rows: [identityRow()], rowCount: 1 };
      if (q.startsWith("select to_regclass")) {
        return { rows: [{ reg: absent ? null : params[0] }], rowCount: 1 };
      }
      if (q.startsWith("select evm_address, encrypted_key from internal_evm_wallets")) {
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`unexpected query: ${q}`);
    },
    release() {},
  };
  return { queries, connect: async () => client, end: async () => {} };
}

const identityStubs = (matches = true) => ({
  expectedIdentity: { test: true },
  requireExpectedIdentity: (identity) => identity,
  readDatabaseIdentity: async () => ({ matches }),
});

test("R17-7 role sweep dry-run: read-only txn + identity verification reported", async () => {
  const pool = rotationPool();
  const report = await sweepServerSecretRole({
    pool,
    role: "internal-evm-wallets",
    env: ROLE_ENV,
    ...identityStubs(),
  });
  assert.equal(report.dryRun, true);
  assert.equal(report.identityChecked, true);
  assert.equal(report.tableAbsent, true);
  assert.ok(pool.queries.some((q) => q.includes("read only")));
  assert.equal(pool.queries.at(-1), "rollback");

  const unchecked = await sweepServerSecretRole({
    pool: rotationPool(),
    role: "internal-evm-wallets",
    env: ROLE_ENV,
  });
  assert.equal(unchecked.identityChecked, false);

  await assert.rejects(
    sweepServerSecretRole({
      pool: rotationPool(),
      role: "internal-evm-wallets",
      env: ROLE_ENV,
      ...identityStubs(false),
    }),
    /database identity does not match/i,
  );
});

test("R17-7 role sweep: confirmed absent table refuses without ack, commits with ack", async () => {
  const refused = await sweepServerSecretRole({
    pool: rotationPool(),
    role: "internal-evm-wallets",
    env: ROLE_ENV,
    confirmed: true,
    expectedTotal: 0,
    ...identityStubs(),
  });
  assert.equal(refused.tableAbsent, true);
  assert.equal(refused.absentTableNotAcknowledged, 1);
  assert.equal(refused.committed, false);

  const pool = rotationPool();
  const acked = await sweepServerSecretRole({
    pool,
    role: "internal-evm-wallets",
    env: ROLE_ENV,
    confirmed: true,
    expectedTotal: 0,
    acknowledgeAbsentTables: true,
    ...identityStubs(),
  });
  assert.equal(acked.committed, true);
  assert.equal(acked.absentTableNotAcknowledged, 0);
});

test("R17-7 role CLI dry-run verifies supplied identity flags", async () => {
  const output = [];
  const originalLog = console.log;
  console.log = (...parts) => output.push(parts.join(" "));
  try {
    await runServerSecretRotationCli({
      argv: [
        "--role", "internal-evm-wallets",
        "--expected-database-name", IDENTITY.databaseName,
        "--expected-schema-name", IDENTITY.schemaName,
        "--expected-server-address", IDENTITY.serverAddress,
        "--expected-server-port", String(IDENTITY.serverPort),
        "--expected-database-user", IDENTITY.databaseUser,
      ],
      env: { ...ROLE_ENV, DATABASE_URL: "postgres://test.invalid/db" },
      createPool: () => rotationPool(),
    });
  } finally {
    console.log = originalLog;
  }
  assert.match(output.join("\n"), /identityChecked=true/);
  assert.match(output.join("\n"), /tableAbsent=true/);
});

test("R17-7 platform sweep: confirmed absent table refuses without ack; dry identity checked", async () => {
  const secrets = {
    currentSecret: "current-secret-material-at-least-32-bytes",
    nextSecret: "staged-secret-material-at-least-32-bytes!",
    expectedIdentity: IDENTITY,
    allowlist: ["smtp_pass"],
  };
  const dry = await sweepPlatformSecrets({ pool: rotationPool(), ...secrets });
  assert.equal(dry.tableAbsent, true);
  assert.equal(dry.identityChecked, true);

  const refused = await sweepPlatformSecrets({
    pool: rotationPool(),
    ...secrets,
    confirmed: true,
    expectedTotal: 0,
  });
  assert.equal(refused.absentTableNotAcknowledged, 1);
  assert.equal(refused.committed, false);

  const acked = await sweepPlatformSecrets({
    pool: rotationPool(),
    ...secrets,
    confirmed: true,
    expectedTotal: 0,
    acknowledgeAbsentTables: true,
  });
  assert.equal(acked.committed, true);
});

test("R17-7 rotation CLI errors are sanitised", () => {
  const leaky = new Error(
    "connect ECONNREFUSED postgres://user:hunter2@db.internal:5432/prod",
  );
  for (const sanitise of [sanitiseRoleError, sanitisePlatformError]) {
    const text = sanitise(leaky);
    assert.ok(!text.includes("hunter2"));
    assert.ok(!text.includes("db.internal"));
    assert.match(text, /nothing was confirmed written/);
    assert.equal(
      sanitise(new Error("DATABASE_URL is required.")),
      "DATABASE_URL is required.",
    );
  }
});

// ── R17-8: hot-wallet cache sync ────────────────────────────────────────────

const HOT_ADDRESS = "0x1111111111111111111111111111111111111111";
const GEN_ADDRESS = "0x2222222222222222222222222222222222222222";

function hotPool(settings, { identity = {}, tableAbsent = false } = {}) {
  const queries = [];
  const writes = [];
  let snapshot = null;
  return {
    queries,
    writes,
    async connect() {
      return {
        async query(sql, params = []) {
          const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
          queries.push(q);
          if (q.startsWith("begin")) { snapshot = new Map(settings); return { rows: [], rowCount: 0 }; }
          if (q === "commit") { snapshot = null; return { rows: [], rowCount: 0 }; }
          if (q === "rollback") {
            if (snapshot) {
              settings.clear();
              for (const [k, v] of snapshot) settings.set(k, v);
            }
            snapshot = null;
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith("lock table") || q.includes("set_config")) return { rows: [], rowCount: 0 };
          if (q.includes("current_database()")) {
            return { rows: [identityRow(identity)], rowCount: 1 };
          }
          if (q.startsWith("select to_regclass")) {
            return { rows: [{ reg: tableAbsent ? null : "platform_settings" }], rowCount: 1 };
          }
          if (q.startsWith("select key, value from platform_settings")) {
            return {
              rows: [...settings.entries()].map(([key, value]) => ({ key, value })),
              rowCount: settings.size,
            };
          }
          if (q.startsWith("insert into platform_settings")) {
            writes.push(q);
            const [key, value] = params;
            if (settings.has(key)) return { rows: [], rowCount: 0 };
            settings.set(key, value);
            return { rows: [{ key }], rowCount: 1 };
          }
          throw new Error(`unexpected query: ${q}`);
        },
        release() {},
      };
    },
  };
}

function hotArgs(settings, overrides = {}) {
  let generated = 0;
  return {
    generatedCount: () => generated,
    args: {
      pool: hotPool(settings, overrides.poolOpts),
      expectedIdentity: IDENTITY,
      addressFromStoredKey: (stored) => {
        if (stored === "enc-existing") return HOT_ADDRESS;
        if (stored === "enc-generated") return GEN_ADDRESS;
        throw new Error("Stored exchange hot wallet could not be decrypted; refusing to replace it.");
      },
      createEncryptedKey: () => {
        generated++;
        return { address: GEN_ADDRESS, encryptedKey: "enc-generated" };
      },
      ...overrides.args,
    },
  };
}

test("R17-8 hotwallet: dry-run default, no generation, would-sync only", async () => {
  const settings = new Map([["exchange_hot_wallet_key", "enc-existing"]]);
  const { args, generatedCount } = hotArgs(settings);
  const report = await syncHotWalletCache(args);
  assert.equal(report.status, "would_sync");
  assert.equal(report.dryRun, true);
  assert.equal(report.address, HOT_ADDRESS);
  assert.equal(generatedCount(), 0);
  assert.equal(settings.has("exchange_hot_wallet_address"), false);
  assert.ok(args.pool.queries.some((q) => q.includes("read only")));
  assert.equal(hotWalletSyncExitCode(report), 2);
});

test("R17-8 hotwallet: confirmed without existing key refuses generation by default", async () => {
  const settings = new Map();
  const { args, generatedCount } = hotArgs(settings, { args: { confirmed: true } });
  const report = await syncHotWalletCache(args);
  assert.equal(report.status, "no_existing_key");
  assert.equal(generatedCount(), 0);
  assert.equal(settings.size, 0);

  const dry = hotArgs(new Map(), { args: { allowGenerate: true } });
  await assert.rejects(
    syncHotWalletCache(dry.args),
    /must be combined with --confirm-sync-hotwallet-cache/,
  );
  assert.equal(dry.generatedCount(), 0);
});

test("R17-8 hotwallet: explicit generate+confirm persists key and syncs cache", async () => {
  const settings = new Map();
  const { args, generatedCount } = hotArgs(settings, {
    args: { confirmed: true, allowGenerate: true },
  });
  const report = await syncHotWalletCache(args);
  assert.equal(report.status, "synced");
  assert.equal(report.generatedKey, true);
  assert.equal(generatedCount(), 1);
  assert.equal(settings.get("exchange_hot_wallet_key"), "enc-generated");
  assert.equal(settings.get("exchange_hot_wallet_address"), GEN_ADDRESS);
  assert.equal(hotWalletSyncExitCode(report), 0);
});

test("R17-8 hotwallet: existing key syncs; cache mismatch and wrong DB refuse", async () => {
  const settings = new Map([["exchange_hot_wallet_key", "enc-existing"]]);
  const synced = await syncHotWalletCache(
    hotArgs(settings, { args: { confirmed: true } }).args,
  );
  assert.equal(synced.status, "synced");
  assert.equal(settings.get("exchange_hot_wallet_address"), HOT_ADDRESS);
  assert.equal(settings.get("exchange_hot_wallet_key"), "enc-existing");

  const mismatched = new Map([
    ["exchange_hot_wallet_key", "enc-existing"],
    ["exchange_hot_wallet_address", GEN_ADDRESS],
  ]);
  const refused = await syncHotWalletCache(
    hotArgs(mismatched, { args: { confirmed: true } }).args,
  );
  assert.equal(refused.status, "address_cache_mismatch");
  assert.equal(mismatched.get("exchange_hot_wallet_address"), GEN_ADDRESS);

  const wrongDb = await syncHotWalletCache(hotArgs(new Map(), {
    poolOpts: { identity: { database_name: "dev-db" } },
    args: { confirmed: true, allowGenerate: true },
  }).args);
  assert.equal(wrongDb.status, "database_identity_mismatch");
  assert.equal(hotWalletSyncExitCode(wrongDb), 3);
});

// ── R17-8: deployVault guard ────────────────────────────────────────────────

test("R17-8 deployVault: dry-run by default; placeholder bytecode refuses even confirmed", () => {
  const dry = deployVaultGuard([]);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.mayDeploy, false);
  const confirmed = deployVaultGuard(["--confirm-deploy-vault"]);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.bytecodeIsPlaceholder, true);
  assert.equal(confirmed.mayDeploy, false);
});
