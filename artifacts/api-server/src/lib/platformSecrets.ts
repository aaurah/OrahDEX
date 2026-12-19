import { pool } from "@workspace/db";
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
      void pool.query(
        "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
        [encrypted, settingKey, value],
      ).catch(() => undefined);
    } catch {
      // No encryption key configured: keep the row readable until keys are set.
    }
    return value;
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
  const plaintext = isServerSecretEnvelope(value)
    ? decryptServerSecret(value, `platform-setting:${settingKey}`, loadServerEncryptionKeys(CURRENT_KEY, NEXT_KEY))
    : value;
  const reencrypted = encryptPlatformSecret(settingKey, plaintext);
  const { rowCount } = await pool.query(
    "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
    [reencrypted, settingKey, value],
  );
  if (rowCount !== 1) {
    throw new Error(`PLATFORM_SECRET_MIGRATION_CONFLICT:${settingKey}`);
  }
  return plaintext;
}
