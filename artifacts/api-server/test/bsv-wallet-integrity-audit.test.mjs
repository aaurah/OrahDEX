import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  analyzeBsvWalletIntegrity,
  auditExitCode,
  runReadOnlyBsvWalletAudit,
} from "../scripts/audit-bsv-wallet-integrity.mjs";
import {
  bsvAddressFromPrivateKey,
  encryptBsvWalletKey,
} from "../src/lib/bsvWalletCrypto.mjs";

const CURRENT_SECRET = "current-audit-secret-with-enough-entropy";
const OTHER_SECRET = "other-audit-secret-with-enough-entropy";
const PRIVATE_KEY_ONE = "01".padStart(64, "0");
const PRIVATE_KEY_TWO = "02".padStart(64, "0");
const EVM_ONE = "0xAa00000000000000000000000000000000000001";
const EVM_ONE_LOWER = EVM_ONE.toLowerCase();
const EVM_TWO = "0xBb00000000000000000000000000000000000002";
const ADDRESS_ONE = bsvAddressFromPrivateKey(PRIVATE_KEY_ONE);
const ADDRESS_TWO = bsvAddressFromPrivateKey(PRIVATE_KEY_TWO);
const EXPECTED_IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "readonly-check",
};

function identityFixture(overrides = {}) {
  return {
    database_name: EXPECTED_IDENTITY.databaseName,
    schema_name: EXPECTED_IDENTITY.schemaName,
    server_address: EXPECTED_IDENTITY.serverAddress,
    server_port: EXPECTED_IDENTITY.serverPort,
    database_user: EXPECTED_IDENTITY.databaseUser,
    snapshot_at: "2026-12-18T09:00:00Z",
    ...overrides,
  };
}

function encryptedRow(evmAddress, bsvAddress, privateKey, secret = CURRENT_SECRET) {
  return {
    evm_address: evmAddress,
    bsv_address: bsvAddress,
    encrypted_key: encryptBsvWalletKey(privateKey, secret),
  };
}

test("read-only BSV audit reports marker variants, key mismatches, duplicates, and orphaned records", () => {
  const wallets = [
    encryptedRow(EVM_ONE, ADDRESS_ONE, PRIVATE_KEY_ONE),
    // Same BSV address, but the ciphertext derives a different address.
    encryptedRow(EVM_TWO, ADDRESS_ONE, PRIVATE_KEY_TWO),
    // Case-only EVM duplicate with a separately valid BSV key.
    encryptedRow(EVM_ONE_LOWER, ADDRESS_TWO, PRIVATE_KEY_TWO),
    { evm_address: EVM_TWO, bsv_address: "1PhantomExact", encrypted_key: "phantom-native" },
    { evm_address: EVM_TWO, bsv_address: "1PhantomVariant", encrypted_key: "Phantom-Native" },
    { evm_address: EVM_TWO, bsv_address: "1MissingKey", encrypted_key: null },
    encryptedRow(EVM_TWO, "1WrongSecret", PRIVATE_KEY_ONE, OTHER_SECRET),
    { evm_address: EVM_TWO, bsv_address: "1Malformed", encrypted_key: "not-ciphertext" },
  ];
  const creditedBaselines = [
    { bsv_address: ADDRESS_ONE, user_wallet: EVM_ONE_LOWER, total_satoshis: "1000" },
  ];
  const pendingDeposits = [
    {
      txid: "pending-suspect-transaction",
      bsv_address: ADDRESS_ONE, user_wallet: EVM_ONE, amount_sat: "50",
      status: "mempool", proof_tries: 2,
    },
    {
      txid: "pending-invalid-satoshi",
      bsv_address: ADDRESS_TWO, user_wallet: EVM_ONE, amount_sat: "invalid",
      status: "stale", proof_tries: 8,
    },
  ];

  const report = analyzeBsvWalletIntegrity({
    wallets,
    creditedBaselines,
    pendingDeposits,
    currentSecret: CURRENT_SECRET,
  });

  assert.equal(report.counts.walletRows, 8);
  assert.equal(report.counts.verifiedWithCurrentSecret, 2);
  assert.equal(report.counts.exactPhantomMarkers, 1);
  assert.equal(report.counts.phantomMarkerVariants, 1);
  assert.equal(report.counts.missingEncryptedKeys, 1);
  assert.equal(report.counts.failedCurrentSecretVerification, 3);
  assert.equal(report.counts.verificationFailureReasons["decrypted key does not match BSV address"], 1);
  assert.equal(report.counts.verificationFailureReasons["ciphertext key id differs from current secret"], 1);
  assert.equal(report.counts.verificationFailureReasons["malformed ciphertext"], 1);
  assert.equal(report.counts.duplicateBsvAddresses, 1);
  assert.equal(report.counts.duplicateEvmOwners, 2);
  assert.equal(report.counts.unverifiedCreditedBaselines, 1);
  assert.equal(report.counts.pendingWithoutVerifiedOwner, 2);
  assert.equal(report.counts.invalidSatoshiRows, 1);
  assert.equal(report.counts.pendingByStatus.mempool, 1);
  assert.equal(report.counts.pendingByStatus.stale, 1);
  assert.equal(report.totals.creditedSatoshis, "1000");
  assert.equal(report.totals.trackedDepositSatoshis, "50");
  assert.equal(report.totals.queuedPendingSatoshis, "50");
  assert.equal(report.status, "suspects_found");
  assert.deepEqual(report.suspects.pendingDeposits[0], {
    bsvAddress: ADDRESS_ONE,
    userWallet: EVM_ONE,
    txid: "pending-suspect-transaction",
    status: "mempool",
    proofTries: 2,
  });
  assert.match(JSON.stringify(report), /pending-suspect-transaction/);
  assert.equal(auditExitCode(report), 2);
  assert.equal(JSON.stringify(report).includes(CURRENT_SECRET), false);
  assert.equal(JSON.stringify(report).includes("encrypted_key"), false);
});

test("production audit uses a read-only transaction and SELECT statements only", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql.trim());
      if (sql.includes("set_config")) return { rows: [] };
      if (sql.includes("current_database()")) {
        return { rows: [identityFixture()] };
      }
      if (sql.includes("FROM internal_bsv_wallets")) {
        return { rows: [encryptedRow(EVM_ONE, ADDRESS_ONE, PRIVATE_KEY_ONE)] };
      }
      if (sql.includes("FROM bsv_deposits_credited")) return { rows: [] };
      if (sql.includes("FROM bsv_pending_deposits")) return { rows: [] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = { async connect() { return client; } };

  const report = await runReadOnlyBsvWalletAudit({
    pool,
    currentSecret: CURRENT_SECRET,
    expectedIdentity: EXPECTED_IDENTITY,
    minimumWalletRows: 1,
  });

  assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.match(statements[1], /set_config\('search_path', quote_ident\(\$1\), true\)/);
  assert.equal(statements.at(-1), "COMMIT");
  assert.equal(statements.filter((sql) => /^SELECT\b/i.test(sql)).length, 5);
  assert.equal(statements.some((sql) => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(sql)), false);
  assert.equal(report.counts.verifiedWithCurrentSecret, 1);
  assert.equal(report.metadata.databaseName, "production-wallets");
  assert.equal(report.metadata.snapshotAt, "2026-12-18T09:00:00Z");
  assert.equal(report.safety.walletRowFloorPassed, true);
  assert.equal(report.status, "clean");
  assert.equal(auditExitCode(report), 0);
});

test("production audit refuses the wrong database before reading wallet tables", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql.trim());
      if (sql.includes("set_config")) return { rows: [] };
      if (sql.includes("current_database()")) {
        return { rows: [identityFixture({ database_name: "staging" })] };
      }
      return { rows: [] };
    },
    release() {},
  };

  const report = await runReadOnlyBsvWalletAudit({
    pool: { async connect() { return client; } },
    currentSecret: CURRENT_SECRET,
    expectedIdentity: EXPECTED_IDENTITY,
    minimumWalletRows: 1,
  });

  assert.equal(report.status, "database_identity_mismatch");
  assert.equal(auditExitCode(report), 3);
  assert.equal(report.counts, null);
  assert.equal(statements.length, 4);
  assert.match(statements[2], /SELECT current_database\(\)/);
  assert.equal(statements[3], "COMMIT");
});

test("production audit requires all expected identity fields before connecting", async () => {
  let connected = false;

  await assert.rejects(
    runReadOnlyBsvWalletAudit({
      pool: { async connect() { connected = true; } },
      currentSecret: CURRENT_SECRET,
      minimumWalletRows: 1,
    }),
    /Expected BSV database identity is required/,
  );

  assert.equal(connected, false);
});

test("production audit rejects same-name databases with mismatched schema, server, or user", async () => {
  for (const mismatch of [
    { schema_name: "staging" },
    { server_address: "10.0.0.2" },
    { server_port: 6432 },
    { database_user: "staging-reader" },
  ]) {
    const tableQueries = [];
    const client = {
      async query(sql) {
        if (sql.includes("set_config")) return { rows: [] };
        if (sql.includes("current_database()")) return { rows: [identityFixture(mismatch)] };
        if (/FROM (internal_bsv_wallets|bsv_deposits_credited|bsv_pending_deposits)/i.test(sql)) {
          tableQueries.push(sql);
        }
        return { rows: [] };
      },
      release() {},
    };
    const report = await runReadOnlyBsvWalletAudit({
      pool: { async connect() { return client; } },
      currentSecret: CURRENT_SECRET,
      expectedIdentity: EXPECTED_IDENTITY,
      minimumWalletRows: 1,
    });

    assert.equal(report.status, "database_identity_mismatch");
    assert.equal(report.counts, null);
    assert.equal(auditExitCode(report), 3);
    assert.deepEqual(tableQueries, []);
  }
});

test("production audit serializes txid and status for a suspect pending row", async () => {
  const txid = "b".repeat(64);
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql.trim());
      if (sql.includes("set_config")) return { rows: [] };
      if (sql.includes("current_database()")) return { rows: [identityFixture()] };
      if (sql.includes("FROM internal_bsv_wallets")) {
        return { rows: [encryptedRow(EVM_ONE, ADDRESS_ONE, PRIVATE_KEY_ONE)] };
      }
      if (sql.includes("FROM bsv_deposits_credited")) return { rows: [] };
      if (sql.includes("FROM bsv_pending_deposits")) {
        return {
          rows: [{
            txid,
            bsv_address: ADDRESS_TWO,
            user_wallet: EVM_TWO,
            amount_sat: "25",
            status: "stale",
            proof_tries: 8,
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };

  const report = await runReadOnlyBsvWalletAudit({
    pool: { async connect() { return client; } },
    currentSecret: CURRENT_SECRET,
    expectedIdentity: EXPECTED_IDENTITY,
    minimumWalletRows: 1,
  });
  const output = JSON.stringify(report, null, 2);

  assert.match(statements.find((sql) => sql.includes("FROM bsv_pending_deposits")), /SELECT txid/);
  assert.match(output, new RegExp(txid));
  assert.match(output, /"status": "stale"/);
  assert.deepEqual(report.suspects.pendingDeposits[0], {
    bsvAddress: ADDRESS_TWO,
    userWallet: EVM_TWO,
    txid,
    status: "stale",
    proofTries: 8,
  });
});

test("production audit CLI requires explicit confirmation and never reads staged secrets", async () => {
  const source = await readFile(new URL("../scripts/audit-bsv-wallet-integrity.mjs", import.meta.url), "utf8");
  assert.match(source, /--confirm-production-readonly-audit/);
  assert.match(source, /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  assert.match(source, /--expected-database-name/);
  assert.match(source, /--expected-schema-name/);
  assert.match(source, /--expected-server-address/);
  assert.match(source, /--expected-server-port/);
  assert.match(source, /--expected-database-user/);
  assert.match(source, /--minimum-wallet-rows/);
  assert.match(source, /process\.env\.BSV_WALLET_SECRET\?/);
  assert.doesNotMatch(source, /BSV_WALLET_SECRET_NEXT/);

  const run = spawnSync(process.execPath, [
    new URL("../scripts/audit-bsv-wallet-integrity.mjs", import.meta.url).pathname,
  ], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--confirm-production-readonly-audit/);
  assert.doesNotMatch(run.stderr, /DATABASE_URL is required/);
});
