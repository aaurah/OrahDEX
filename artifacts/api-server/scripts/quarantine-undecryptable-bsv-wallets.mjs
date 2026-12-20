/**
 * Operator tool: quarantine internal BSV wallet rows that verify under
 * neither BSV_WALLET_SECRET (current) nor BSV_WALLET_SECRET_NEXT (staged),
 * and re-encrypt the rows that do verify under the staged secret into the
 * versioned (bsv2) format under that secret.
 *
 * Production inventory 2026-12-20: 5 internal_bsv_wallets rows, current
 * secret verifies 0/5, staged secret verifies 3/5, 2 rows fail both
 * (older secret). Those 2 cannot be re-encrypted — no available secret
 * decrypts them — so they are archived verbatim into
 * operator_quarantined_rows (secret-bearing, exactly like the source
 * table; never export or print it) and removed from internal_bsv_wallets,
 * after which the operator promotes BSV_WALLET_SECRET_NEXT to current.
 * Affected owners must be re-provisioned; BSV deposit crediting stays off
 * until baselines are seeded and a re-audit passes.
 *
 * Dry-run by default, in a READ ONLY transaction, counts only — no
 * addresses, key material, or secrets are ever printed. Writes require
 * --confirm-quarantine-undecryptable-bsv AND --expected-fail-both <n>
 * exactly matching the dry-run count. Both modes require the five
 * --expected-* database identity flags and a --minimum-wallet-rows sanity
 * floor, mirroring quarantine-duplicate-rows.mjs.
 *
 * Fail closed on ambiguity: a confirmed run writes nothing (single
 * transaction, rolled back) if any fail-both row is referenced by a
 * credited baseline or pending deposit, if BSV/EVM addresses are
 * duplicated, or if the exact-count guard mismatches. Post-condition:
 * every remaining row verifies under the staged secret.
 *
 * Exit codes: 0 clean / quarantined, 2 fail-both rows found in dry-run or
 * blocked, 3 database identity or wallet-row floor mismatch, 1 run
 * failed. Idempotent: re-run after success reports zero fail-both.
 * Never run against production without operator approval; this does not
 * re-enable any watcher, gate, engine, or trading.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  decryptBsvWalletKey,
  encryptBsvWalletKey,
  privateKeyMatchesBsvAddress,
} from "../src/lib/bsvWalletCrypto.mjs";
import {
  expectedIdentityFromArguments,
  getOperatorArgumentValue,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
  requireMinimumWalletRows,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-quarantine-undecryptable-bsv";
export const QUARANTINE_REASON = "undecryptable-both-secrets";

export function quarantineExitCode(report) {
  if (report.status === "database_identity_mismatch"
    || report.status === "wallet_row_sanity_floor_failed") return 3;
  if (report.status === "clean" || report.status === "quarantined") return 0;
  return 2;
}

function verifiesUnder(row, secret) {
  try {
    return privateKeyMatchesBsvAddress(
      decryptBsvWalletKey(row.encrypted_key, secret),
      row.bsv_address,
    );
  } catch {
    return false;
  }
}

/** Pure classification; rows are never printed, only counted. */
export function classifyBsvWalletRows(rows, currentSecret, nextSecret) {
  const verifiedCurrent = [];
  const verifiedNextOnly = [];
  const failBoth = [];
  for (const row of rows ?? []) {
    if (verifiesUnder(row, currentSecret)) verifiedCurrent.push(row);
    else if (verifiesUnder(row, nextSecret)) verifiedNextOnly.push(row);
    else failBoth.push(row);
  }
  const seenBsv = new Set();
  const seenEvm = new Set();
  let duplicateRows = 0;
  for (const row of rows ?? []) {
    const bsv = String(row.bsv_address ?? "");
    const evm = String(row.evm_address ?? "").toLowerCase();
    if ((bsv && seenBsv.has(bsv)) || (evm && seenEvm.has(evm))) duplicateRows++;
    seenBsv.add(bsv);
    seenEvm.add(evm);
  }
  return { verifiedCurrent, verifiedNextOnly, failBoth, duplicateRows };
}

async function loadReferences(client, failBoth) {
  if (failBoth.length === 0) return { creditedReferences: 0, pendingReferences: 0 };
  const { rows: [presence] } = await client.query(
    `SELECT to_regclass('bsv_deposits_credited') AS credited,
            to_regclass('bsv_pending_deposits') AS pending`,
  );
  const addresses = failBoth.map((row) => row.bsv_address);
  const owners = failBoth.map((row) => String(row.evm_address ?? "").toLowerCase());
  let creditedReferences = 0;
  let pendingReferences = 0;
  if (presence?.credited) {
    const { rows: [row] } = await client.query(
      `SELECT COUNT(*)::int AS c FROM bsv_deposits_credited
       WHERE bsv_address = ANY($1) OR lower(user_wallet) = ANY($2)`,
      [addresses, owners],
    );
    creditedReferences = Number(row?.c ?? 0);
  }
  if (presence?.pending) {
    const { rows: [row] } = await client.query(
      `SELECT COUNT(*)::int AS c FROM bsv_pending_deposits
       WHERE bsv_address = ANY($1) OR lower(user_wallet) = ANY($2)`,
      [addresses, owners],
    );
    pendingReferences = Number(row?.c ?? 0);
  }
  return { creditedReferences, pendingReferences };
}

export async function quarantineUndecryptableBsvWallets({
  pool,
  confirmed = false,
  expectedIdentity,
  minimumWalletRows,
  expectedFailBoth = null,
  currentSecret,
  nextSecret,
}) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const current = typeof currentSecret === "string" ? currentSecret.trim() : "";
  const next = typeof nextSecret === "string" ? nextSecret.trim() : "";
  if (!current || !next) {
    throw new Error("BSV_WALLET_SECRET and BSV_WALLET_SECRET_NEXT are both required.");
  }
  if (current === next) {
    throw new Error("BSV_WALLET_SECRET_NEXT must differ from BSV_WALLET_SECRET.");
  }
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  const floor = requireMinimumWalletRows(minimumWalletRows);
  if (confirmed && (!Number.isSafeInteger(expectedFailBoth) || expectedFailBoth < 0)) {
    throw new Error("--expected-fail-both must be the exact dry-run count for a confirmed run.");
  }
  const client = await pool.connect();
  try {
    await client.query(
      confirmed ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const { matches } = await readBsvDatabaseIdentity(client, expected);
    if (!matches) {
      await client.query("ROLLBACK");
      return {
        status: "database_identity_mismatch",
        dryRun: !confirmed,
        identityMatches: false,
        walletRowFloorPassed: false,
        minimumWalletRows: floor,
      };
    }
    if (confirmed) {
      await client.query("LOCK TABLE internal_bsv_wallets IN EXCLUSIVE MODE");
    }
    const { rows } = await client.query(
      "SELECT evm_address, bsv_address, encrypted_key FROM internal_bsv_wallets",
    );
    const classified = classifyBsvWalletRows(rows, current, next);
    const references = await loadReferences(client, classified.failBoth);
    const walletRowFloorPassed = rows.length >= floor;
    const blocked = {
      duplicateRows: classified.duplicateRows,
      creditedReferences: references.creditedReferences,
      pendingReferences: references.pendingReferences,
    };
    const blockedTotal = blocked.duplicateRows
      + blocked.creditedReferences + blocked.pendingReferences;
    const report = {
      dryRun: !confirmed,
      identityMatches: true,
      walletRowFloorPassed,
      minimumWalletRows: floor,
      walletRows: rows.length,
      verifiedCurrent: classified.verifiedCurrent.length,
      verifiedNextOnly: classified.verifiedNextOnly.length,
      failBoth: classified.failBoth.length,
      blocked,
      quarantinedRows: 0,
      reencryptedRows: 0,
    };
    if (!walletRowFloorPassed) {
      await client.query("ROLLBACK");
      return { ...report, status: "wallet_row_sanity_floor_failed" };
    }
    if (!confirmed) {
      await client.query("COMMIT");
      return {
        ...report,
        status: report.failBoth === 0 && blockedTotal === 0
          ? "clean"
          : blockedTotal > 0 ? "blocked" : "fail_both_found",
      };
    }
    if (blockedTotal > 0) {
      await client.query("ROLLBACK");
      return { ...report, status: "blocked" };
    }
    if (report.failBoth !== expectedFailBoth) {
      await client.query("ROLLBACK");
      return { ...report, status: "expected_count_mismatch", expectedFailBoth };
    }
    if (report.failBoth === 0 && classified.verifiedNextOnly.length === 0
      && classified.verifiedCurrent.length === 0) {
      await client.query("COMMIT");
      return { ...report, status: "clean" };
    }
    await client.query(
      `CREATE TABLE IF NOT EXISTS operator_quarantined_rows (
         id BIGSERIAL PRIMARY KEY,
         source_table TEXT NOT NULL,
         source_key TEXT NOT NULL,
         reason TEXT NOT NULL,
         row_snapshot JSONB NOT NULL,
         quarantined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         UNIQUE (source_table, source_key)
       )`,
    );
    let quarantined = 0;
    for (const row of classified.failBoth) {
      const archived = await client.query(
        `INSERT INTO operator_quarantined_rows (source_table, source_key, reason, row_snapshot)
         SELECT $1, $2, $3, to_jsonb(t) FROM internal_bsv_wallets t
         WHERE evm_address = $4 AND bsv_address = $5 AND encrypted_key = $6
         RETURNING id`,
        ["internal_bsv_wallets", row.evm_address, QUARANTINE_REASON,
          row.evm_address, row.bsv_address, row.encrypted_key],
      );
      if (archived.rows.length !== 1) {
        throw new Error("Refusing quarantine: a row changed before it could be archived; rolled back.");
      }
      const deleted = await client.query(
        `DELETE FROM internal_bsv_wallets
         WHERE evm_address = $1 AND bsv_address = $2 AND encrypted_key = $3`,
        [row.evm_address, row.bsv_address, row.encrypted_key],
      );
      if (deleted.rowCount !== 1) {
        throw new Error("Refusing quarantine: a row changed before it could be removed; rolled back.");
      }
      quarantined++;
    }
    // Re-encrypt every surviving row under the staged secret (versioned
    // format), whichever secret it verified under, so promoting
    // BSV_WALLET_SECRET_NEXT to current leaves no legacy ciphertext.
    let reencrypted = 0;
    for (const row of [...classified.verifiedCurrent, ...classified.verifiedNextOnly]) {
      const secret = verifiesUnder(row, next) ? next : current;
      const privateKeyHex = decryptBsvWalletKey(row.encrypted_key, secret);
      const encryptedKey = encryptBsvWalletKey(privateKeyHex, next);
      if (!verifiesUnder({ ...row, encrypted_key: encryptedKey }, next)) {
        throw new Error("Refusing quarantine: a re-encrypted row failed verification; rolled back.");
      }
      const updated = await client.query(
        `UPDATE internal_bsv_wallets SET encrypted_key = $1
         WHERE evm_address = $2 AND bsv_address = $3 AND encrypted_key = $4`,
        [encryptedKey, row.evm_address, row.bsv_address, row.encrypted_key],
      );
      if (updated.rowCount !== 1) {
        throw new Error("Refusing quarantine: a row changed before re-encryption; rolled back.");
      }
      reencrypted++;
    }
    const { rows: remaining } = await client.query(
      "SELECT evm_address, bsv_address, encrypted_key FROM internal_bsv_wallets",
    );
    const post = classifyBsvWalletRows(remaining, next, next);
    if (remaining.length !== rows.length - quarantined
      || post.verifiedCurrent.length !== remaining.length) {
      throw new Error("Refusing quarantine: post-condition failed; rolled back.");
    }
    await client.query("COMMIT");
    return {
      ...report,
      status: quarantined === 0 && reencrypted === 0 ? "clean" : "quarantined",
      quarantinedRows: quarantined,
      reencryptedRows: reencrypted,
      remainingRows: remaining.length,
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
  const expectedIdentity = expectedIdentityFromArguments(process.argv);
  const minimumWalletRows = requireMinimumWalletRows(
    Number(getOperatorArgumentValue(process.argv, "--minimum-wallet-rows")),
  );
  const expectedRaw = getOperatorArgumentValue(process.argv, "--expected-fail-both");
  const expectedFailBoth = expectedRaw === undefined ? null : Number(expectedRaw);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await quarantineUndecryptableBsvWallets({
      pool,
      confirmed,
      expectedIdentity,
      minimumWalletRows,
      expectedFailBoth,
      currentSecret: process.env.BSV_WALLET_SECRET,
      nextSecret: process.env.BSV_WALLET_SECRET_NEXT,
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = quarantineExitCode(report);
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "";
    console.error(
      /required|must be|must differ/.test(message)
        ? message
        : "Quarantine run failed; nothing was confirmed written. "
          + "Check database identity flags, connectivity, and required tables.",
    );
    process.exitCode = 1;
  });
}
