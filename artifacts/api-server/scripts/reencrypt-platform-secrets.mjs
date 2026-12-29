/**
 * Operator sweep: re-encrypt allowlisted platform_settings secret rows under
 * the CURRENT PLATFORM_SECRETS_ENCRYPTION_KEY.
 *
 * Dry-run by default: read-only transaction, reports per-key status counts
 * only, never values; pass the database identity arguments to also verify
 * the target on a dry-run. Writes require
 * --confirm-platform-secret-reencryption, database identity arguments and
 * --expected-total with the exact dry-run total. A confirmed sweep is one
 * transaction (rows locked FOR UPDATE, each write CAS-guarded on the exact
 * old value): any undecryptable row, conflict or total mismatch rolls back
 * the whole sweep — never a partial commit (re-audit 17, R17-5). Run during
 * key rotation: promote new key to CURRENT, old key to
 * PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT, sweep, verify clean, then drop _NEXT.
 * Do not run against production without operator approval.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { createOperatorPgPool } from "./postgresPool.mjs";
import {
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-platform-secret-reencryption";
export const ACKNOWLEDGE_ABSENT_TABLES_FLAG = "--acknowledge-absent-tables";

/**
 * Only known-safe operator messages reach stderr; anything else (driver
 * errors can embed connection strings, hostnames, or row values) is
 * replaced with a generic failure line.
 */
export function sanitiseRotationCliError(error) {
  const message = error instanceof Error ? error.message : "";
  if (/required|must be|must differ|must be different|at least 32 bytes/.test(message)
    || message.startsWith("Pass --")
    || message.startsWith("Refusing sweep: database identity")) {
    return message;
  }
  return "Rotation sweep failed; nothing was confirmed written. "
    + "Check identity flags, connectivity, and required tables/keys.";
}

// Allowlist mirrors SECRET_INTEGRATION_KEYS in src/routes/admin.ts plus the
// other platform-secret rows read through decryptPlatformSecret. Public
// integration values are deliberately excluded.
export const PLATFORM_SECRET_ALLOWLIST = [
  "api_config::webhookSecret",
  "coingecko_api_key",
  "cmc_api_key",
  "dexscreener_api_key",
  "geckoterm_api_key",
  "moonpay_api_key",
  "transak_api_key",
  "transak_api_secret",
  "transak_partner_access_token_cache",
  "banxa_api_key",
  "simplex_api_key",
  "ramp_api_key",
  "whatsonchain_api_key",
  "smtp_user",
  "smtp_pass",
  "recaptcha_secret_key",
  "discord_webhook_url",
  "telegram_bot_token",
  "letsexchange_api_key",
  "changenow_api_key",
  "swapzone_api_key",
  "sumsub_api_key",
  "handcash_app_secret",
  "notif_ntfy_topic",
  "notif_telegram_token",
  "notif_discord_webhook",
  "notif_pushover_token",
  "notif_pushover_user",
  "notif_telegram_chat_id",
  "notif_ntfy_server",
];

const ENVELOPE_PREFIX = "ora2";

function assertKeyLength(secret) {
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("Encryption keys must contain at least 32 bytes.");
  }
}

// Must match serverSecretEncryption.ts: HKDF writes, legacy SHA-256 decrypt.
function derivePurposeKey(secret, purpose, salt) {
  assertKeyLength(secret);
  return Buffer.from(hkdfSync(
    "sha256", Buffer.from(secret, "utf8"), salt,
    Buffer.from(`orahdex-server-secret-v3\0${purpose}`, "utf8"), 32,
  ));
}

function deriveLegacyPurposeKey(secret, purpose) {
  assertKeyLength(secret);
  return createHash("sha256")
    .update("orahdex-server-secret-v2\0", "utf8")
    .update(purpose, "utf8")
    .update("\0", "utf8")
    .update(secret, "utf8")
    .digest();
}

export function encryptPlatformSecretValue(settingKey, plaintext, currentSecret) {
  const purpose = `platform-setting:${settingKey}`;
  const iv = randomBytes(12);
  const envelopeKeyId = randomBytes(8).toString("hex");
  const cipher = createCipheriv("aes-256-gcm", derivePurposeKey(currentSecret, purpose, Buffer.from(envelopeKeyId, "hex")), iv);
  cipher.setAAD(Buffer.from(`${ENVELOPE_PREFIX}:${purpose}:${envelopeKeyId}`, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [
    ENVELOPE_PREFIX,
    envelopeKeyId,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

export function tryDecryptPlatformSecretValue(settingKey, value, secret) {
  const purpose = `platform-setting:${settingKey}`;
  const [version, keyId, ivText, tagText, encryptedText, ...extra] = String(value).split(":");
  if (
    version !== ENVELOPE_PREFIX || !keyId || !ivText || !tagText || !encryptedText
    || extra.length > 0 || !/^[0-9a-f]{16}$/.test(keyId)
  ) return null;
  for (const derived of [
    () => derivePurposeKey(secret, purpose, Buffer.from(keyId, "hex")),
    () => deriveLegacyPurposeKey(secret, purpose),
  ]) {
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm", derived(), Buffer.from(ivText, "base64url"), { authTagLength: 16 },
      );
      decipher.setAAD(Buffer.from(`${ENVELOPE_PREFIX}:${purpose}:${keyId}`, "utf8"));
      decipher.setAuthTag(Buffer.from(tagText, "base64url"));
      return Buffer.concat([
        decipher.update(Buffer.from(encryptedText, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      // Try the legacy derivation.
    }
  }
  return null;
}

/** Status only; never returns or logs secret material. */
export function classifyPlatformSecretRow(settingKey, value, currentSecret, nextSecret) {
  if (typeof value !== "string" || value.trim() === "") return "empty";
  if (!value.startsWith(`${ENVELOPE_PREFIX}:`)) return "legacy-plaintext";
  if (tryDecryptPlatformSecretValue(settingKey, value, currentSecret) !== null) {
    return "current-envelope";
  }
  if (nextSecret && tryDecryptPlatformSecretValue(settingKey, value, nextSecret) !== null) {
    return "staged-key-envelope";
  }
  return "undecryptable";
}

function plaintextFor(settingKey, value, status, currentSecret, nextSecret) {
  if (status === "legacy-plaintext") return value;
  if (status === "staged-key-envelope") {
    return tryDecryptPlatformSecretValue(settingKey, value, nextSecret);
  }
  return null;
}

export async function sweepPlatformSecrets({
  pool,
  currentSecret,
  nextSecret = "",
  confirmed = false,
  expectedTotal,
  expectedIdentity,
  acknowledgeAbsentTables = false,
  allowlist = PLATFORM_SECRET_ALLOWLIST,
}) {
  if (typeof currentSecret !== "string" || currentSecret.trim().length < 32) {
    throw new Error("PLATFORM_SECRETS_ENCRYPTION_KEY (current, >=32 bytes) is required.");
  }
  if (
    typeof nextSecret === "string" && nextSecret.trim() !== "" &&
    nextSecret.trim() === currentSecret.trim()
  ) {
    throw new Error("Current and previous platform encryption keys must be different.");
  }
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if (confirmed && (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0)) {
    throw new Error("An exact --expected-total from the dry-run is required for confirmed sweeps.");
  }
  // Identity is mandatory for a confirmed sweep and verified on a dry-run
  // whenever the operator supplies it, so a dry-run cannot false-clean
  // against the wrong database.
  const expected = confirmed || expectedIdentity
    ? requireExpectedBsvDatabaseIdentity(expectedIdentity)
    : null;
  const client = await pool.connect();
  const report = {
    dryRun: !confirmed,
    committed: false,
    tableAbsent: false,
    absentTableNotAcknowledged: 0,
    identityChecked: false,
    total: 0,
    rows: [],
    migrated: 0,
    wouldMigrate: 0,
    conflicts: 0,
    undecryptable: 0,
    expectedTotalMismatch: 0,
  };
  let inTransaction = false;
  try {
    await client.query(confirmed ? "BEGIN" : "BEGIN READ ONLY");
    inTransaction = true;
    if (expected) {
      const { matches } = await readBsvDatabaseIdentity(client, expected);
      report.identityChecked = true;
      if (!matches) {
        throw new Error("Refusing sweep: database identity does not match the expected database, schema, server, and user.");
      }
    }
    // Runtime-created table may not exist yet; report that explicitly
    // instead of treating it as zero rows. Check first: a 42P01 inside
    // the transaction would abort it.
    const tableCheck = await client.query("SELECT to_regclass($1) AS reg", ["platform_settings"]);
    let rows = [];
    if (tableCheck.rows[0]?.reg) {
      if (confirmed) {
        await client.query("LOCK TABLE platform_settings IN EXCLUSIVE MODE");
      }
      ({ rows } = await client.query(
        "SELECT key, value FROM platform_settings WHERE key = ANY($1)"
          + (confirmed ? " FOR UPDATE" : ""),
        [allowlist],
      ));
    } else {
      report.tableAbsent = true;
      // A confirmed sweep against an absent table refuses unless the
      // operator explicitly acknowledges it (re-audit 17, R17-7).
      if (confirmed && !acknowledgeAbsentTables) {
        report.absentTableNotAcknowledged++;
      }
    }
    const byKey = new Map(rows.map((row) => [row.key, row.value]));
    for (const key of allowlist) {
      if (!byKey.has(key)) {
        report.rows.push({ key, status: "absent" });
        continue;
      }
      report.total++;
      const value = byKey.get(key);
      const status = classifyPlatformSecretRow(key, value, currentSecret.trim(), nextSecret?.trim());
      report.rows.push({ key, status });
      if (status === "undecryptable") {
        report.undecryptable++;
        continue;
      }
      if (status !== "legacy-plaintext" && status !== "staged-key-envelope") continue;
      const plaintext = plaintextFor(key, value, status, currentSecret.trim(), nextSecret?.trim());
      if (plaintext === null) {
        report.undecryptable++;
        continue;
      }
      report.wouldMigrate++;
      if (!confirmed) continue;
      const reencrypted = encryptPlatformSecretValue(key, plaintext, currentSecret.trim());
      const { rowCount } = await client.query(
        "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
        [reencrypted, key, value],
      );
      if (rowCount === 1) report.migrated++;
      else report.conflicts++;
    }
    if (confirmed && report.total !== expectedTotal) report.expectedTotalMismatch++;
    const blocked = report.undecryptable + report.conflicts + report.expectedTotalMismatch
      + report.absentTableNotAcknowledged;
    if (!confirmed) {
      await client.query("ROLLBACK");
      inTransaction = false;
    } else if (blocked > 0) {
      // All-or-nothing: a blocked sweep writes nothing, so _NEXT must stay.
      await client.query("ROLLBACK");
      inTransaction = false;
      report.migrated = 0;
    } else {
      await client.query("COMMIT");
      inTransaction = false;
      report.committed = true;
    }
    return report;
  } catch (err) {
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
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
  const totalRaw = getArgumentValue("--expected-total");
  const expectedTotal = totalRaw !== undefined && /^(0|[1-9]\d*)$/.test(totalRaw)
    ? Number(totalRaw)
    : undefined;
  if (confirmed && expectedTotal === undefined) {
    throw new Error("Pass --expected-total with the exact dry-run total for a confirmed sweep.");
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const identityArgs = {
    databaseName: getArgumentValue("--expected-database-name"),
    schemaName: getArgumentValue("--expected-schema-name"),
    serverAddress: getArgumentValue("--expected-server-address"),
    serverPort: Number(getArgumentValue("--expected-server-port")),
    databaseUser: getArgumentValue("--expected-database-user"),
  };
  const identitySupplied = Object.values(identityArgs).some(
    (value) => value !== undefined && value !== "" && !Number.isNaN(value),
  );
  const pool = createOperatorPgPool(process.env.DATABASE_URL);
  try {
    const report = await sweepPlatformSecrets({
      pool,
      currentSecret: process.env.PLATFORM_SECRETS_ENCRYPTION_KEY ?? "",
      nextSecret: process.env.PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT ?? "",
      confirmed,
      expectedTotal,
      expectedIdentity: confirmed || identitySupplied ? identityArgs : undefined,
      acknowledgeAbsentTables: process.argv.includes(ACKNOWLEDGE_ABSENT_TABLES_FLAG),
    });
    for (const row of report.rows) console.log(`${row.key}: ${row.status}`);
    console.log(
      `dryRun=${report.dryRun} committed=${report.committed} tableAbsent=${report.tableAbsent} `
      + `absentTableNotAcknowledged=${report.absentTableNotAcknowledged} `
      + `identityChecked=${report.identityChecked} `
      + `total=${report.total} wouldMigrate=${report.wouldMigrate} migrated=${report.migrated} `
      + `conflicts=${report.conflicts} undecryptable=${report.undecryptable} `
      + `expectedTotalMismatch=${report.expectedTotalMismatch}`,
    );
    if (
      report.conflicts > 0 || report.undecryptable > 0
      || report.expectedTotalMismatch > 0
      || report.absentTableNotAcknowledged > 0
      || (confirmed && !report.committed)
    ) process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((err) => {
    console.error(sanitiseRotationCliError(err));
    process.exitCode = 1;
  });
}
