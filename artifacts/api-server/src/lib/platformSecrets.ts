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
