/**
 * Guarded core for sync-hotwallet-cache.ts (re-audit 17, R17-8).
 *
 * Dry-run by default, in a READ ONLY transaction. Both modes require the
 * five --expected-* database identity flags, so the cache can never be
 * synced against the wrong database. Writes require
 * --confirm-sync-hotwallet-cache.
 *
 * Key generation is refused by default: the address cache is only ever
 * synced from an EXISTING stored DB key (exchange_hot_wallet_key),
 * derived via the injected addressFromStoredKey callback, and an
 * existing cache row that disagrees with that key is a refusal, never a
 * silent overwrite. Generating and persisting a fresh key requires the
 * separate explicit --allow-generate-hotwallet flag together with the
 * confirmation flag, and happens inside the same identity-checked,
 * EXCLUSIVE-locked transaction as the cache write.
 *
 * The report carries status/counts and the public hot-wallet address
 * only — never key material or connection strings.
 */
import {
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-sync-hotwallet-cache";
export const ALLOW_GENERATE_FLAG = "--allow-generate-hotwallet";

const KEY_SETTING = "exchange_hot_wallet_key";
const ADDRESS_SETTING = "exchange_hot_wallet_address";
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function hotWalletSyncExitCode(report) {
  if (!report || report.status === "database_identity_mismatch") return 3;
  if (report.status === "clean" || report.status === "synced") return 0;
  return 2;
}

export async function syncHotWalletCache({
  pool,
  confirmed = false,
  allowGenerate = false,
  expectedIdentity,
  addressFromStoredKey,
  createEncryptedKey,
}) {
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if (typeof addressFromStoredKey !== "function") {
    throw new Error("A stored-key address resolver is required.");
  }
  if (allowGenerate && !confirmed) {
    throw new Error(
      `${ALLOW_GENERATE_FLAG} must be combined with ${CONFIRMATION_FLAG}; `
      + "key generation is never a dry-run side effect.",
    );
  }
  if (allowGenerate && typeof createEncryptedKey !== "function") {
    throw new Error("A key-material factory is required when generation is allowed.");
  }
  const expected = requireExpectedBsvDatabaseIdentity(expectedIdentity);
  const client = await pool.connect();
  const report = {
    dryRun: !confirmed,
    identityMatches: false,
    tableAbsent: false,
    existingKey: false,
    generatedKey: false,
    cachePresent: false,
    cacheMatches: false,
    synced: false,
    address: null,
  };
  try {
    await client.query(
      confirmed ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const { matches } = await readBsvDatabaseIdentity(client, expected);
    if (!matches) {
      await client.query("ROLLBACK");
      return { ...report, status: "database_identity_mismatch" };
    }
    report.identityMatches = true;
    const tableCheck = await client.query(
      "SELECT to_regclass($1) AS reg",
      ["platform_settings"],
    );
    if (!tableCheck.rows[0]?.reg) {
      report.tableAbsent = true;
      await client.query("ROLLBACK");
      return { ...report, status: "table_absent" };
    }
    if (confirmed) {
      await client.query("LOCK TABLE platform_settings IN EXCLUSIVE MODE");
    }
    const readSettings = async () => {
      const { rows } = await client.query(
        "SELECT key, value FROM platform_settings WHERE key = ANY($1)",
        [[KEY_SETTING, ADDRESS_SETTING]],
      );
      return new Map(rows.map((row) => [row.key, row.value]));
    };
    let settings = await readSettings();
    report.existingKey = settings.has(KEY_SETTING);
    report.cachePresent = settings.has(ADDRESS_SETTING);

    let address = null;
    if (report.existingKey) {
      address = addressFromStoredKey(settings.get(KEY_SETTING));
    } else if (!allowGenerate) {
      await client.query("ROLLBACK");
      return { ...report, status: "no_existing_key" };
    } else {
      // Explicit generation only: persist the encrypted key inside this
      // transaction; on a concurrent insert, derive from the winner.
      const material = createEncryptedKey();
      const inserted = await client.query(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        [KEY_SETTING, material.encryptedKey],
      );
      if (inserted.rows.length === 1) {
        report.generatedKey = true;
        address = material.address;
      } else {
        settings = await readSettings();
        report.existingKey = settings.has(KEY_SETTING);
        report.cachePresent = settings.has(ADDRESS_SETTING);
        if (!report.existingKey) {
          throw new Error("Refusing hot-wallet sync: generated key was not persisted; rolled back.");
        }
        address = addressFromStoredKey(settings.get(KEY_SETTING));
      }
    }
    if (!EVM_ADDRESS.test(address ?? "")) {
      throw new Error("Refusing hot-wallet sync: derived address is invalid; rolled back.");
    }
    report.address = address;

    const cached = settings.get(ADDRESS_SETTING);
    if (cached !== undefined) {
      report.cacheMatches = typeof cached === "string"
        && cached.toLowerCase() === address.toLowerCase();
      // A mismatch rolls back everything, including a just-generated key:
      // the cache is never silently overwritten and no half-state persists.
      await client.query(
        confirmed && report.cacheMatches ? "COMMIT" : "ROLLBACK",
      );
      return {
        ...report,
        status: report.cacheMatches ? "clean" : "address_cache_mismatch",
      };
    }
    if (!confirmed) {
      await client.query("ROLLBACK");
      return { ...report, status: "would_sync" };
    }
    const insertedCache = await client.query(
      `INSERT INTO platform_settings (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [ADDRESS_SETTING, address],
    );
    if (insertedCache.rows.length !== 1) {
      await client.query("ROLLBACK");
      return { ...report, status: "address_cache_mismatch" };
    }
    report.synced = true;
    await client.query("COMMIT");
    return { ...report, status: "synced" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
