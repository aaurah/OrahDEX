import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import {
  decryptServerSecret,
  encryptServerSecret,
  isServerSecretEnvelope,
  loadCurrentServerEncryptionKey,
  loadServerEncryptionKeys,
} from "./serverSecretEncryption.js";

const CURRENT_KEY = "PLATFORM_SECRETS_ENCRYPTION_KEY";
const NEXT_KEY = "PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT";

export function encryptPlatformSecret(settingKey: string, value: string): string {
  return encryptServerSecret(
    value,
    `platform-setting:${settingKey}`,
    loadCurrentServerEncryptionKey(CURRENT_KEY, NEXT_KEY),
  );
}

/** Plaintext values are migrated to encrypted form on first read. */
export function decryptPlatformSecret(settingKey: string, value: string): string {
  if (!value) return "";
  if (!isServerSecretEnvelope(value)) {
    try {
      const encrypted = encryptPlatformSecret(settingKey, value);
      // Migration write failure must not be silent (re-audit 13 N5): log
      // loudly (key name only, never the value) so the operator runs the
      // re-encryption sweep. The awaited decryptPlatformSecretMigrating
      // path remains the fail-visible variant for async callers.
      void pool.query(
        "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
        [encrypted, settingKey, value],
      ).then(({ rowCount }) => {
        if (rowCount !== 1) {
          logger.error(
            { settingKey },
            "Legacy plaintext platform secret migration CAS missed; run the re-encryption sweep",
          );
        }
      }).catch((err) => {
        logger.error(
          { settingKey, err: err instanceof Error ? err.message : String(err) },
          "Legacy plaintext platform secret migration write failed; run the re-encryption sweep",
        );
      });
    } catch {
      // Fail closed (C-4): a legacy plaintext secret must not keep being used
      // when it cannot be envelope-encrypted. Operator sets
      // PLATFORM_SECRETS_ENCRYPTION_KEY and runs the re-encryption sweep.
      throw new Error(
        `Legacy plaintext platform secret ${settingKey} cannot be migrated: platform secret encryption is not configured.`,
      );
    }
    // F-12 fail closed: do not return/use legacy plaintext. The migration
    // write above may land, after which the next read decrypts the
    // envelope; until then the operator must run the re-encryption sweep.
    throw new Error(
      `Legacy plaintext platform secret ${settingKey} is not usable until migrated; run the re-encryption sweep.`,
    );
  }
  return decryptServerSecret(
    value,
    `platform-setting:${settingKey}`,
    loadServerEncryptionKeys(CURRENT_KEY, NEXT_KEY),
  );
}

export function isPlatformSecretConfigured(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Awaited, fail-visible migration/rotation for one platform_settings row:
 * legacy plaintext is encrypted, envelope rows are re-encrypted under the
 * CURRENT key (rotation: promote new key to CURRENT, old to _NEXT, run
 * this per allowlisted row, then drop _NEXT). CAS-guarded; throws on
 * failure instead of silently leaving plaintext/old-key rows behind.
 * Returns the plaintext for server-side use; never log it.
 */
export async function decryptPlatformSecretMigrating(settingKey: string, value: string): Promise<string> {
  if (!value) return "";
  const purpose = `platform-setting:${settingKey}`;
  if (isServerSecretEnvelope(value)) {
    // Already under the CURRENT key: no write. (Envelope key IDs are random,
    // so current-key membership is proven by trial decryption with CURRENT
    // only.) This stops read paths re-encrypting and CAS-racing themselves.
    try {
      return decryptServerSecret(
        value,
        purpose,
        loadCurrentServerEncryptionKey(CURRENT_KEY, NEXT_KEY),
      );
    } catch {
      // Not current-key: fall through to rotation re-encryption below.
    }
  }
  const plaintext = isServerSecretEnvelope(value)
    ? decryptServerSecret(value, purpose, loadServerEncryptionKeys(CURRENT_KEY, NEXT_KEY))
    : value;
  const reencrypted = encryptPlatformSecret(settingKey, plaintext);
  const { rowCount } = await pool.query(
    "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
    [reencrypted, settingKey, value],
  );
  if (rowCount !== 1) {
    // CAS lost: another writer migrated/rotated first. Success iff the row
    // now holds the same plaintext under the current key; a concurrent PUT
    // with a different value is still a visible conflict.
    const { rows } = await pool.query(
      "SELECT value FROM platform_settings WHERE key = $1",
      [settingKey],
    );
    const current = rows[0]?.value;
    if (typeof current === "string" && isServerSecretEnvelope(current)) {
      try {
        const currentPlaintext = decryptServerSecret(
          current,
          purpose,
          loadCurrentServerEncryptionKey(CURRENT_KEY, NEXT_KEY),
        );
        if (currentPlaintext === plaintext) return plaintext;
      } catch { /* fall through to conflict */ }
    }
    throw new Error(`PLATFORM_SECRET_MIGRATION_CONFLICT:${settingKey}`);
  }
  return plaintext;
}
