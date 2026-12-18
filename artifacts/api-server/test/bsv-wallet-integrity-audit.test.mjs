import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  analyzeBsvWalletIntegrity,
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
  ];
  const creditedBaselines = [
    { bsv_address: ADDRESS_ONE, user_wallet: EVM_ONE_LOWER, total_satoshis: "1000" },
  ];
  const pendingDeposits = [
    {
      bsv_address: ADDRESS_ONE, user_wallet: EVM_ONE, amount_sat: "50",
      status: "mempool", proof_tries: 2,
    },
    {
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

  assert.equal(report.counts.walletRows, 7);
  assert.equal(report.counts.verifiedWithCurrentSecret, 2);
  assert.equal(report.counts.exactPhantomMarkers, 1);
  assert.equal(report.counts.phantomMarkerVariants, 1);
  assert.equal(report.counts.missingEncryptedKeys, 1);
  assert.equal(report.counts.failedCurrentSecretVerification, 2);
  assert.equal(report.counts.duplicateBsvAddresses, 1);
  assert.equal(report.counts.duplicateEvmOwners, 2);
  assert.equal(report.counts.unverifiedCreditedBaselines, 1);
  assert.equal(report.counts.pendingWithoutVerifiedOwner, 2);
  assert.equal(report.counts.invalidSatoshiRows, 1);
  assert.equal(report.counts.pendingByStatus.mempool, 1);
  assert.equal(report.counts.pendingByStatus.stale, 1);
  assert.equal(report.totals.creditedSatoshis, "1000");
  assert.equal(report.totals.trackedDepositSatoshis, "50");
  assert.equal(JSON.stringify(report).includes(CURRENT_SECRET), false);
  assert.equal(JSON.stringify(report).includes("encrypted_key"), false);
});

test("production audit uses a read-only transaction and SELECT statements only", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql.trim());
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

  const report = await runReadOnlyBsvWalletAudit({ pool, currentSecret: CURRENT_SECRET });

  assert.equal(statements[0], "BEGIN READ ONLY");
  assert.equal(statements.at(-1), "COMMIT");
  assert.equal(statements.filter((sql) => /^SELECT\b/i.test(sql)).length, 3);
  assert.equal(statements.some((sql) => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(sql)), false);
  assert.equal(report.counts.verifiedWithCurrentSecret, 1);
});

test("production audit CLI requires explicit confirmation and never reads staged secrets", async () => {
  const source = await readFile(new URL("../scripts/audit-bsv-wallet-integrity.mjs", import.meta.url), "utf8");
  assert.match(source, /--confirm-production-readonly-audit/);
  assert.match(source, /BEGIN READ ONLY/);
  assert.match(source, /process\.env\.BSV_WALLET_SECRET\?/);
  assert.doesNotMatch(source, /BSV_WALLET_SECRET_NEXT/);
});
