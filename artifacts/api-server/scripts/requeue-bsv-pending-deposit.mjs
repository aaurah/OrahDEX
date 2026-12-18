import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { verifyBsvWalletRecords } from "../src/lib/bsvWalletCrypto.mjs";
import {
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";

const CONFIRMATION_FLAG = "--confirm-bsv-pending-requeue";

function getArgumentValue(name) {
  const prefix = `${name}=`;
  const inline = process.argv.find((argument) => argument.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function getExpectedIdentityFromArguments() {
  return requireExpectedBsvDatabaseIdentity({
    databaseName: getArgumentValue("--expected-database-name"),
    schemaName: getArgumentValue("--expected-schema-name"),
    serverAddress: getArgumentValue("--expected-server-address"),
    serverPort: Number(getArgumentValue("--expected-server-port")),
    databaseUser: getArgumentValue("--expected-database-user"),
  });
}

export async function requeueBsvPendingDeposit({
  pool,
  txid,
  bsvAddress,
  currentSecret,
  confirmed,
  expectedIdentity,
}) {
  if (!confirmed) throw new Error(`Refusing to requeue without ${CONFIRMATION_FLAG}.`);
  if (typeof txid !== "string" || !txid.trim()) throw new Error("An exact transaction ID is required.");
  if (typeof bsvAddress !== "string" || !bsvAddress.trim()) throw new Error("An exact BSV address is required.");
  if (typeof currentSecret !== "string" || !currentSecret.trim()) {
    throw new Error("The current BSV wallet secret is required; staged secrets are not used.");
  }
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { matches } = await readBsvDatabaseIdentity(client, expected);
    if (!matches) {
      throw new Error("Refusing requeue: database identity does not match the expected database, schema, server, and user.");
    }

    // Keep lock order consistent with the credit path: wallet row first, pending row second.
    const { rows: wallets } = await client.query(
      `SELECT evm_address, bsv_address, encrypted_key
       FROM internal_bsv_wallets
       WHERE bsv_address = $1
       FOR UPDATE`,
      [bsvAddress],
    );
    if (wallets.length !== 1 || verifyBsvWalletRecords(wallets, [currentSecret]).verified !== 1) {
      throw new Error("Refusing requeue: the BSV address does not have one verified wallet row.");
    }

    const { rows: pendingRows } = await client.query(
      `SELECT txid, bsv_address, user_wallet, status, proof_tries
       FROM bsv_pending_deposits
       WHERE txid = $1 AND bsv_address = $2
       FOR UPDATE`,
      [txid, bsvAddress],
    );
    if (pendingRows.length !== 1) throw new Error("Refusing requeue: pending deposit was not found uniquely.");

    const pending = pendingRows[0];
    if (pending.user_wallet.toLowerCase() !== wallets[0].evm_address.toLowerCase()) {
      throw new Error("Refusing requeue: pending deposit owner does not match the verified wallet.");
    }
    if (!["stale", "mempool"].includes(pending.status) || pending.proof_tries < 8) {
      throw new Error("Refusing requeue: only proof-exhausted stale or mempool rows can be reset.");
    }

    const { rows: updated } = await client.query(
      `UPDATE bsv_pending_deposits
       SET status = 'mempool', proof_tries = 0, detected_at = NOW(),
           confirmed_at = NULL, block_height = NULL
       WHERE txid = $1 AND bsv_address = $2
         AND status IN ('stale', 'mempool') AND proof_tries >= 8
       RETURNING txid, detected_at AS requeued_at`,
      [txid, bsvAddress],
    );
    if (updated.length !== 1) throw new Error("Refusing requeue: pending row changed before it could be reset.");
    await client.query("COMMIT");
    return {
      action: "requeued_pending_deposit",
      txid: updated[0].txid,
      bsvAddress,
      previousStatus: pending.status,
      previousProofTries: pending.proof_tries,
      proofTriesReset: true,
      requeuedAt: updated[0].requeued_at,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  if (!process.argv.includes(CONFIRMATION_FLAG)) {
    throw new Error(`Refusing to requeue without ${CONFIRMATION_FLAG}.`);
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const currentSecret = process.env.BSV_WALLET_SECRET?.trim();
  if (!currentSecret) throw new Error("BSV_WALLET_SECRET is required; staged secrets are not used.");
  const txid = getArgumentValue("--txid");
  const bsvAddress = getArgumentValue("--bsv-address");
  const expectedIdentity = getExpectedIdentityFromArguments();

  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await requeueBsvPendingDeposit({
      pool,
      txid,
      bsvAddress,
      currentSecret,
      confirmed: true,
      expectedIdentity,
    });
    console.log(JSON.stringify(result, null, 2));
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
        : "BSV requeue failed. No pending row was confirmed for reset.",
    );
    process.exitCode = 1;
  });
}
