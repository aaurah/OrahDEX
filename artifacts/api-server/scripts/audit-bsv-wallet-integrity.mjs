import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  decryptBsvWalletKey,
  privateKeyMatchesBsvAddress,
} from "../src/lib/bsvWalletCrypto.mjs";

const CONFIRMATION_FLAG = "--confirm-production-readonly-audit";

function safeSatoshis(value) {
  if (typeof value !== "string" && typeof value !== "bigint") {
    return null;
  }
  const text = String(value);
  return /^\d+$/.test(text) ? BigInt(text) : null;
}

function addressKey(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

function classifyWalletRow(row, currentSecret) {
  const encryptedKey = row.encrypted_key;
  if (encryptedKey === "phantom-native") return "exact phantom marker";
  if (
    typeof encryptedKey === "string" &&
    encryptedKey !== "phantom-native" &&
    encryptedKey.trim().toLowerCase() === "phantom-native"
  ) return "phantom marker variant";
  if (typeof encryptedKey !== "string" || encryptedKey.length === 0) return "missing encrypted key";
  if (typeof row.bsv_address !== "string" || row.bsv_address.length === 0) return "missing BSV address";

  if (encryptedKey.startsWith("bsv2:")) {
    const parts = encryptedKey.split(":");
    if (
      parts.length !== 6 ||
      !/^[0-9a-f]{16}$/i.test(parts[1] ?? "") ||
      !/^[0-9a-f]{64}$/i.test(parts[2] ?? "") ||
      !/^[0-9a-f]{24}$/i.test(parts[3] ?? "") ||
      !/^[0-9a-f]{32}$/i.test(parts[4] ?? "") ||
      !/^(?:[0-9a-f]{2})+$/i.test(parts[5] ?? "")
    ) return "malformed ciphertext";

    const currentKeyId = createHash("sha256")
      .update(currentSecret.trim(), "utf8")
      .digest("hex")
      .slice(0, 16);
    if (parts[1].toLowerCase() !== currentKeyId) return "ciphertext key id differs from current secret";
  } else {
    const parts = encryptedKey.split(":");
    if (
      parts.length !== 3 ||
      parts.some((part) => !/^(?:[0-9a-f]{2})+$/i.test(part)) ||
      parts[0].length !== 32 ||
      parts[1].length !== 32 ||
      parts[2].length === 0
    ) return "malformed ciphertext";
  }

  let privateKey;
  try {
    privateKey = decryptBsvWalletKey(encryptedKey, currentSecret);
  } catch {
    return "decryption failed with current secret";
  }
  if (!/^[0-9a-f]{64}$/i.test(privateKey)) return "decrypted value is not a private key";
  if (!privateKeyMatchesBsvAddress(privateKey, row.bsv_address)) {
    return "decrypted key does not match BSV address";
  }
  return null;
}

export function analyzeBsvWalletIntegrity({
  wallets,
  creditedBaselines,
  pendingDeposits,
  currentSecret,
}) {
  if (typeof currentSecret !== "string" || !currentSecret.trim()) {
    throw new Error("The current BSV wallet secret is required for this audit.");
  }

  const rowStatus = new Map();
  const walletSuspects = [];
  for (const row of wallets) {
    const reason = classifyWalletRow(row, currentSecret);
    rowStatus.set(row, reason ? "unverified" : "verified");
    if (reason) {
      walletSuspects.push({
        evmAddress: row.evm_address ?? null,
        bsvAddress: row.bsv_address ?? null,
        reason,
      });
    }
  }

  const duplicateAddresses = new Map();
  const duplicateOwners = new Map();
  for (const row of wallets) {
    if (typeof row.bsv_address === "string" && row.bsv_address.length > 0) {
      const rows = duplicateAddresses.get(row.bsv_address) ?? [];
      rows.push(row);
      duplicateAddresses.set(row.bsv_address, rows);
    }
    const owner = addressKey(row.evm_address);
    if (owner) {
      const rows = duplicateOwners.get(owner) ?? [];
      rows.push(row);
      duplicateOwners.set(owner, rows);
    }
  }

  const duplicateBsvAddresses = [...duplicateAddresses.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([bsvAddress, rows]) => ({
      bsvAddress,
      rowCount: rows.length,
      evmAddresses: rows.map((row) => row.evm_address ?? null),
    }));
  const duplicateEvmOwners = [...duplicateOwners.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([, rows]) => ({
      normalizedEvmAddress: addressKey(rows[0].evm_address),
      rowCount: rows.length,
      bsvAddresses: rows.map((row) => row.bsv_address ?? null),
    }));

  function hasOneVerifiedOwner(address, owner) {
    const addressMatches = wallets.filter((row) => row.bsv_address === address);
    const ownerMatches = wallets.filter((row) => addressKey(row.evm_address) === addressKey(owner));
    return (
      addressMatches.length === 1 &&
      ownerMatches.length === 1 &&
      addressMatches[0] === ownerMatches[0] &&
      rowStatus.get(addressMatches[0]) === "verified"
    );
  }

  const unverifiedCreditedBaselines = creditedBaselines
    .filter((row) => !hasOneVerifiedOwner(row.bsv_address, row.user_wallet))
    .map((row) => ({
      bsvAddress: row.bsv_address,
      userWallet: row.user_wallet,
      totalSatoshis: String(row.total_satoshis),
    }));

  const pendingWithoutVerifiedOwner = pendingDeposits
    .filter((row) => !hasOneVerifiedOwner(row.bsv_address, row.user_wallet))
    .map((row) => ({
      bsvAddress: row.bsv_address,
      userWallet: row.user_wallet,
      txid: row.txid,
      status: row.status,
      proofTries: row.proof_tries,
    }));

  const invalidSatoshiRows = [];
  function sumSatoshis(rows, field, category, recordInvalid = true) {
    let total = 0n;
    for (const row of rows) {
      const value = safeSatoshis(row[field]);
      if (value === null) {
        if (recordInvalid) {
          invalidSatoshiRows.push({
            category,
            bsvAddress: row.bsv_address ?? null,
            userWallet: row.user_wallet ?? null,
            txid: row.txid ?? null,
          });
        }
      } else {
        total += value;
      }
    }
    return total.toString();
  }

  const pendingByStatus = {};
  for (const row of pendingDeposits) {
    const status = typeof row.status === "string" ? row.status : "unknown";
    pendingByStatus[status] = (pendingByStatus[status] ?? 0) + 1;
  }

  const creditedSatoshis = sumSatoshis(creditedBaselines, "total_satoshis", "credited baseline");
  const pendingSatoshis = sumSatoshis(pendingDeposits, "amount_sat", "pending deposit");
  const queuedPendingSatoshis = sumSatoshis(
    pendingDeposits.filter((row) => row.status === "mempool"),
    "amount_sat",
    "queued pending deposit",
    false,
  );
  const currentSecretFailures = walletSuspects.filter(({ reason }) =>
    reason !== "exact phantom marker" &&
    reason !== "phantom marker variant" &&
    reason !== "missing encrypted key" &&
    reason !== "missing BSV address",
  );

  const hasSuspects = Boolean(
    walletSuspects.length ||
    duplicateBsvAddresses.length ||
    duplicateEvmOwners.length ||
    unverifiedCreditedBaselines.length ||
    pendingWithoutVerifiedOwner.length ||
    invalidSatoshiRows.length,
  );

  return {
    status: hasSuspects ? "suspects_found" : "clean",
    hasSuspects,
    verificationScope: "Current secret verifies private-key-to-BSV-address binding; EVM ownership is checked for unique database-row association only.",
    counts: {
      walletRows: wallets.length,
      verifiedWithCurrentSecret: wallets.length - walletSuspects.length,
      exactPhantomMarkers: walletSuspects.filter((row) => row.reason === "exact phantom marker").length,
      phantomMarkerVariants: walletSuspects.filter((row) => row.reason === "phantom marker variant").length,
      missingEncryptedKeys: walletSuspects.filter((row) => row.reason === "missing encrypted key").length,
      missingBsvAddresses: walletSuspects.filter((row) => row.reason === "missing BSV address").length,
      failedCurrentSecretVerification: currentSecretFailures.length,
      verificationFailureReasons: Object.fromEntries(
        [...new Set(currentSecretFailures.map(({ reason }) => reason))]
          .map((reason) => [reason, currentSecretFailures.filter((row) => row.reason === reason).length]),
      ),
      duplicateBsvAddresses: duplicateBsvAddresses.length,
      duplicateEvmOwners: duplicateEvmOwners.length,
      creditedBaselines: creditedBaselines.length,
      unverifiedCreditedBaselines: unverifiedCreditedBaselines.length,
      pendingDeposits: pendingDeposits.length,
      pendingByStatus,
      pendingWithoutVerifiedOwner: pendingWithoutVerifiedOwner.length,
      invalidSatoshiRows: invalidSatoshiRows.length,
    },
    totals: {
      creditedSatoshis,
      queuedPendingSatoshis,
      trackedDepositSatoshis: pendingSatoshis,
    },
    suspects: {
      walletRows: walletSuspects,
      duplicateBsvAddresses,
      duplicateEvmOwners,
      creditedBaselines: unverifiedCreditedBaselines,
      pendingDeposits: pendingWithoutVerifiedOwner,
      invalidSatoshiRows,
    },
  };
}

export async function runReadOnlyBsvWalletAudit({
  pool,
  currentSecret,
  expectedDatabaseName,
  minimumWalletRows,
}) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if (typeof currentSecret !== "string" || !currentSecret.trim()) {
    throw new Error("The current BSV wallet secret is required for this audit.");
  }
  if (typeof expectedDatabaseName !== "string" || !expectedDatabaseName.trim()) {
    throw new Error("An expected database name is required before reading wallet rows.");
  }
  if (!Number.isSafeInteger(minimumWalletRows) || minimumWalletRows < 1) {
    throw new Error("A positive minimum wallet-row sanity floor is required.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: [identity] } = await client.query(
      `SELECT current_database() AS database_name,
              current_schema() AS schema_name,
              inet_server_addr()::text AS server_address,
              inet_server_port() AS server_port,
              current_user AS database_user,
              transaction_timestamp()::text AS snapshot_at`,
    );
    const metadata = {
      databaseName: identity?.database_name ?? null,
      schemaName: identity?.schema_name ?? null,
      serverAddress: identity?.server_address ?? null,
      serverPort: identity?.server_port ?? null,
      databaseUser: identity?.database_user ?? null,
      snapshotAt: identity?.snapshot_at ?? null,
    };
    if (metadata.databaseName !== expectedDatabaseName) {
      await client.query("COMMIT");
      return {
        status: "database_identity_mismatch",
        hasSuspects: true,
        metadata,
        safety: {
          expectedDatabaseName,
          minimumWalletRows,
          walletRowFloorPassed: false,
        },
        counts: null,
        totals: null,
        suspects: null,
      };
    }

    const [walletResult, baselineResult, pendingResult] = await Promise.all([
      client.query(
        `SELECT evm_address, bsv_address, encrypted_key
         FROM internal_bsv_wallets`,
      ),
      client.query(
        `SELECT bsv_address, user_wallet, total_satoshis::text AS total_satoshis
         FROM bsv_deposits_credited`,
      ),
      client.query(
        `SELECT bsv_address, user_wallet, amount_sat::text AS amount_sat, status, proof_tries
         FROM bsv_pending_deposits`,
      ),
    ]);
    const report = analyzeBsvWalletIntegrity({
      wallets: walletResult.rows,
      creditedBaselines: baselineResult.rows,
      pendingDeposits: pendingResult.rows,
      currentSecret,
    });
    const walletRowFloorPassed = walletResult.rows.length >= minimumWalletRows;
    report.metadata = metadata;
    report.safety = {
      expectedDatabaseName,
      minimumWalletRows,
      walletRowFloorPassed,
    };
    if (!walletRowFloorPassed) report.status = "wallet_row_sanity_floor_failed";
    await client.query("COMMIT");
    return report;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original query or verification failure.
    }
    throw error;
  } finally {
    client.release();
  }
}

export function auditExitCode(report) {
  if (!report || report.status === "database_identity_mismatch" || report.status === "wallet_row_sanity_floor_failed") {
    return 3;
  }
  return report.hasSuspects ? 2 : 0;
}

function getArgumentValue(name) {
  const prefix = `${name}=`;
  const inline = process.argv.find((argument) => argument.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  if (!process.argv.includes(CONFIRMATION_FLAG)) {
    throw new Error(`Refusing to query the database without ${CONFIRMATION_FLAG}.`);
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const currentSecret = process.env.BSV_WALLET_SECRET?.trim();
  if (!currentSecret) throw new Error("BSV_WALLET_SECRET is required; staged secrets are not used.");
  const expectedDatabaseName = getArgumentValue("--expected-database-name");
  const minimumWalletRows = Number(getArgumentValue("--minimum-wallet-rows"));
  if (!expectedDatabaseName) {
    throw new Error("--expected-database-name is required to prevent reading the wrong database.");
  }
  if (!Number.isSafeInteger(minimumWalletRows) || minimumWalletRows < 1) {
    throw new Error("--minimum-wallet-rows must be a positive integer sanity floor.");
  }

  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await runReadOnlyBsvWalletAudit({
      pool,
      currentSecret,
      expectedDatabaseName,
      minimumWalletRows,
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = auditExitCode(report);
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "";
    console.error(
      message.includes(CONFIRMATION_FLAG)
        ? message
        : "Read-only BSV wallet audit failed. Check database connectivity and required tables.",
    );
    process.exitCode = 1;
  });
}
