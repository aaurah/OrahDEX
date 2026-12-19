/**
 * privilegedLedgerMutation.ts — transactional execution for privileged
 * ledger mutations and seeded-aware debits (re-audit 15 Group A2).
 *
 * The balance change and its audit row are written on the SAME client
 * inside the caller's transaction: if the audit insert fails, the
 * caller rolls back and no money moved unaudited. Previously
 * mint-burn/ledger-adjust mutated first and audited afterwards on a
 * separate connection, and exchange mint/burn + balance-adjust wrote
 * no audit row at all.
 */

import { creditBalanceCanonical, type QueryClient } from "./canonicalCredit.js";
import { parseUnits, formatUnits } from "./money.js";
import { privilegedLedgerAuditNote } from "./privilegedLedgerPolicy.mjs";

const LEDGER_DECIMALS = 18;

export async function ensurePrivilegedLedgerAuditTable(client: QueryClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS mint_burn_log (
      id             SERIAL PRIMARY KEY,
      action         VARCHAR(4)  NOT NULL CHECK (action IN ('mint','burn')),
      asset          VARCHAR(20) NOT NULL,
      amount         NUMERIC(36,18) NOT NULL,
      wallet_address TEXT NOT NULL,
      note           TEXT,
      admin_ref      TEXT,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

export async function insertPrivilegedLedgerAudit(
  client: QueryClient,
  entry: {
    action: "mint" | "burn";
    asset: string;
    amount: string;
    walletAddress: string;
    route: string;
    reason: string;
    reference?: string | null;
    principal: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO mint_burn_log (action, asset, amount, wallet_address, note, admin_ref)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      entry.action,
      entry.asset,
      entry.amount,
      entry.walletAddress,
      privilegedLedgerAuditNote(entry),
      entry.principal,
    ],
  );
}

/**
 * Debit `available` on an existing transaction client, resolving the
 * single case-insensitive balance row (duplicates fail closed).
 * With `excludeSeeded`, the seeded (platform-owned, mock/demo)
 * portion of `available` is NOT debitable: only
 * max(available - seeded, 0) can leave — the same rule the regular
 * withdrawal path applies, now also for Lightning withdrawals.
 * Returns the withdrawable amount that was available before the debit.
 */
export async function debitAvailableCanonical(
  client: QueryClient,
  walletAddress: string,
  asset: string,
  amount: string,
  opts: { excludeSeeded?: boolean } = {},
): Promise<{ withdrawable: string }> {
  const amountRaw = parseUnits(amount, LEDGER_DECIMALS);
  if (amountRaw <= 0n) throw new Error("INSUFFICIENT_FUNDS:amount must be positive");
  const { rows } = await client.query(
    `SELECT available, seeded, wallet_address FROM user_balances
      WHERE LOWER(wallet_address) = LOWER($1) AND asset_symbol = $2
      FOR UPDATE`,
    [walletAddress, asset],
  );
  if (rows.length > 1) {
    throw new Error(
      `DUPLICATE_BALANCE_ROWS:${walletAddress}:${asset}: case-variant duplicate rows require operator quarantine before debiting`,
    );
  }
  const row = rows[0];
  const availableRaw = parseUnits(String(row?.available ?? "0"), LEDGER_DECIMALS);
  const seededRaw = opts.excludeSeeded
    ? parseUnits(String(row?.seeded ?? "0"), LEDGER_DECIMALS)
    : 0n;
  const withdrawableRaw = availableRaw > seededRaw ? availableRaw - seededRaw : 0n;
  if (!row || withdrawableRaw < amountRaw) {
    throw new Error(
      `INSUFFICIENT_FUNDS:${asset}:have ${formatUnits(withdrawableRaw, LEDGER_DECIMALS)}:need ${amount}`,
    );
  }
  await client.query(
    `UPDATE user_balances
        SET available = available - $1, updated_at = now()
      WHERE wallet_address = $2 AND asset_symbol = $3`,
    [amount, row.wallet_address, asset],
  );
  return { withdrawable: formatUnits(withdrawableRaw, LEDGER_DECIMALS) };
}

/**
 * Apply one privileged mint/burn plus its audit row on the caller's
 * transaction client. Caller owns BEGIN/COMMIT/ROLLBACK and must have
 * passed privilegedLedgerDecision first.
 */
export async function applyPrivilegedLedgerMutation(
  client: QueryClient,
  entry: {
    action: "mint" | "burn";
    asset: string;
    amount: string;
    walletAddress: string;
    route: string;
    reason: string;
    reference?: string | null;
    principal: string;
  },
): Promise<void> {
  await ensurePrivilegedLedgerAuditTable(client);
  if (entry.action === "mint") {
    await creditBalanceCanonical(client, entry.walletAddress, entry.asset, entry.amount);
  } else {
    await debitAvailableCanonical(client, entry.walletAddress, entry.asset, entry.amount);
  }
  await insertPrivilegedLedgerAudit(client, entry);
}
