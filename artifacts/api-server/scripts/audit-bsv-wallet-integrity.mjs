import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { verifyBsvWalletRecords } from "../src/lib/bsvWalletCrypto.mjs";

const CONFIRMATION_FLAG = "--confirm-production-readonly-audit";

function safeSatoshis(value) {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    return null;
  }
  const text = String(value);
  return /^\d+$/.test(text) ? BigInt(text) : null;
}

function addressKey(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

function isCurrentSecretVerified(row, currentSecret) {
  return verifyBsvWalletRecords([row], [currentSecret]).verified === 1;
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
    let reason;
    if (row.encrypted_key === "phantom-native") {
      reason = "exact phantom marker";
    } else if (
      typeof row.encrypted_key === "string" &&
      row.encrypted_key !== "phantom-native" &&
      row.encrypted_key.trim().toLowerCase() === "phantom-native"
    ) {
      reason = "phantom marker variant";
    } else if (typeof row.encrypted_key !== "string" || row.encrypted_key.length === 0) {
      reason = "missing encrypted key";
    } else if (!isCurrentSecretVerified(row, currentSecret)) {
      reason = "key does not verify with current secret";
    }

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
      status: row.status,
      proofTries: row.proof_tries,
    }));

  const invalidSatoshiRows = [];
  function sumSatoshis(rows, field, category) {
    let total = 0n;
    for (const row of rows) {
      const value = safeSatoshis(row[field]);
      if (value === null) {
        invalidSatoshiRows.push({
          category,
          bsvAddress: row.bsv_address ?? null,
          userWallet: row.user_wallet ?? null,
        });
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

  return {
    counts: {
      walletRows: wallets.length,
      verifiedWithCurrentSecret: wallets.length - walletSuspects.length,
      exactPhantomMarkers: walletSuspects.filter((row) => row.reason === "exact phantom marker").length,
      phantomMarkerVariants: walletSuspects.filter((row) => row.reason === "phantom marker variant").length,
      missingEncryptedKeys: walletSuspects.filter((row) => row.reason === "missing encrypted key").length,
      failedCurrentSecretVerification: walletSuspects.filter((row) => row.reason === "key does not verify with current secret").length,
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

export async function runReadOnlyBsvWalletAudit({ pool, currentSecret }) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if (typeof currentSecret !== "string" || !currentSecret.trim()) {
    throw new Error("The current BSV wallet secret is required for this audit.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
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

async function main() {
  if (!process.argv.includes(CONFIRMATION_FLAG)) {
    throw new Error(`Refusing to query the database without ${CONFIRMATION_FLAG}.`);
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const currentSecret = process.env.BSV_WALLET_SECRET?.trim();
  if (!currentSecret) throw new Error("BSV_WALLET_SECRET is required; staged secrets are not used.");

  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await runReadOnlyBsvWalletAudit({ pool, currentSecret });
    console.log(JSON.stringify(report, null, 2));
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
