#!/usr/bin/env node
/**
 * Re-encrypt one wallet/HTLC secret role using its CURRENT encryption key.
 *
 * Dry-run by default. A write requires --confirm-server-secret-reencryption
 * and a complete expected database identity. Rotation convention:
 * set the new key as CURRENT and the previous key as _NEXT, run this sweep,
 * verify all rows are current, then remove _NEXT. Never run against production
 * without explicit operator approval.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  expectedIdentityFromArguments,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";
import {
  SERVER_SECRET_ROTATION_ROLES,
  sweepServerSecretRole,
} from "../src/lib/serverSecretRotation.mjs";
import { createOperatorPgPool } from "./postgresPool.mjs";

export const CONFIRMATION_FLAG = "--confirm-server-secret-reencryption";
export const ROLE_FLAG = "--role";

function formatReport(report) {
  return [
    `role=${report.role}`,
    `dryRun=${report.dryRun}`,
    `committed=${report.committed}`,
    `total=${report.total}`,
    `current=${report.current}`,
    `previous=${report.previous}`,
    `legacyPlaintext=${report.legacyPlaintext}`,
    `legacyCiphertext=${report.legacyCiphertext}`,
    `absent=${report.absent}`,
    `tableAbsent=${report.tableAbsent}`,
    `expectedTotalMismatch=${report.expectedTotalMismatch}`,
    `unreadable=${report.unreadable}`,
    `invalid=${report.invalid}`,
    `identityMismatch=${report.identityMismatch}`,
    `conflicts=${report.conflicts}`,
    `wouldMigrate=${report.wouldMigrate}`,
    `migrated=${report.migrated}`,
  ].join(" ");
}

function roleFromArguments(argv) {
  const inline = argv.find((argument) => argument.startsWith(`${ROLE_FLAG}=`));
  const index = argv.indexOf(ROLE_FLAG);
  const role = inline?.slice(`${ROLE_FLAG}=`.length) ??
    (index >= 0 ? argv[index + 1] : undefined);
  if (!SERVER_SECRET_ROTATION_ROLES.includes(role)) {
    throw new Error(`Pass ${ROLE_FLAG} with one of: ${SERVER_SECRET_ROTATION_ROLES.join(", ")}.`);
  }
  return role;
}

export async function runServerSecretRotationCli({
  argv = process.argv.slice(2),
  env = process.env,
  createPool,
} = {}) {
  const role = roleFromArguments(argv);
  const confirmed = argv.includes(CONFIRMATION_FLAG);
  const totalIndex = argv.indexOf("--expected-total");
  const totalRaw = totalIndex >= 0 ? argv[totalIndex + 1] : undefined;
  const expectedTotal = totalRaw !== undefined && /^(0|[1-9]\d*)$/.test(totalRaw)
    ? Number(totalRaw)
    : undefined;
  if (confirmed && expectedTotal === undefined) {
    throw new Error("Pass --expected-total with the exact dry-run total for a confirmed sweep.");
  }
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  if (typeof createPool !== "function") throw new Error("A PostgreSQL pool factory is required.");
  const pool = createPool({ connectionString: env.DATABASE_URL });
  try {
    const report = await sweepServerSecretRole({
      pool,
      role,
      env,
      confirmed,
      expectedTotal,
      expectedIdentity: confirmed ? expectedIdentityFromArguments(argv) : undefined,
      readDatabaseIdentity: readBsvDatabaseIdentity,
      requireExpectedIdentity: requireExpectedBsvDatabaseIdentity,
    });
    console.log(formatReport(report));
    if (
      report.unreadable > 0 || report.invalid > 0 ||
      report.identityMismatch > 0 || report.conflicts > 0 ||
      report.expectedTotalMismatch > 0 ||
      (confirmed && !report.committed)
    ) {
      process.exitCode = 2;
    }
    return report;
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  runServerSecretRotationCli({ createPool: ({ connectionString }) =>
    createOperatorPgPool(connectionString) }).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
