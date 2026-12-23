/**
 * sync-hotwallet-cache.ts — sync the exchange_hot_wallet_address cache
 * from the EXISTING stored hot-wallet key (re-audit 17, R17-8).
 *
 * Dry-run by default, in a READ ONLY transaction, and both modes require
 * the five --expected-* database identity flags. Writes require
 * --confirm-sync-hotwallet-cache. This script never generates a key by
 * default and never overwrites a cache row that disagrees with the
 * stored key; generating and persisting a fresh hot-wallet key requires
 * the separate explicit --allow-generate-hotwallet flag together with
 * the confirmation flag. Never run against production without operator
 * approval; this does not enable any watcher, gate, engine, or trading.
 *
 * Usage:
 *   node --experimental-strip-types scripts/sync-hotwallet-cache.ts \
 *     --expected-database-name <name> --expected-schema-name <schema> \
 *     --expected-server-address <addr> --expected-server-port <port> \
 *     --expected-database-user <user> \
 *     [--confirm-sync-hotwallet-cache] [--allow-generate-hotwallet]
 */
import { pool } from "@workspace/db";
import {
  createEncryptedEvmHotWalletKey,
  hotWalletAddressFromStoredKey,
} from "../src/lib/exchangeHotWallet.js";
import {
  ALLOW_GENERATE_FLAG,
  CONFIRMATION_FLAG,
  hotWalletSyncExitCode,
  syncHotWalletCache,
} from "./hotwallet-cache-sync.mjs";
import { expectedIdentityFromArguments } from "./bsv-database-identity.mjs";
import { createOperatorPgPool } from "./postgresPool.mjs";

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const confirmed = process.argv.includes(CONFIRMATION_FLAG);
  const allowGenerate = process.argv.includes(ALLOW_GENERATE_FLAG);
  const expectedIdentity = expectedIdentityFromArguments(process.argv);
  const operatorPool = createOperatorPgPool(process.env.DATABASE_URL);
  try {
    const report = await syncHotWalletCache({
      pool: operatorPool,
      confirmed,
      allowGenerate,
      expectedIdentity,
      addressFromStoredKey: hotWalletAddressFromStoredKey,
      createEncryptedKey: createEncryptedEvmHotWalletKey,
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = hotWalletSyncExitCode(report);
  } finally {
    await operatorPool.end();
    // exchangeHotWallet imports the shared DB pool; close it so the
    // process can exit. No query is ever issued through it here.
    await pool.end().catch(() => {});
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "";
  console.error(
    /required|must be|Refusing hot-wallet sync|refusing to replace/.test(message)
      ? message
      : "Hot-wallet cache sync failed; nothing was confirmed written. "
        + "Check identity flags, connectivity, and required tables/keys.",
  );
  process.exitCode = 1;
});
