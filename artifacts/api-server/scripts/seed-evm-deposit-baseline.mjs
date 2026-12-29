/**
 * Operator tool: seed an explicit EVM deposit baseline for one chain/address/asset so the
 * (currently paused) EVM deposit watcher can credit only deposits above the
 * reconciled historical balance. Without a seeded row the watcher refuses
 * funded unseeded addresses instead of silently under-crediting them.
 *
 * Dry-run by default. Writes require --confirm-seed-evm-baseline plus
 * database identity arguments and an explicit --minimum-wallet-rows sanity
 * floor over evm_deposit_addresses (0 allowed only when explicitly passed;
 * the per-address assignment/key checks still apply); both modes verify
 * identity and key ownership.
 * Validates exactly one address assignment and owner match; refuses to overwrite an existing seeded row with a different
 * amount. Prints no secret material. Never run against production without
 * operator approval and a completed reconciliation.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  parseMinimumWalletRowsArgument,
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
  requireMinimumWalletRowsAllowZero,
} from "./bsv-database-identity.mjs";

import { parseScaledDecimal, verifyEvmDepositKey } from "./quarantine-duplicate-rows.mjs";

export const CONFIRMATION_FLAG = "--confirm-seed-evm-baseline";

export function validateSeedArguments({ chainId, address, userWallet, asset, baseline }) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error("A positive integer --chain-id is required.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(address ?? "")) {
    throw new Error("A valid EVM --address is required.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(userWallet ?? "")) {
    throw new Error("A valid EVM --user-wallet is required.");
  }
  if (typeof asset !== "string" || !/^[A-Z0-9]{2,12}$/.test(asset)) {
    throw new Error("A valid uppercase --asset is required.");
  }
  if (typeof baseline !== "string" || !/^\d+(\.\d{1,18})?$/.test(baseline)) {
    throw new Error("--baseline must be a non-negative decimal string with at most 18 places.");
  }
  if (parseScaledDecimal(baseline) >= 10n ** 36n) {
    throw new Error("--baseline exceeds NUMERIC(36,18) capacity.");
  }
  return {
    chainId,
    address: address.toLowerCase(),
    userWallet,
    asset,
    baseline,
    seededKey: `sweep-seeded:${chainId}:${address.toLowerCase()}:${asset}`,
    legacyKey: `sweep-seeded:${chainId}:${address.toLowerCase()}`,
  };
}

export async function seedEvmDepositBaseline({
  pool,
  confirmed = false,
  expectedIdentity,
  minimumWalletRows,
  evmSecret,
  ...args
}) {
  const seed = validateSeedArguments(args);
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  const floor = requireMinimumWalletRowsAllowZero(minimumWalletRows);
  if (typeof evmSecret !== "string" || !evmSecret.trim()) {
    throw new Error("EVM_WALLET_SECRET is required for address verification.");
  }
  const client = await pool.connect();
  try {
    await client.query(confirmed ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { matches } = await readBsvDatabaseIdentity(client, expected);
    if (!matches) {
      throw new Error("Refusing seed: database identity does not match the expected database, schema, server, and user.");
    }
    // Serializes operator writes with each other and the watcher (which
    // takes SHARE on the assignment table). Do not lock in read-only mode.
    if (confirmed) await client.query("LOCK TABLE evm_deposit_addresses IN SHARE ROW EXCLUSIVE MODE");
    const { rows: [countRow] } = await client.query(
      "SELECT COUNT(*)::text AS c FROM evm_deposit_addresses",
    );
    const walletRows = Number(countRow?.c);
    if (!Number.isFinite(walletRows) || walletRows < floor) {
      throw new Error("Refusing seed: wallet-row sanity floor failed for evm_deposit_addresses.");
    }
    const floorReport = { walletRows, minimumWalletRows: floor, walletRowFloorPassed: true };
    const { rows: owners } = await client.query(
      `SELECT user_wallet, encrypted_key FROM evm_deposit_addresses
       WHERE lower(deposit_address) = lower($1)`,
      [seed.address],
    );
    if (owners.length !== 1
        || owners[0].user_wallet.toLowerCase() !== seed.userWallet.toLowerCase()) {
      throw new Error("Refusing seed: address assignment is missing, duplicated, or belongs to another wallet.");
    }
    if (!verifyEvmDepositKey(owners[0].encrypted_key, seed.address, evmSecret)) {
      throw new Error("Refusing seed: stored key does not control the deposit address.");
    }
    const { rows: existing } = await client.query(
      `SELECT tx_hash, user_wallet, asset, amount::text AS amount, deposit_address
       FROM evm_deposits_verified WHERE chain_id = $1 AND tx_hash IN ($2, $3)`,
      [seed.chainId, seed.seededKey, seed.legacyKey],
    );
    for (const row of existing) {
      if (row.user_wallet.toLowerCase() !== seed.userWallet.toLowerCase()
          || !/^[A-Z0-9]{2,12}$/.test(row.asset)
          || (row.deposit_address != null && row.deposit_address.toLowerCase() !== seed.address)
          || (row.tx_hash === seed.seededKey && (row.asset !== seed.asset || row.deposit_address == null))
          || parseScaledDecimal(row.amount) === null || parseScaledDecimal(row.amount) < 0n) {
        throw new Error("Refusing seed: baseline record has inconsistent owner, address, asset or amount.");
      }
    }
    // A legacy unscoped record applies only to its stored asset. Never
    // duplicate a same-asset legacy seed or pick between conflicting records.
    const matching = existing.filter(row => row.asset === seed.asset);
    if (matching.length > 1) {
      throw new Error("Refusing seed: both legacy and asset-scoped baselines exist; reconcile manually.");
    }
    if (matching.length === 1) {
      if (parseScaledDecimal(matching[0].amount) !== parseScaledDecimal(seed.baseline)) {
        throw new Error("Refusing seed: a different seeded baseline already exists for this address and asset; reconcile manually.");
      }
      await client.query("COMMIT");
      return { dryRun: !confirmed, seeded: false, alreadySeeded: true, ...floorReport };
    }
    if (!confirmed) {
      await client.query("COMMIT");
      return { dryRun: true, seeded: false, alreadySeeded: false, ...floorReport };
    }
    const inserted = await client.query(
      `INSERT INTO evm_deposits_verified (tx_hash, chain_id, user_wallet, asset, amount, deposit_address)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tx_hash, chain_id) WHERE event_index IS NULL DO NOTHING
       RETURNING tx_hash`,
      [seed.seededKey, seed.chainId, owners[0].user_wallet, seed.asset, seed.baseline, seed.address],
    );
    if (inserted.rows.length !== 1) {
      throw new Error("Refusing seed: seeded baseline appeared concurrently; re-run dry-run and reconcile.");
    }
    await client.query("COMMIT");
    return { dryRun: false, seeded: true, alreadySeeded: false, ...floorReport };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function getArgumentValue(name) {
  const prefix = `${name}=`;
  const inline = process.argv.find((argument) => argument.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const confirmed = process.argv.includes(CONFIRMATION_FLAG);
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await seedEvmDepositBaseline({
      pool,
      confirmed,
      evmSecret: process.env.EVM_WALLET_SECRET,
      minimumWalletRows: parseMinimumWalletRowsArgument(process.argv),
      chainId: Number(getArgumentValue("--chain-id")),
      address: getArgumentValue("--address"),
      userWallet: getArgumentValue("--user-wallet"),
      asset: getArgumentValue("--asset"),
      baseline: getArgumentValue("--baseline"),
      expectedIdentity: {
        databaseName: getArgumentValue("--expected-database-name"),
        schemaName: getArgumentValue("--expected-schema-name"),
        serverAddress: getArgumentValue("--expected-server-address"),
        serverPort: Number(getArgumentValue("--expected-server-port")),
        databaseUser: getArgumentValue("--expected-database-user"),
      },
    });
    console.log(
      `dryRun=${result.dryRun} seeded=${result.seeded} alreadySeeded=${result.alreadySeeded} `
      + `walletRows=${result.walletRows} minimumWalletRows=${result.minimumWalletRows}`,
    );
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((err) => {
    console.error("EVM baseline seed refused or failed; inspect the operator prerequisites locally. No secret or database error detail is printed.");
    process.exitCode = 1;
  });
}
