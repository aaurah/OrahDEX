/**
 * Operator sweep: re-encrypt allowlisted platform_settings secret rows under
 * the CURRENT PLATFORM_SECRETS_ENCRYPTION_KEY.
 *
 * Dry-run by default: reports per-key status counts only, never values.
 * Writes require --confirm-platform-secret-reencryption plus database
 * identity arguments. Each write is CAS-guarded on the exact old value;
 * conflicts and undecryptable rows are fail-visible (exit 2), never silently
 * skipped. Run during key rotation: promote new key to CURRENT, old key to
 * PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT, sweep, verify clean, then drop _NEXT.
 * Do not run against production without operator approval.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createOperatorPgPool } from "./postgresPool.mjs";
import {
  readBsvDatabaseIdentity,
  requireExpectedBsvDatabaseIdentity,
} from "./bsv-database-identity.mjs";

export const CONFIRMATION_FLAG = "--confirm-platform-secret-reencryption";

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

function derivePurposeKey(secret, purpose) {
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("Encryption keys must contain at least 32 bytes.");
  }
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
  const cipher = createCipheriv("aes-256-gcm", derivePurposeKey(currentSecret, purpose), iv);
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
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      derivePurposeKey(secret, purpose),
      Buffer.from(ivText, "base64url"),
    );
    decipher.setAAD(Buffer.from(`${ENVELOPE_PREFIX}:${purpose}:${keyId}`, "utf8"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedText, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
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
  expectedIdentity,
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
  const expected = confirmed ? requireExpectedBsvDatabaseIdentity(expectedIdentity) : null;
  const client = await pool.connect();
  const report = { dryRun: !confirmed, rows: [], migrated: 0, conflicts: 0, undecryptable: 0 };
  try {
    if (confirmed) {
      await client.query("BEGIN");
      const { matches } = await readBsvDatabaseIdentity(client, expected);
      if (!matches) {
        throw new Error("Refusing sweep: database identity does not match the expected database, schema, server, and user.");
      }
    }
    const { rows } = await client.query(
      "SELECT key, value FROM platform_settings WHERE key = ANY($1)",
      [allowlist],
    );
    const byKey = new Map(rows.map((row) => [row.key, row.value]));
    for (const key of allowlist) {
      if (!byKey.has(key)) {
        report.rows.push({ key, status: "absent" });
        continue;
      }
      const value = byKey.get(key);
      const status = classifyPlatformSecretRow(key, value, currentSecret.trim(), nextSecret?.trim());
      report.rows.push({ key, status });
      if (status === "undecryptable") report.undecryptable++;
      if (!confirmed) continue;
      if (status !== "legacy-plaintext" && status !== "staged-key-envelope") continue;
      const plaintext = plaintextFor(key, value, status, currentSecret.trim(), nextSecret?.trim());
      if (plaintext === null) {
        report.undecryptable++;
        continue;
      }
      const reencrypted = encryptPlatformSecretValue(key, plaintext, currentSecret.trim());
      const { rowCount } = await client.query(
        "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
        [reencrypted, key, value],
      );
      if (rowCount === 1) report.migrated++;
      else report.conflicts++;
    }
    if (confirmed) await client.query("COMMIT");
    return report;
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
  const pool = createOperatorPgPool(process.env.DATABASE_URL);
  try {
    const report = await sweepPlatformSecrets({
      pool,
      currentSecret: process.env.PLATFORM_SECRETS_ENCRYPTION_KEY ?? "",
      nextSecret: process.env.PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT ?? "",
      confirmed,
      expectedIdentity: {
        databaseName: getArgumentValue("--expected-database-name"),
        schemaName: getArgumentValue("--expected-schema-name"),
        serverAddress: getArgumentValue("--expected-server-address"),
        serverPort: Number(getArgumentValue("--expected-server-port")),
        databaseUser: getArgumentValue("--expected-database-user"),
      },
    });
    for (const row of report.rows) console.log(`${row.key}: ${row.status}`);
    console.log(
      `dryRun=${report.dryRun} migrated=${report.migrated} conflicts=${report.conflicts} undecryptable=${report.undecryptable}`,
    );
    if (report.conflicts > 0 || report.undecryptable > 0) process.exitCode = 2;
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
