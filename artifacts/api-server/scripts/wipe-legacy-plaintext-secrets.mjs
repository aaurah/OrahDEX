#!/usr/bin/env node
/**
 * Operator wipe: legacy plaintext HTLC/intent secrets (re-audit 17, R17-2).
 *
 * `htlc_locks.secret`/`redeem_script` and
 * `bsv_intent_sessions.secret`/`redeem_script` are plaintext spend material.
 * Their writers are hard-disabled (bridge create 503s unconditionally;
 * BSV_HTLC_INTENTS_ENABLED=false in routes/bsvIntent.ts and routes/swaps.ts),
 * but legacy rows retain the plaintext indefinitely and sit outside C-1 key
 * rotation. This script inventories them counts-only and, on explicit
 * operator confirmation, wipes the two columns to '' (both columns are
 * NOT NULL in the schema, so NULL is not available) for terminal rows.
 *
 * Dry-run by default: read-only transaction, counts only. Secret/redeem
 * values are never selected — presence is tested with length checks in SQL.
 * Writes require --confirm-plaintext-secret-wipe, the exact expected
 * database identity, and --expected-total with the exact dry-run total of
 * plaintext-bearing rows across both tables. Non-terminal (active) rows
 * bearing plaintext BLOCK a confirmed wipe: their secret may still be the
 * only claim path for a funded lock. Wiping them too requires the explicit
 * --include-active flag plus --expected-active with the exact dry-run
 * active count. An absent table is reported (tableAbsent) and also blocks
 * a confirmed wipe unless --acknowledge-absent-tables is passed — dropped
 * or renamed is not the same as never-created. One transaction, tables
 * locked against concurrent writes; any mismatch rolls everything back.
 * Idempotent: a rerun after a successful wipe reports total=0.
 *
 * Do not run against production without operator approval. Wiping an
 * active funded lock's secret is irreversible — inventory funded locks
 * (fundedPlaintext count) and settle/refund them first.
 *
 * Re-audit 18 (R18-2): a funded row in a refund-pending terminal status
 * (expired/cancelled) may still need its redeem_script as the only refund
 * material, so a confirmed wipe BLOCKS on fundedRefundablePlaintext > 0.
 * The operator must settle/refund those locks first (status moves on /
 * funding cleared), or attest settled/zero balance with
 * --acknowledge-funded-terminal plus --expected-funded-terminal with the
 * exact dry-run count. Funded active rows under --include-active block
 * the same way. Complete/claimed rows are settled by definition and do
 * not block.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  getOperatorArgumentValue,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-plaintext-secret-wipe";
export const INCLUDE_ACTIVE_FLAG = "--include-active";
export const ACKNOWLEDGE_ABSENT_FLAG = "--acknowledge-absent-tables";
export const ACKNOWLEDGE_FUNDED_FLAG = "--acknowledge-funded-terminal";

// Terminal statuses per lib/db/src/schema/bridge.ts and
// lib/db/src/schema/bsvIntentSessions.ts. Any other status — including an
// unrecognised one — is treated as active (fail closed). A non-terminal
// intent past expires_at still counts as active: transition its status
// through the normal lifecycle first, then wipe.
export const PLAINTEXT_SECRET_TABLES = [
  {
    table: "htlc_locks",
    terminalStatuses: ["complete", "refunded", "expired"],
    // Funded + expired = refund may still be owed; redeem_script is the
    // only refund material. Complete/refunded are settled.
    refundableStatuses: ["expired"],
  },
  {
    table: "bsv_intent_sessions",
    terminalStatuses: ["CLAIMED", "EXPIRED", "REFUNDED", "CANCELLED"],
    refundableStatuses: ["EXPIRED", "CANCELLED"],
  },
];

const BEARS_PLAINTEXT =
  "(length(coalesce(secret, '')) > 0 OR length(coalesce(redeem_script, '')) > 0)";

function countsSql(table) {
  // $1 = terminal statuses, $2 = refundable (funded-block) statuses
  return `SELECT
      count(*)::int AS total_rows,
      count(*) FILTER (WHERE length(coalesce(secret, '')) > 0)::int AS secret_rows,
      count(*) FILTER (WHERE length(coalesce(redeem_script, '')) > 0)::int AS redeem_rows,
      count(*) FILTER (WHERE ${BEARS_PLAINTEXT})::int AS plaintext_rows,
      count(*) FILTER (WHERE ${BEARS_PLAINTEXT} AND status = ANY($1))::int AS terminal_plaintext,
      count(*) FILTER (WHERE ${BEARS_PLAINTEXT} AND NOT (status = ANY($1)))::int AS active_plaintext,
      count(*) FILTER (WHERE ${BEARS_PLAINTEXT} AND funding_txid IS NOT NULL)::int AS funded_plaintext,
      count(*) FILTER (WHERE ${BEARS_PLAINTEXT} AND funding_txid IS NOT NULL AND status = ANY($2))::int AS funded_refundable_plaintext,
      count(*) FILTER (WHERE ${BEARS_PLAINTEXT} AND funding_txid IS NOT NULL AND NOT (status = ANY($1)))::int AS funded_active_plaintext
    FROM ${table}`;
}

export function formatWipeReport(report) {
  const lines = report.tables.map((t) =>
    `table=${t.table} tableAbsent=${t.tableAbsent} totalRows=${t.totalRows} `
    + `secretRows=${t.secretRows} redeemRows=${t.redeemRows} `
    + `plaintextRows=${t.plaintextRows} terminalPlaintext=${t.terminalPlaintext} `
    + `activePlaintext=${t.activePlaintext} fundedPlaintext=${t.fundedPlaintext} `
    + `fundedRefundablePlaintext=${t.fundedRefundablePlaintext} fundedActivePlaintext=${t.fundedActivePlaintext} `
    + `wiped=${t.wiped}`);
  lines.push(
    `dryRun=${report.dryRun} committed=${report.committed} total=${report.total} `
    + `terminalPlaintext=${report.terminalPlaintext} activePlaintext=${report.activePlaintext} `
    + `fundedPlaintext=${report.fundedPlaintext} fundedRefundablePlaintext=${report.fundedRefundablePlaintext} `
    + `fundedActivePlaintext=${report.fundedActivePlaintext} fundedBlocked=${report.fundedBlocked} `
    + `expectedFundedMismatch=${report.expectedFundedMismatch} wouldWipe=${report.wouldWipe} `
    + `wiped=${report.wiped} expectedTotalMismatch=${report.expectedTotalMismatch} `
    + `expectedActiveMismatch=${report.expectedActiveMismatch} `
    + `activeBlocked=${report.activeBlocked} absentBlocked=${report.absentBlocked} `
    + `conflicts=${report.conflicts}`,
  );
  return lines.join("\n");
}

export async function wipeLegacyPlaintextSecrets({
  pool,
  confirmed = false,
  expectedTotal,
  includeActive = false,
  expectedActive,
  acknowledgeAbsentTables = false,
  acknowledgeFundedTerminal = false,
  expectedFundedTerminal,
  expectedIdentity,
}) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if (confirmed && (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0)) {
    throw new Error("An exact --expected-total from the dry-run is required for a confirmed wipe.");
  }
  if (includeActive && (!Number.isSafeInteger(expectedActive) || expectedActive < 0)) {
    throw new Error("--include-active requires --expected-active with the exact dry-run active count.");
  }
  if (!includeActive && expectedActive !== undefined) {
    throw new Error("--expected-active is only valid together with --include-active.");
  }
  if (acknowledgeFundedTerminal && (!Number.isSafeInteger(expectedFundedTerminal) || expectedFundedTerminal < 0)) {
    throw new Error("--acknowledge-funded-terminal requires --expected-funded-terminal with the exact dry-run funded count.");
  }
  if (!acknowledgeFundedTerminal && expectedFundedTerminal !== undefined) {
    throw new Error("--expected-funded-terminal is only valid together with --acknowledge-funded-terminal.");
  }
  // Identity is mandatory for a confirmed wipe and verified on a dry-run
  // whenever the operator supplies it, so a dry-run cannot false-clean
  // against the wrong database.
  const expected = confirmed || expectedIdentity
    ? requireExpectedBsvDatabaseIdentity(expectedIdentity)
    : null;
  const client = await pool.connect();
  const report = {
    dryRun: !confirmed,
    committed: false,
    tables: [],
    total: 0,
    terminalPlaintext: 0,
    activePlaintext: 0,
    fundedPlaintext: 0,
    fundedRefundablePlaintext: 0,
    fundedActivePlaintext: 0,
    fundedBlocked: 0,
    expectedFundedMismatch: 0,
    wouldWipe: 0,
    wiped: 0,
    expectedTotalMismatch: 0,
    expectedActiveMismatch: 0,
    activeBlocked: 0,
    absentBlocked: 0,
    conflicts: 0,
  };
  let inTransaction = false;
  try {
    await client.query(confirmed ? "BEGIN" : "BEGIN READ ONLY");
    inTransaction = true;
    if (expected) {
      const { matches } = await readBsvDatabaseIdentity(client, expected);
      if (!matches) {
        throw new Error("Refusing wipe: database identity does not match the expected database, schema, server, and user.");
      }
    }
    // Check existence first: a 42P01 inside the transaction would abort it.
    const present = new Map();
    for (const { table } of PLAINTEXT_SECRET_TABLES) {
      const check = await client.query("SELECT to_regclass($1) AS reg", [table]);
      present.set(table, Boolean(check.rows[0]?.reg));
    }
    if (confirmed) {
      // Hold off concurrent writers/inserts for the whole wipe so the
      // counts verified below are the counts wiped.
      for (const { table } of PLAINTEXT_SECRET_TABLES) {
        if (present.get(table)) {
          await client.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`);
        }
      }
    }
    for (const { table, terminalStatuses, refundableStatuses } of PLAINTEXT_SECRET_TABLES) {
      const entry = {
        table,
        tableAbsent: !present.get(table),
        totalRows: 0,
        secretRows: 0,
        redeemRows: 0,
        plaintextRows: 0,
        terminalPlaintext: 0,
        activePlaintext: 0,
        fundedPlaintext: 0,
        fundedRefundablePlaintext: 0,
        fundedActivePlaintext: 0,
        wiped: 0,
      };
      if (present.get(table)) {
        const { rows } = await client.query(countsSql(table), [terminalStatuses, refundableStatuses]);
        const row = rows[0] ?? {};
        entry.totalRows = Number(row.total_rows ?? 0);
        entry.secretRows = Number(row.secret_rows ?? 0);
        entry.redeemRows = Number(row.redeem_rows ?? 0);
        entry.plaintextRows = Number(row.plaintext_rows ?? 0);
        entry.terminalPlaintext = Number(row.terminal_plaintext ?? 0);
        entry.activePlaintext = Number(row.active_plaintext ?? 0);
        entry.fundedPlaintext = Number(row.funded_plaintext ?? 0);
        entry.fundedRefundablePlaintext = Number(row.funded_refundable_plaintext ?? 0);
        entry.fundedActivePlaintext = Number(row.funded_active_plaintext ?? 0);
      }
      report.tables.push(entry);
      report.total += entry.plaintextRows;
      report.terminalPlaintext += entry.terminalPlaintext;
      report.activePlaintext += entry.activePlaintext;
      report.fundedPlaintext += entry.fundedPlaintext;
      report.fundedRefundablePlaintext += entry.fundedRefundablePlaintext;
      report.fundedActivePlaintext += entry.fundedActivePlaintext;
    }
    report.wouldWipe = includeActive ? report.total : report.terminalPlaintext;
    if (confirmed && report.total !== expectedTotal) report.expectedTotalMismatch++;
    if (includeActive && report.activePlaintext !== expectedActive) {
      report.expectedActiveMismatch++;
    }
    if (!includeActive && report.activePlaintext > 0) report.activeBlocked++;
    if (!acknowledgeAbsentTables && report.tables.some((t) => t.tableAbsent)) {
      report.absentBlocked++;
    }
    // R18-2: funded refund-pending terminal rows (and funded active rows
    // when wiping active) block unless the operator attests settled/zero
    // with the exact dry-run funded count.
    const fundedAtRisk = report.fundedRefundablePlaintext
      + (includeActive ? report.fundedActivePlaintext : 0);
    if (acknowledgeFundedTerminal && fundedAtRisk !== expectedFundedTerminal) {
      report.expectedFundedMismatch++;
    }
    if (!acknowledgeFundedTerminal && fundedAtRisk > 0) report.fundedBlocked++;
    const blocked = report.expectedTotalMismatch + report.expectedActiveMismatch
      + report.activeBlocked + report.absentBlocked
      + report.fundedBlocked + report.expectedFundedMismatch;
    if (!confirmed) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return report;
    }
    if (blocked > 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return report;
    }
    for (const { table, terminalStatuses } of PLAINTEXT_SECRET_TABLES) {
      const entry = report.tables.find((t) => t.table === table);
      if (entry.tableAbsent) continue;
      const expectedWiped = includeActive ? entry.plaintextRows : entry.terminalPlaintext;
      const { rowCount } = includeActive
        ? await client.query(
          `UPDATE ${table} SET secret = '', redeem_script = '' WHERE ${BEARS_PLAINTEXT}`,
        )
        : await client.query(
          `UPDATE ${table} SET secret = '', redeem_script = '' `
          + `WHERE ${BEARS_PLAINTEXT} AND status = ANY($1)`,
          [terminalStatuses],
        );
      if (rowCount === expectedWiped) {
        entry.wiped = rowCount;
        report.wiped += rowCount;
      } else {
        report.conflicts++;
      }
    }
    if (report.conflicts > 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      report.wiped = 0;
      for (const entry of report.tables) entry.wiped = 0;
      return report;
    }
    await client.query("COMMIT");
    inTransaction = false;
    report.committed = true;
    return report;
  } catch (err) {
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function parseCountArgument(argv, name) {
  const raw = getOperatorArgumentValue(argv, name);
  if (raw === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error(`${name} must be a non-negative integer from the dry-run.`);
  }
  return Number(raw);
}

export async function runWipeCli({
  argv = process.argv.slice(2),
  env = process.env,
  createPool,
} = {}) {
  const confirmed = argv.includes(CONFIRMATION_FLAG);
  const includeActive = argv.includes(INCLUDE_ACTIVE_FLAG);
  const expectedTotal = parseCountArgument(argv, "--expected-total");
  const expectedActive = parseCountArgument(argv, "--expected-active");
  const expectedFundedTerminal = parseCountArgument(argv, "--expected-funded-terminal");
  if (confirmed && expectedTotal === undefined) {
    throw new Error("Pass --expected-total with the exact dry-run total for a confirmed wipe.");
  }
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  if (typeof createPool !== "function") throw new Error("A PostgreSQL pool factory is required.");
  const identityArgs = {
    databaseName: getOperatorArgumentValue(argv, "--expected-database-name"),
    schemaName: getOperatorArgumentValue(argv, "--expected-schema-name"),
    serverAddress: getOperatorArgumentValue(argv, "--expected-server-address"),
    serverPort: Number(getOperatorArgumentValue(argv, "--expected-server-port")),
    databaseUser: getOperatorArgumentValue(argv, "--expected-database-user"),
  };
  const identitySupplied = Object.values(identityArgs).some(
    (value) => value !== undefined && value !== "" && !Number.isNaN(value),
  );
  const pool = createPool({ connectionString: env.DATABASE_URL });
  try {
    const report = await wipeLegacyPlaintextSecrets({
      pool,
      confirmed,
      expectedTotal,
      includeActive,
      expectedActive,
      acknowledgeAbsentTables: argv.includes(ACKNOWLEDGE_ABSENT_FLAG),
      acknowledgeFundedTerminal: argv.includes(ACKNOWLEDGE_FUNDED_FLAG),
      expectedFundedTerminal,
      expectedIdentity: confirmed || identitySupplied ? identityArgs : undefined,
    });
    console.log(formatWipeReport(report));
    if (
      report.expectedTotalMismatch > 0 || report.expectedActiveMismatch > 0
      || report.fundedBlocked > 0 || report.expectedFundedMismatch > 0
      || report.conflicts > 0
      || (confirmed && !report.committed)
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
  // Lazy import so importing this module (tests, fake pools) does not
  // require the pg driver to be installed.
  import("./postgresPool.mjs")
    .then(({ createOperatorPgPool }) => runWipeCli({
      createPool: ({ connectionString }) => createOperatorPgPool(connectionString),
    }))
    .catch((error) => {
    // Sanitised: never echo raw driver errors, which can embed row values.
    console.error(error instanceof Error ? error.message : "Plaintext secret wipe failed.");
    process.exitCode = 1;
  });
}
