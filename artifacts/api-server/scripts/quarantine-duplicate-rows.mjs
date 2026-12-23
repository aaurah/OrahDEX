/**
 * Operator tool (Tranche 3C, Gate 2): quarantine duplicate rows that block
 * the conditional unique indexes and deposit crediting:
 *   1. duplicate internal_bsv_wallets.bsv_address groups,
 *   2. duplicate lower(evm_deposit_addresses.deposit_address) groups,
 *   3. case-variant user_balances groups (lower(wallet_address), asset).
 *
 * Dry-run by default, in a READ ONLY transaction. Writes require
 * --confirm-quarantine-duplicates and --expected-groups with the exact
 * dry-run totalGroups count, so drift between dry-run and confirm cannot
 * quarantine unreviewed groups (re-audit 17, R17-7). Both modes require
 * the five --expected-* database identity flags and a
 * --minimum-wallet-rows sanity floor, mirroring
 * audit-bsv-wallet-integrity.mjs, so a run against the wrong (e.g. dev)
 * database fails closed instead of reporting false-clean.
 *
 * Absent optional/blocker tables are reported per table (tableAbsent) in
 * both modes; a confirmed run refuses while any of them is absent unless
 * the operator passes --acknowledge-absent-tables, because a
 * dropped/renamed reference table must not silently read as zero
 * references (R17-6). Present reference tables are locked EXCLUSIVE in
 * the confirmed transaction, closing the insert race.
 *
 * Nothing is destroyed: quarantined wallet/deposit/balance rows are copied
 * verbatim (to_jsonb snapshot, including the encrypted_key exactly as stored
 * in the source table) into operator_quarantined_rows before removal, so a
 * row can be restored by hand. Treat that table as secret-bearing, exactly
 * like the source tables; never export or print it. This script prints
 * counts and reason codes only — no addresses, amounts, secrets, key
 * material, or connection strings.
 *
 * Fail closed on ambiguity: a group is only actionable when the survivor is
 * provable. For BSV/EVM deposit groups that means exactly one row whose
 * stored key decrypts (BSV_WALLET_SECRET / EVM_WALLET_SECRET, current only)
 * to the duplicated address, a non-duplicated owner, and no credited /
 * pending / verified-deposit row attributing the address to another owner.
 * Balance groups merge losslessly (available/locked/seeded sums) into the
 * canonical lowercase EVM row; reserved identities, non-EVM wallets,
 * negative or malformed amounts, and seeded > available are blocked for
 * manual operator resolution. If ANY group is blocked, a confirmed run
 * writes nothing at all (single transaction, rolled back).
 *
 * Exit codes: 0 clean / quarantined, 2 duplicates remain (actionable in
 * dry-run, or blocked groups), absent tables unacknowledged, or
 * expected-groups mismatch, 3 database identity or wallet-row floor
 * mismatch, 1 run failed. Idempotent: a re-run after a successful
 * quarantine reports zero groups and writes nothing. Never run against
 * production without operator approval; this does not re-enable any
 * watcher, gate, or engine.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createDecipheriv, scryptSync } from "node:crypto";
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { verifyBsvWalletRecords } from "../src/lib/bsvWalletCrypto.mjs";
import {
  expectedIdentityFromArguments,
  getOperatorArgumentValue,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
  requireMinimumWalletRows,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-quarantine-duplicates";
export const ACKNOWLEDGE_ABSENT_TABLES_FLAG = "--acknowledge-absent-tables";

const RESERVED_IDENTITIES = new Set([
  "bot_liquidity_engine",
  "bot_arb_engine",
  "exchange_treasury",
]);
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^-?\d+(\.\d{1,18})?$/;

function lower(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

/** Decimal string -> BigInt scaled by 1e18, or null when malformed. */
export function parseScaledDecimal(value) {
  if (typeof value !== "string" || !DECIMAL.test(value.trim())) return null;
  const text = value.trim();
  const negative = text.startsWith("-");
  const [whole, fraction = ""] = (negative ? text.slice(1) : text).split(".");
  const scaled = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
  return negative ? -scaled : scaled;
}

export function formatScaledDecimal(scaled) {
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const whole = absolute / 10n ** 18n;
  const fraction = (absolute % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Positive proof that an evm_deposit_addresses row's stored key controls
 * `address`, mirroring verifyDepositKeyMatchesAddress in
 * src/lib/depositAddresses.ts (v2 salt:iv:tag:ciphertext, v1 legacy
 * iv:tag:ciphertext with the fixed salt). Returns a boolean only; the
 * decrypted key never leaves this function.
 */
export function verifyEvmDepositKey(encryptedKey, address, secret) {
  try {
    if (!EVM_ADDRESS.test(address ?? "") || typeof secret !== "string" || !secret.trim()) {
      return false;
    }
    if (typeof encryptedKey !== "string" || !encryptedKey) return false;
    const parts = encryptedKey.split(":");
    let key;
    let ivHex;
    let tagHex;
    let encHex;
    if (parts.length === 4) {
      const [saltHex, iv, tag, enc] = parts;
      key = scryptSync(secret.trim(), Buffer.from(saltHex, "hex"), 32);
      ivHex = iv; tagHex = tag; encHex = enc;
    } else if (parts.length === 3) {
      key = scryptSync(secret.trim(), "orahdex-deposit-addr-salt-v1", 32);
      [ivHex, tagHex, encHex] = parts;
    } else {
      return false;
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"), {
      authTagLength: 16,
    });
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const privateKey = Buffer.concat([
      decipher.update(Buffer.from(encHex, "hex")),
      decipher.final(),
    ]).toString("utf8").trim();
    const hex = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;
    const publicKey = secp.getPublicKey(Buffer.from(hex, "hex"), false);
    const derived = `0x${Buffer.from(keccak_256(publicKey.slice(1)).slice(-20)).toString("hex")}`;
    return derived === address.toLowerCase();
  } catch {
    return false;
  }
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const existing = groups.get(key) ?? [];
    existing.push(row);
    groups.set(key, existing);
  }
  return [...groups.values()].filter((rowsInGroup) => rowsInGroup.length > 1);
}

function ownerDuplicated(rows, ownerOf, survivor) {
  const owner = lower(ownerOf(survivor));
  return rows.filter((row) => lower(ownerOf(row)) === owner).length !== 1;
}

/**
 * Pure planner. Returns groups with internal row references (never printed);
 * use summarizeQuarantinePlan for the counts/reasons-only report.
 */
export function planQuarantine({
  bsvWallets = [],
  evmDepositAddresses = [],
  balanceRows = [],
  creditedBaselines = [],
  pendingDeposits = [],
  evmVerifiedDeposits = [],
  bsvSecret = "",
  evmSecret = "",
  balanceHasSeeded = false,
} = {}) {
  const groups = [];

  for (const rows of groupBy(bsvWallets, (row) =>
    typeof row.bsv_address === "string" && row.bsv_address !== "" ? row.bsv_address : null)) {
    const reasons = [];
    let survivor = null;
    if (!bsvSecret?.trim()) {
      reasons.push("bsv-secret-required");
    } else {
      const verified = rows.filter(
        (row) => row.encrypted_key !== "phantom-native"
          && verifyBsvWalletRecords([row], [bsvSecret]).verified === 1,
      );
      if (verified.length === 0) reasons.push("no-verified-survivor");
      else if (verified.length > 1) reasons.push("multiple-verified-survivors");
      else survivor = verified[0];
    }
    if (survivor) {
      if (ownerDuplicated(bsvWallets, (row) => row.evm_address, survivor)) {
        reasons.push("survivor-owner-duplicated");
      }
      const address = survivor.bsv_address;
      const owner = lower(survivor.evm_address);
      if (creditedBaselines.some(
        (row) => row.bsv_address === address && lower(row.user_wallet) !== owner,
      )) reasons.push("credited-baseline-owner-mismatch");
      if (pendingDeposits.some(
        (row) => row.bsv_address === address && lower(row.user_wallet) !== owner,
      )) reasons.push("pending-deposit-owner-mismatch");
    }
    groups.push({
      category: "bsvAddress",
      rows,
      survivor: reasons.length ? null : survivor,
      quarantineRows: reasons.length ? [] : rows.filter((row) => row !== survivor),
      reasons,
    });
  }

  for (const rows of groupBy(evmDepositAddresses, (row) =>
    typeof row.deposit_address === "string" && row.deposit_address !== ""
      ? lower(row.deposit_address)
      : null)) {
    const reasons = [];
    let survivor = null;
    if (!evmSecret?.trim()) {
      reasons.push("evm-secret-required");
    } else {
      const verified = rows.filter(
        (row) => verifyEvmDepositKey(row.encrypted_key, row.deposit_address, evmSecret),
      );
      if (verified.length === 0) reasons.push("no-verified-survivor");
      else if (verified.length > 1) reasons.push("multiple-verified-survivors");
      else survivor = verified[0];
    }
    if (survivor) {
      if (ownerDuplicated(evmDepositAddresses, (row) => row.user_wallet, survivor)) {
        reasons.push("survivor-owner-duplicated");
      }
      const address = lower(survivor.deposit_address);
      const owner = lower(survivor.user_wallet);
      if (evmVerifiedDeposits.some(
        (row) => lower(row.deposit_address) === address && lower(row.user_wallet) !== owner,
      )) reasons.push("verified-deposit-owner-mismatch");
    }
    groups.push({
      category: "evmDepositAddress",
      rows,
      survivor: reasons.length ? null : survivor,
      quarantineRows: reasons.length ? [] : rows.filter((row) => row !== survivor),
      reasons,
    });
  }

  for (const rows of groupBy(balanceRows, (row) =>
    typeof row.wallet_address === "string" && typeof row.asset_symbol === "string"
      ? `${lower(row.wallet_address)}\0${row.asset_symbol}`
      : null)) {
    const reasons = [];
    const wallet = rows[0].wallet_address;
    if (RESERVED_IDENTITIES.has(lower(wallet))) reasons.push("reserved-identity");
    else if (!rows.every((row) => EVM_ADDRESS.test(row.wallet_address ?? ""))) {
      reasons.push("non-evm-wallet");
    }
    let available = 0n;
    let locked = 0n;
    let seeded = 0n;
    for (const row of rows) {
      const parsedAvailable = parseScaledDecimal(String(row.available));
      const parsedLocked = parseScaledDecimal(String(row.locked));
      const parsedSeeded = balanceHasSeeded
        ? parseScaledDecimal(String(row.seeded ?? "0"))
        : 0n;
      if (parsedAvailable === null || parsedLocked === null || parsedSeeded === null) {
        if (!reasons.includes("invalid-amount")) reasons.push("invalid-amount");
        continue;
      }
      if (parsedAvailable < 0n || parsedLocked < 0n || parsedSeeded < 0n) {
        if (!reasons.includes("negative-amount")) reasons.push("negative-amount");
      }
      available += parsedAvailable;
      locked += parsedLocked;
      seeded += parsedSeeded;
    }
    if (!reasons.length && seeded > available) reasons.push("seeded-exceeds-available");
    // Survivor: the canonical lowercase row when present, else the lowest id
    // (renamed to canonical after the other rows are quarantined).
    const canonical = lower(wallet);
    const survivor = reasons.length
      ? null
      : rows.find((row) => row.wallet_address === canonical)
        ?? [...rows].sort((a, b) => Number(a.id) - Number(b.id))[0];
    groups.push({
      category: "caseVariantBalance",
      rows,
      survivor,
      quarantineRows: reasons.length ? [] : rows.filter((row) => row !== survivor),
      reasons,
      merge: reasons.length ? null : {
        canonicalWallet: canonical,
        available: formatScaledDecimal(available),
        locked: formatScaledDecimal(locked),
        seeded: formatScaledDecimal(seeded),
      },
    });
  }

  return { groups };
}

/** Counts and reason codes only — safe to paste to an operator channel. */
export function summarizeQuarantinePlan(plan, extra = {}) {
  const categories = {};
  for (const category of ["bsvAddress", "evmDepositAddress", "caseVariantBalance"]) {
    const inCategory = plan.groups.filter((group) => group.category === category);
    categories[category] = {
      groups: inCategory.length,
      rows: inCategory.reduce((sum, group) => sum + group.rows.length, 0),
      actionableGroups: inCategory.filter((group) => !group.reasons.length).length,
      blockedGroups: inCategory.filter((group) => group.reasons.length).length,
      rowsToQuarantine: inCategory.reduce(
        (sum, group) => sum + group.quarantineRows.length, 0,
      ),
    };
  }
  const reasons = {};
  for (const group of plan.groups) {
    for (const reason of group.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return {
    ...extra,
    categories,
    totalGroups: plan.groups.length,
    actionableGroups: plan.groups.filter((group) => !group.reasons.length).length,
    blockedGroups: plan.groups.filter((group) => group.reasons.length).length,
    rowsToQuarantine: plan.groups.reduce(
      (sum, group) => sum + group.quarantineRows.length, 0,
    ),
    reasons,
  };
}

export function quarantineExitCode(report) {
  if (!report || report.status === "database_identity_mismatch"
    || report.status === "wallet_row_sanity_floor_failed") return 3;
  if (report.status === "blocked" || report.status === "duplicates_found"
    || report.status === "absent_tables_not_acknowledged"
    || report.status === "expected_groups_mismatch") return 2;
  return 0;
}

const OPTIONAL_TABLES = ["evm_deposit_addresses", "bsv_deposits_credited", "bsv_pending_deposits", "evm_deposits_verified"];

async function loadState(client) {
  const { rows: [seededColumn] } = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'user_balances'
       AND column_name = 'seeded'`,
  );
  const balanceHasSeeded = Boolean(seededColumn);
  const { rows: [presence] } = await client.query(
    `SELECT to_regclass('evm_deposit_addresses') AS evm_deposit_addresses,
            to_regclass('bsv_deposits_credited') AS credited,
            to_regclass('bsv_pending_deposits') AS pending,
            to_regclass('evm_deposits_verified') AS evm_verified`,
  );
  const present = {
    evm_deposit_addresses: Boolean(presence?.evm_deposit_addresses),
    bsv_deposits_credited: Boolean(presence?.credited),
    bsv_pending_deposits: Boolean(presence?.pending),
    evm_deposits_verified: Boolean(presence?.evm_verified),
  };
  const bsvWallets = (await client.query(
    "SELECT evm_address, bsv_address, encrypted_key FROM internal_bsv_wallets",
  )).rows;
  // Production may not have runtime-created EVM deposit tables yet; absent
  // means zero rows (reported in optionalTablesPresent), not a failure.
  const evmDepositAddresses = present.evm_deposit_addresses
    ? (await client.query(
      "SELECT user_wallet, deposit_address, encrypted_key FROM evm_deposit_addresses",
    )).rows
    : [];
  const balanceRows = (await client.query(
    `SELECT id::text AS id, wallet_address, asset_symbol,
            available::text AS available, locked::text AS locked,
            ${balanceHasSeeded ? "seeded::text" : "NULL"} AS seeded
     FROM user_balances`,
  )).rows;
  const creditedBaselines = present.bsv_deposits_credited
    ? (await client.query("SELECT bsv_address, user_wallet FROM bsv_deposits_credited")).rows
    : [];
  const pendingDeposits = present.bsv_pending_deposits
    ? (await client.query("SELECT bsv_address, user_wallet, status FROM bsv_pending_deposits")).rows
    : [];
  const evmVerifiedDeposits = present.evm_deposits_verified
    ? (await client.query(
      "SELECT user_wallet, deposit_address FROM evm_deposits_verified WHERE deposit_address IS NOT NULL",
    )).rows
    : [];
  return {
    balanceHasSeeded,
    present,
    bsvWallets,
    evmDepositAddresses,
    balanceRows,
    creditedBaselines,
    pendingDeposits,
    evmVerifiedDeposits,
  };
}

async function archiveAndDelete(client, { sourceTable, sourceKey, reason, where, deleteParams }) {
  // `where(offset)` renders the same predicate with $n placeholders shifted
  // by offset: +3 inside the archive INSERT, +0 for the DELETE.
  const archived = await client.query(
    `INSERT INTO operator_quarantined_rows (source_table, source_key, reason, row_snapshot)
     SELECT $1, $2, $3, to_jsonb(t) FROM ${sourceTable} t WHERE ${where(3)}
     RETURNING id`,
    [sourceTable, sourceKey, reason, ...deleteParams],
  );
  if (archived.rows.length !== 1) {
    throw new Error("Refusing quarantine: a row changed before it could be archived; rolled back.");
  }
  const deleted = await client.query(
    `DELETE FROM ${sourceTable} WHERE ${where(0)}`,
    deleteParams,
  );
  if (deleted.rowCount !== 1) {
    throw new Error("Refusing quarantine: a row changed before it could be removed; rolled back.");
  }
}

async function applyPlan(client, plan, balanceHasSeeded, present = {}) {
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
  for (const group of plan.groups) {
    if (group.category === "bsvAddress") {
      for (const row of group.quarantineRows) {
        await archiveAndDelete(client, {
          sourceTable: "internal_bsv_wallets",
          sourceKey: row.evm_address,
          reason: "duplicate-bsv-address",
          where: (o) => `evm_address = $${o + 1} AND bsv_address = $${o + 2}`,
          deleteParams: [row.evm_address, row.bsv_address],
        });
        quarantined++;
      }
    } else if (group.category === "evmDepositAddress") {
      for (const row of group.quarantineRows) {
        await archiveAndDelete(client, {
          sourceTable: "evm_deposit_addresses",
          sourceKey: row.user_wallet,
          reason: "duplicate-evm-deposit-address",
          where: (o) => `user_wallet = $${o + 1} AND deposit_address = $${o + 2}`,
          deleteParams: [row.user_wallet, row.deposit_address],
        });
        quarantined++;
      }
    } else {
      for (const row of group.quarantineRows) {
        await archiveAndDelete(client, {
          sourceTable: "user_balances",
          sourceKey: String(row.id),
          reason: "case-variant-balance-merged",
          where: (o) => `id = $${o + 1}::bigint AND wallet_address = $${o + 2} AND asset_symbol = $${o + 3}`,
          deleteParams: [String(row.id), row.wallet_address, row.asset_symbol],
        });
        quarantined++;
      }
      const { merge, survivor } = group;
      const updated = balanceHasSeeded
        ? await client.query(
          `UPDATE user_balances
           SET wallet_address = $2, available = $3, locked = $4, seeded = $5, updated_at = now()
           WHERE id = $1::bigint`,
          [String(survivor.id), merge.canonicalWallet, merge.available, merge.locked, merge.seeded],
        )
        : await client.query(
          `UPDATE user_balances
           SET wallet_address = $2, available = $3, locked = $4, updated_at = now()
           WHERE id = $1::bigint`,
          [String(survivor.id), merge.canonicalWallet, merge.available, merge.locked],
        );
      if (updated.rowCount !== 1) {
        throw new Error("Refusing quarantine: balance survivor changed before merge; rolled back.");
      }
    }
  }
  // Post-condition inside the same transaction: no duplicate groups remain.
  const { rows: [remaining] } = await client.query(
    `SELECT
       (SELECT COUNT(*) FROM (SELECT bsv_address FROM internal_bsv_wallets
          WHERE bsv_address IS NOT NULL AND bsv_address <> ''
          GROUP BY bsv_address HAVING COUNT(*) > 1) d) AS bsv_groups,
       ${present.evm_deposit_addresses ? `(SELECT COUNT(*) FROM (SELECT LOWER(deposit_address) AS a FROM evm_deposit_addresses
          WHERE deposit_address IS NOT NULL AND deposit_address <> ''
          GROUP BY LOWER(deposit_address) HAVING COUNT(*) > 1) d)` : "0"} AS evm_groups,
       (SELECT COUNT(*) FROM (SELECT LOWER(wallet_address) AS a, asset_symbol FROM user_balances
          GROUP BY LOWER(wallet_address), asset_symbol HAVING COUNT(*) > 1) d) AS balance_groups`,
  );
  const remainingGroups = Number(remaining.bsv_groups)
    + Number(remaining.evm_groups) + Number(remaining.balance_groups);
  if (remainingGroups !== 0) {
    throw new Error("Refusing quarantine: duplicate groups remain after quarantine; rolled back.");
  }
  return quarantined;
}

export async function quarantineDuplicateRows({
  pool,
  confirmed = false,
  expectedIdentity,
  minimumWalletRows,
  expectedGroups = null,
  acknowledgeAbsentTables = false,
  bsvSecret = "",
  evmSecret = "",
}) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  const floor = requireMinimumWalletRows(minimumWalletRows);
  if (confirmed && (!Number.isSafeInteger(expectedGroups) || expectedGroups < 0)) {
    throw new Error("--expected-groups must be the exact dry-run totalGroups count for a confirmed run.");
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
    const lockedOptional = new Set();
    if (confirmed) {
      // Exclusive locks keep the plan and the writes consistent; money paths
      // are off during the operator window. Optional tables lock only when
      // present, in a fixed order.
      await client.query(
        "LOCK TABLE internal_bsv_wallets, user_balances IN EXCLUSIVE MODE",
      );
      const { rows: [presence] } = await client.query(
        `SELECT to_regclass('evm_deposit_addresses') AS evm_deposit_addresses,
                to_regclass('bsv_deposits_credited') AS credited,
                to_regclass('bsv_pending_deposits') AS pending,
                to_regclass('evm_deposits_verified') AS evm_verified`,
      );
      const presenceByTable = {
        evm_deposit_addresses: presence?.evm_deposit_addresses,
        bsv_deposits_credited: presence?.credited,
        bsv_pending_deposits: presence?.pending,
        evm_deposits_verified: presence?.evm_verified,
      };
      const presentOptional = OPTIONAL_TABLES.filter((table) => presenceByTable[table]);
      if (presentOptional.length) {
        await client.query(
          `LOCK TABLE ${presentOptional.join(", ")} IN EXCLUSIVE MODE`,
        );
        for (const table of presentOptional) lockedOptional.add(table);
      }
    }
    let state = await loadState(client);
    if (confirmed) {
      // An optional table created between the presence check and the load
      // would be read unlocked; lock any newcomer and reload under lock.
      const newcomers = OPTIONAL_TABLES.filter(
        (table) => state.present[table] && !lockedOptional.has(table),
      );
      if (newcomers.length) {
        await client.query(`LOCK TABLE ${newcomers.join(", ")} IN EXCLUSIVE MODE`);
        state = await loadState(client);
      }
    }
    const walletRowFloorPassed = state.bsvWallets.length >= floor;
    const plan = planQuarantine({ ...state, bsvSecret, evmSecret });
    const summary = summarizeQuarantinePlan(plan, {
      dryRun: !confirmed,
      identityMatches: true,
      walletRowFloorPassed,
      minimumWalletRows: floor,
      tableRows: {
        internalBsvWallets: state.bsvWallets.length,
        evmDepositAddresses: state.evmDepositAddresses.length,
        userBalances: state.balanceRows.length,
      },
      optionalTablesPresent: state.present,
      // Per-table absence, reported in both modes: an absent blocker /
      // reference table is never silently read as zero references.
      tableAbsent: Object.fromEntries(
        OPTIONAL_TABLES.map((table) => [table, !state.present[table]]),
      ),
      absentTables: OPTIONAL_TABLES.filter((table) => !state.present[table]),
      acknowledgeAbsentTables: Boolean(acknowledgeAbsentTables),
      expectedGroups: confirmed ? expectedGroups : null,
      balanceHasSeededColumn: state.balanceHasSeeded,
      quarantinedRows: 0,
    });
    if (!walletRowFloorPassed) {
      await client.query("ROLLBACK");
      return { ...summary, status: "wallet_row_sanity_floor_failed" };
    }
    if (!confirmed) {
      await client.query("COMMIT");
      return {
        ...summary,
        status: summary.totalGroups === 0
          ? "clean"
          : summary.blockedGroups > 0 ? "blocked" : "duplicates_found",
      };
    }
    if (summary.absentTables.length > 0 && !acknowledgeAbsentTables) {
      await client.query("ROLLBACK");
      return { ...summary, status: "absent_tables_not_acknowledged" };
    }
    if (summary.totalGroups !== expectedGroups) {
      await client.query("ROLLBACK");
      return { ...summary, status: "expected_groups_mismatch" };
    }
    if (summary.blockedGroups > 0) {
      await client.query("ROLLBACK");
      return { ...summary, status: "blocked" };
    }
    if (summary.totalGroups === 0) {
      await client.query("COMMIT");
      return { ...summary, status: "clean" };
    }
    summary.quarantinedRows = await applyPlan(client, plan, state.balanceHasSeeded, state.present);
    await client.query("COMMIT");
    return { ...summary, status: "quarantined" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function parseExpectedCountArgument(argv, flag) {
  const raw = getOperatorArgumentValue(argv, flag);
  if (raw === undefined) return null;
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error(`${flag} must be the exact dry-run count (a non-negative integer).`);
  }
  return Number(raw);
}

async function main() {
  const confirmed = process.argv.includes(CONFIRMATION_FLAG);
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const expectedIdentity = expectedIdentityFromArguments(process.argv);
  const minimumWalletRows = requireMinimumWalletRows(
    Number(getOperatorArgumentValue(process.argv, "--minimum-wallet-rows")),
  );
  const expectedGroups = parseExpectedCountArgument(process.argv, "--expected-groups");
  const acknowledgeAbsentTables = process.argv.includes(ACKNOWLEDGE_ABSENT_TABLES_FLAG);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await quarantineDuplicateRows({
      pool,
      confirmed,
      expectedIdentity,
      minimumWalletRows,
      expectedGroups,
      acknowledgeAbsentTables,
      bsvSecret: process.env.BSV_WALLET_SECRET?.trim() ?? "",
      evmSecret: process.env.EVM_WALLET_SECRET?.trim() ?? "",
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
      /required|must be/.test(message)
        ? message
        : "Quarantine run failed; nothing was confirmed written. "
          + "Check database identity flags, connectivity, and required tables.",
    );
    process.exitCode = 1;
  });
}
