/**
 * Operator tool (Tranche 3C, Gate 3): seed an explicit BSV deposit baseline
 * for one address so the (currently paused) BSV deposit watcher credits only
 * deposits above the reconciled historical total. The baseline is the
 * bsv_deposits_credited row (bsv_address, user_wallet, total_satoshis) the
 * watcher compares the on-chain confirmed balance against; seeding it is
 * what stops a pre-existing balance being credited as a new deposit when
 * the watcher is eventually re-enabled. Mirror of
 * seed-evm-deposit-baseline.mjs for BSV.
 *
 * Dry-run by default, in a READ ONLY transaction. Writes require
 * --confirm-seed-bsv-baseline. Both modes require the five --expected-*
 * database identity flags, an explicit --minimum-wallet-rows sanity floor
 * (0 allowed only when explicitly passed, e.g. after all internal wallet
 * rows were quarantined; the per-address row/key checks still apply), and the
 * current BSV_WALLET_SECRET (staged secrets are not used), mirroring
 * audit-bsv-wallet-integrity.mjs.
 *
 * Fail closed: exactly one internal_bsv_wallets row must carry the address,
 * its owner must match --user-wallet and be the owner's only wallet row,
 * and its stored key must verify against the address with the current
 * secret. An existing credited row is never overwritten: the same owner and
 * total is an idempotent no-op, anything else refuses for manual
 * reconciliation. Any pending-deposit row for the address also refuses,
 * because a baseline seeded beside uncredited pending deposits could
 * double-count or swallow them. Prints counts/reasons and the operator's
 * own address/amount arguments only — never secrets, key material, or
 * connection strings.
 *
 * Exit codes: 0 seeded / already seeded / dry-run would seed, 2 refused
 * (ambiguity or conflicting existing row), 3 database identity or
 * wallet-row floor mismatch, 1 run failed. Never run against production
 * without operator approval and a completed reconciliation; this does not
 * re-enable the watcher.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { verifyBsvWalletRecords } from "../src/lib/bsvWalletCrypto.mjs";
import {
  expectedIdentityFromArguments,
  getOperatorArgumentValue,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
  parseMinimumWalletRowsArgument,
  requireMinimumWalletRowsAllowZero,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-seed-bsv-baseline";

// 21M BSV in satoshis: a baseline above total possible supply is a typo.
const MAX_SATOSHIS = 2_100_000_000_000_000n;
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58Check P2PKH validation (version 0x00), as generated for wallets. */
export function isValidBsvAddress(address) {
  if (typeof address !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{26,35}$/.test(address)) {
    return false;
  }
  let value = 0n;
  for (const char of address) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let bytes = Buffer.from(hex, "hex");
  let leadingOnes = 0;
  while (address[leadingOnes] === "1") leadingOnes++;
  if (leadingOnes) bytes = Buffer.concat([Buffer.alloc(leadingOnes), bytes]);
  if (bytes.length !== 25 || bytes[0] !== 0x00) return false;
  const payload = bytes.subarray(0, 21);
  const checksum = bytes.subarray(21);
  const expected = createHash("sha256")
    .update(createHash("sha256").update(payload).digest())
    .digest()
    .subarray(0, 4);
  return checksum.equals(expected);
}

export function validateSeedArguments({ bsvAddress, userWallet, baselineSatoshis }) {
  if (!isValidBsvAddress(bsvAddress)) {
    throw new Error("A valid base58check P2PKH --bsv-address is required.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(userWallet ?? "")) {
    throw new Error("A valid EVM --user-wallet is required.");
  }
  if (typeof baselineSatoshis !== "string" || !/^\d+$/.test(baselineSatoshis)) {
    throw new Error("--baseline-satoshis must be a non-negative integer string.");
  }
  const baseline = BigInt(baselineSatoshis);
  if (baseline > MAX_SATOSHIS) {
    throw new Error("--baseline-satoshis exceeds the maximum possible BSV supply in satoshis.");
  }
  return {
    bsvAddress,
    userWallet: userWallet.toLowerCase(),
    baselineSatoshis: baseline.toString(),
  };
}

export function seedExitCode(report) {
  if (!report || report.status === "database_identity_mismatch"
    || report.status === "wallet_row_sanity_floor_failed") return 3;
  if (report.status === "refused") return 2;
  return 0;
}

export async function seedBsvDepositBaseline({
  pool,
  confirmed = false,
  expectedIdentity,
  minimumWalletRows,
  currentSecret,
  ...args
}) {
  const seed = validateSeedArguments(args);
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if (typeof currentSecret !== "string" || !currentSecret.trim()) {
    throw new Error("The current BSV wallet secret is required; staged secrets are not used.");
  }
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  const floor = requireMinimumWalletRowsAllowZero(minimumWalletRows);
  const client = await pool.connect();
  const base = {
    dryRun: !confirmed,
    bsvAddress: seed.bsvAddress,
    userWallet: seed.userWallet,
    baselineSatoshis: seed.baselineSatoshis,
    seeded: false,
    alreadySeeded: false,
  };
  try {
    await client.query(
      confirmed ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const { matches } = await readBsvDatabaseIdentity(client, expected);
    if (!matches) {
      await client.query("ROLLBACK");
      return { ...base, status: "database_identity_mismatch", identityMatches: false, walletRowFloorPassed: false };
    }
    const { rows: [countRow] } = await client.query(
      "SELECT COUNT(*)::text AS c FROM internal_bsv_wallets",
    );
    const walletRows = Number(countRow?.c);
    const walletRowFloorPassed = Number.isFinite(walletRows) && walletRows >= floor;
    if (!walletRowFloorPassed) {
      await client.query("ROLLBACK");
      return {
        ...base,
        status: "wallet_row_sanity_floor_failed",
        identityMatches: true,
        walletRowFloorPassed: false,
        walletRows: Number.isFinite(walletRows) ? walletRows : null,
        minimumWalletRows: floor,
      };
    }
    const refuse = async (reason, counts = {}) => {
      await client.query("ROLLBACK");
      return {
        ...base,
        status: "refused",
        reason,
        identityMatches: true,
        walletRowFloorPassed: true,
        walletRows,
        counts,
      };
    };

    const lock = confirmed ? " FOR UPDATE" : "";
    const { rows: wallets } = await client.query(
      `SELECT evm_address, bsv_address, encrypted_key
       FROM internal_bsv_wallets WHERE bsv_address = $1${lock}`,
      [seed.bsvAddress],
    );
    if (wallets.length !== 1) {
      return refuse("wallet-row-not-unique", { walletRowsForAddress: wallets.length });
    }
    const wallet = wallets[0];
    if (wallet.evm_address.toLowerCase() !== seed.userWallet) {
      return refuse("wallet-owner-mismatch", { walletRowsForAddress: 1 });
    }
    const { rows: ownerRows } = await client.query(
      `SELECT evm_address, bsv_address FROM internal_bsv_wallets
       WHERE lower(evm_address) = $1${lock}`,
      [seed.userWallet],
    );
    if (ownerRows.length !== 1) {
      return refuse("owner-wallet-rows-not-unique", { ownerWalletRows: ownerRows.length });
    }
    if (wallet.encrypted_key === "phantom-native"
      || verifyBsvWalletRecords([wallet], [currentSecret]).verified !== 1) {
      return refuse("wallet-key-unverified", { walletRowsForAddress: 1 });
    }

    const { rows: [pendingPresence] } = await client.query(
      "SELECT to_regclass('bsv_pending_deposits') AS pending",
    );
    if (pendingPresence?.pending) {
      const { rows: pending } = await client.query(
        `SELECT user_wallet, status FROM bsv_pending_deposits WHERE bsv_address = $1${lock}`,
        [seed.bsvAddress],
      );
      if (pending.length > 0) {
        return refuse("pending-deposits-present", { pendingDeposits: pending.length });
      }
    }

    const { rows: existing } = await client.query(
      `SELECT user_wallet, total_satoshis::text AS total_satoshis
       FROM bsv_deposits_credited WHERE bsv_address = $1${lock}`,
      [seed.bsvAddress],
    );
    if (existing.length > 1) {
      return refuse("credited-row-not-unique", { creditedRows: existing.length });
    }
    if (existing.length === 1) {
      const row = existing[0];
      const same = row.user_wallet.toLowerCase() === seed.userWallet
        && /^\d+$/.test(String(row.total_satoshis))
        && BigInt(row.total_satoshis) === BigInt(seed.baselineSatoshis);
      if (!same) {
        return refuse("different-baseline-exists", { creditedRows: 1 });
      }
      await client.query("COMMIT");
      return {
        ...base,
        status: "already_seeded",
        alreadySeeded: true,
        identityMatches: true,
        walletRowFloorPassed: true,
        walletRows,
      };
    }
    if (!confirmed) {
      await client.query("COMMIT");
      return {
        ...base,
        status: "would_seed",
        identityMatches: true,
        walletRowFloorPassed: true,
        walletRows,
      };
    }
    const inserted = await client.query(
      `INSERT INTO bsv_deposits_credited (bsv_address, user_wallet, total_satoshis, last_seen_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (bsv_address) DO NOTHING
       RETURNING bsv_address`,
      [seed.bsvAddress, wallet.evm_address.toLowerCase(), seed.baselineSatoshis],
    );
    if (inserted.rows.length !== 1) {
      return refuse("baseline-appeared-concurrently", { creditedRows: 1 });
    }
    await client.query("COMMIT");
    return {
      ...base,
      status: "seeded",
      seeded: true,
      identityMatches: true,
      walletRowFloorPassed: true,
      walletRows,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const confirmed = process.argv.includes(CONFIRMATION_FLAG);
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const currentSecret = process.env.BSV_WALLET_SECRET?.trim();
  if (!currentSecret) throw new Error("BSV_WALLET_SECRET is required; staged secrets are not used.");
  const expectedIdentity = expectedIdentityFromArguments(process.argv);
  const minimumWalletRows = parseMinimumWalletRowsArgument(process.argv);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await seedBsvDepositBaseline({
      pool,
      confirmed,
      expectedIdentity,
      minimumWalletRows,
      currentSecret,
      bsvAddress: getOperatorArgumentValue(process.argv, "--bsv-address"),
      userWallet: getOperatorArgumentValue(process.argv, "--user-wallet"),
      baselineSatoshis: getOperatorArgumentValue(process.argv, "--baseline-satoshis"),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = seedExitCode(report);
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "";
    console.error(
      /required|must be|exceeds/.test(message)
        ? message
        : "BSV baseline seed failed; nothing was confirmed written. "
          + "Check database identity flags, connectivity, and required tables.",
    );
    process.exitCode = 1;
  });
}
