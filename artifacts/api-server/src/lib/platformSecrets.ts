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

/** Plaintext values are accepted only for compatibility with unmigrated rows. */
export function decryptPlatformSecret(settingKey: string, value: string): string {
  if (!isServerSecretEnvelope(value)) return value;
  return decryptServerSecret(
    value,
    `platform-setting:${settingKey}`,
    loadServerEncryptionKeys(CURRENT_KEY, NEXT_KEY),
  );
}

export function isPlatformSecretConfigured(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}
