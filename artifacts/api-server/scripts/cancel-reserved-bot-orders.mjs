/**
 * Operator tool: cancel legacy active orders owned by reserved bot/treasury
 * identities (BOT_LIQUIDITY_ENGINE, BOT_ARB_ENGINE, EXCHANGE_TREASURY).
 *
 * Production inventory 2026-12-20: 79,740 open reserved orders, zero reserved
 * balances — unbacked legacy liquidity that must not match real users.
 *
 * Dry-run by default, in a READ ONLY transaction, counts only. Writes require
 * --confirm-cancel-reserved-bot-orders AND --expected-active-orders <n>
 * exactly matching the count seen in the dry-run, so scope drift between
 * review and execution fails closed. Both modes require the five
 * --expected-* database identity flags and a --minimum-wallet-rows sanity
 * floor, mirroring quarantine-duplicate-rows.mjs.
 *
 * Fail closed on ambiguity: if ANY active reserved order has a non-zero
 * filled_quantity, a matched_order_id, or a txid, a confirmed run writes
 * nothing (single transaction, rolled back) — those need manual
 * reconciliation, not bulk cancellation. recovery_quarantined orders are
 * reported but never touched (they need on-chain cancellation proof).
 * No balances are credited or debited; rows are kept, status -> cancelled,
 * with an audit row per order in operator_bot_order_cancellations.
 *
 * Exit codes: 0 clean / cancelled, 2 active orders found in dry-run or
 * blocked groups present, 3 database identity or wallet-row floor mismatch,
 * 1 run failed. Idempotent: re-run after success reports zero active.
 * Never run against production without operator approval; this does not
 * re-enable any watcher, gate, engine, or trading.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  expectedIdentityFromArguments,
  getOperatorArgumentValue,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
  requireMinimumWalletRows,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-cancel-reserved-bot-orders";
export const RESERVED_IDENTITIES = [
  "BOT_LIQUIDITY_ENGINE",
  "BOT_ARB_ENGINE",
  "EXCHANGE_TREASURY",
];
export const ACTIVE_STATUSES = ["open", "partial", "pending", "processing", "settlement_pending"];

const IDENTITY_SQL = RESERVED_IDENTITIES.map((_, i) => `$${i + 1}`).join(", ");
const STATUS_SQL = ACTIVE_STATUSES.map((_, i) => `$${RESERVED_IDENTITIES.length + i + 1}`).join(", ");
const PARAMS = [...RESERVED_IDENTITIES, ...ACTIVE_STATUSES];
const ACTIVE_WHERE = `UPPER(wallet_address) IN (${IDENTITY_SQL}) AND status IN (${STATUS_SQL})`;

export function cancelExitCode(report) {
  if (report.status === "database_identity_mismatch"
    || report.status === "wallet_row_sanity_floor_failed") return 3;
  if (report.status === "clean" || report.status === "cancelled") return 0;
  return 2;
}

async function inventory(client) {
  const { rows: byIdentityStatus } = await client.query(
    `SELECT UPPER(wallet_address) AS identity, status, COUNT(*)::int AS orders
     FROM orders WHERE ${ACTIVE_WHERE}
     GROUP BY 1, 2 ORDER BY 1, 2`,
    PARAMS,
  );
  const { rows: [blocked] } = await client.query(
    `SELECT
       COUNT(*) FILTER (WHERE COALESCE(filled_quantity, 0) <> 0)::int AS with_fills,
       COUNT(*) FILTER (WHERE matched_order_id IS NOT NULL AND matched_order_id <> '')::int AS with_match,
       COUNT(*) FILTER (WHERE txid IS NOT NULL AND txid <> '')::int AS with_txid
     FROM orders WHERE ${ACTIVE_WHERE}`,
    PARAMS,
  );
  const { rows: [quarantined] } = await client.query(
    `SELECT COUNT(*)::int AS orders FROM orders
     WHERE UPPER(wallet_address) IN (${IDENTITY_SQL}) AND status = 'recovery_quarantined'`,
    RESERVED_IDENTITIES,
  );
  const { rows: [wallets] } = await client.query(
    "SELECT COUNT(*)::int AS rows FROM internal_bsv_wallets",
  );
  const activeOrders = byIdentityStatus.reduce((sum, row) => sum + Number(row.orders), 0);
  return {
    activeOrders,
    byIdentityStatus: byIdentityStatus.map((row) => ({
      identity: row.identity, status: row.status, orders: Number(row.orders),
    })),
    blocked: {
      withFills: Number(blocked?.with_fills ?? 0),
      withMatch: Number(blocked?.with_match ?? 0),
      withTxid: Number(blocked?.with_txid ?? 0),
    },
    recoveryQuarantinedOrders: Number(quarantined?.orders ?? 0),
    walletRows: Number(wallets?.rows ?? 0),
  };
}

export async function cancelReservedBotOrders({
  pool,
  confirmed = false,
  expectedIdentity,
  minimumWalletRows,
  expectedActiveOrders = null,
}) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  const floor = requireMinimumWalletRows(minimumWalletRows);
  if (confirmed && (!Number.isSafeInteger(expectedActiveOrders) || expectedActiveOrders < 0)) {
    throw new Error("--expected-active-orders must be the exact dry-run count for a confirmed run.");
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
      await client.query("LOCK TABLE orders IN EXCLUSIVE MODE");
    }
    const inv = await inventory(client);
    const walletRowFloorPassed = inv.walletRows >= floor;
    const blockedTotal = inv.blocked.withFills + inv.blocked.withMatch + inv.blocked.withTxid;
    const report = {
      dryRun: !confirmed,
      identityMatches: true,
      walletRowFloorPassed,
      minimumWalletRows: floor,
      activeOrders: inv.activeOrders,
      byIdentityStatus: inv.byIdentityStatus,
      blocked: inv.blocked,
      recoveryQuarantinedOrders: inv.recoveryQuarantinedOrders,
      cancelledOrders: 0,
    };
    if (!walletRowFloorPassed) {
      await client.query("ROLLBACK");
      return { ...report, status: "wallet_row_sanity_floor_failed" };
    }
    if (!confirmed) {
      await client.query("COMMIT");
      return {
        ...report,
        status: inv.activeOrders === 0 ? "clean" : blockedTotal > 0 ? "blocked" : "active_found",
      };
    }
    if (blockedTotal > 0) {
      await client.query("ROLLBACK");
      return { ...report, status: "blocked" };
    }
    if (inv.activeOrders !== expectedActiveOrders) {
      await client.query("ROLLBACK");
      return { ...report, status: "expected_count_mismatch", expectedActiveOrders };
    }
    if (inv.activeOrders === 0) {
      await client.query("COMMIT");
      return { ...report, status: "clean" };
    }
    await client.query(
      `CREATE TABLE IF NOT EXISTS operator_bot_order_cancellations (
         order_id TEXT PRIMARY KEY,
         identity TEXT NOT NULL,
         previous_status TEXT NOT NULL,
         cancelled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
    );
    const audited = await client.query(
      `INSERT INTO operator_bot_order_cancellations (order_id, identity, previous_status)
       SELECT id, UPPER(wallet_address), status FROM orders WHERE ${ACTIVE_WHERE}
       ON CONFLICT (order_id) DO NOTHING`,
      PARAMS,
    );
    if (audited.rowCount !== inv.activeOrders) {
      throw new Error("Refusing cancellation: audit rows already exist for active orders; rolled back.");
    }
    const updated = await client.query(
      `UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE ${ACTIVE_WHERE}`,
      PARAMS,
    );
    if (updated.rowCount !== inv.activeOrders) {
      throw new Error("Refusing cancellation: updated count differs from inventory; rolled back.");
    }
    const { rows: [remaining] } = await client.query(
      `SELECT COUNT(*)::int AS orders FROM orders WHERE ${ACTIVE_WHERE}`,
      PARAMS,
    );
    if (Number(remaining?.orders ?? -1) !== 0) {
      throw new Error("Refusing cancellation: active reserved orders remain; rolled back.");
    }
    await client.query("COMMIT");
    return { ...report, status: "cancelled", cancelledOrders: inv.activeOrders };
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
  const expectedRaw = getOperatorArgumentValue(process.argv, "--expected-active-orders");
  const expectedActiveOrders = expectedRaw === undefined ? null : Number(expectedRaw);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await cancelReservedBotOrders({
      pool, confirmed, expectedIdentity, minimumWalletRows, expectedActiveOrders,
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = cancelExitCode(report);
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "";
    console.error(
      /required|must be/.test(message)
        ? message
        : "Cancellation run failed; nothing was confirmed written. "
          + "Check database identity flags, connectivity, and required tables.",
    );
    process.exitCode = 1;
  });
}
