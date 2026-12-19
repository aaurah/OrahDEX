/**
 * Operator tool: seed an explicit EVM deposit baseline for one address so the
 * (currently paused) EVM deposit watcher can credit only deposits above the
 * reconciled historical balance. Without a seeded row the watcher refuses
 * funded unseeded addresses instead of silently under-crediting them.
 *
 * Dry-run by default. Writes require --confirm-seed-evm-baseline plus
 * database identity arguments. Validates exactly one address assignment and
 * owner match; refuses to overwrite an existing seeded row with a different
 * amount. Prints no secret material. Never run against production without
 * operator approval and a completed reconciliation.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";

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
  return {
    chainId,
    address: address.toLowerCase(),
    userWallet,
    asset,
    baseline,
    seededKey: `sweep-seeded:${chainId}:${address.toLowerCase()}`,
  };
}

export async function seedEvmDepositBaseline({
  pool,
  confirmed = false,
  expectedIdentity,
  ...args
}) {
  const seed = validateSeedArguments(args);
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const expected = confirmed ? requireExpectedBsvDatabaseIdentity(expectedIdentity) : null;
  const client = await pool.connect();
  try {
    if (confirmed) {
      await client.query("BEGIN");
      const { matches } = await readBsvDatabaseIdentity(client, expected);
      if (!matches) {
        throw new Error("Refusing seed: database identity does not match the expected database, schema, server, and user.");
      }
    }
    const { rows: owners } = await client.query(
      `SELECT user_wallet FROM evm_deposit_addresses
       WHERE lower(deposit_address) = lower($1)`,
      [seed.address],
    );
    if (owners.length !== 1
        || owners[0].user_wallet.toLowerCase() !== seed.userWallet.toLowerCase()) {
      throw new Error("Refusing seed: address assignment is missing, duplicated, or belongs to another wallet.");
    }
    const { rows: existing } = await client.query(
      `SELECT user_wallet, asset, amount::text AS amount
       FROM evm_deposits_verified WHERE tx_hash = $1 AND chain_id = $2`,
      [seed.seededKey, seed.chainId],
    );
    if (existing.length) {
      const row = existing[0];
      const same = row.user_wallet.toLowerCase() === seed.userWallet.toLowerCase()
        && row.asset === seed.asset
        && Number(row.amount) === Number(seed.baseline);
      if (!same) {
        throw new Error("Refusing seed: a different seeded baseline already exists for this address; reconcile manually.");
      }
      if (confirmed) await client.query("COMMIT");
      return { dryRun: !confirmed, seeded: false, alreadySeeded: true, seededKey: seed.seededKey };
    }
    if (!confirmed) {
      return { dryRun: true, seeded: false, alreadySeeded: false, seededKey: seed.seededKey };
    }
    const inserted = await client.query(
      `INSERT INTO evm_deposits_verified (tx_hash, chain_id, user_wallet, asset, amount, deposit_address)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tx_hash, chain_id) DO NOTHING
       RETURNING tx_hash`,
      [seed.seededKey, seed.chainId, owners[0].user_wallet, seed.asset, seed.baseline, seed.address.toLowerCase()],
    );
    if (inserted.rows.length !== 1) {
      throw new Error("Refusing seed: seeded baseline appeared concurrently; re-run dry-run and reconcile.");
    }
    await client.query("COMMIT");
    return { dryRun: false, seeded: true, alreadySeeded: false, seededKey: seed.seededKey };
  } catch (err) {
    if (confirmed) await client.query("ROLLBACK").catch(() => {});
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
      `dryRun=${result.dryRun} seeded=${result.seeded} alreadySeeded=${result.alreadySeeded} key=${result.seededKey}`,
    );
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
