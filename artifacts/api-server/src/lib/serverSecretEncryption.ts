import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

const ENVELOPE_PREFIX = "ora2";

export interface ServerEncryptionKey {
  secret: string;
  id: string;
}

export function loadServerEncryptionKeys(
  currentName: string,
  nextName: string,
  env: NodeJS.ProcessEnv = process.env,
): ServerEncryptionKey[] {
  const values = [env[currentName], env[nextName]]
    .map(value => value?.trim() ?? "")
    .filter(Boolean);
  const keys = values.map(secret => ({
    secret,
    id: createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 16),
  }));
  if (new Set(keys.map(key => key.id)).size !== keys.length) {
    throw new Error("Current and staged encryption keys must be different.");
  }
  return keys;
}

export function loadCurrentServerEncryptionKey(
  currentName: string,
  nextName: string,
  env: NodeJS.ProcessEnv = process.env,
): ServerEncryptionKey[] {
  if (!env[currentName]?.trim()) return [];
  return loadServerEncryptionKeys(currentName, nextName, env).slice(0, 1);
}

function derivePurposeKey(secret: string, purpose: string): Buffer {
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

function aad(purpose: string, keyId: string): Buffer {
  return Buffer.from(`${ENVELOPE_PREFIX}:${purpose}:${keyId}`, "utf8");
}

export function encryptServerSecret(
  plaintext: string,
  purpose: string,
  keys: ServerEncryptionKey[],
): string {
  const current = keys[0];
  if (!current) throw new Error(`No encryption key is configured for ${purpose}.`);
  const iv = randomBytes(12);
  // Random per-envelope ID: the envelope must not expose a hash of the key
  // material (a human-chosen secret would be open to offline guessing).
  const envelopeKeyId = randomBytes(8).toString("hex");
  const cipher = createCipheriv("aes-256-gcm", derivePurposeKey(current.secret, purpose), iv);
  cipher.setAAD(aad(purpose, envelopeKeyId));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [
    ENVELOPE_PREFIX,
    envelopeKeyId,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

export function decryptServerSecret(
  envelope: string,
  purpose: string,
  keys: ServerEncryptionKey[],
): string {
  const [version, keyId, ivText, tagText, encryptedText, ...extra] = envelope.split(":");
  if (
    version !== ENVELOPE_PREFIX ||
    !keyId || !ivText || !tagText || !encryptedText ||
    extra.length > 0 ||
    !/^[0-9a-f]{16}$/.test(keyId)
  ) {
    throw new Error(`Invalid encrypted ${purpose} value.`);
  }
  const iv = Buffer.from(ivText, "base64url");
  const tag = Buffer.from(tagText, "base64url");
  const ciphertext = Buffer.from(encryptedText, "base64url");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error(`Invalid encrypted ${purpose} value.`);
  }
  // The envelope ID is random, so try each configured key. Authenticated
  // decryption fails closed for every key that does not match.
  for (const key of keys) {
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        derivePurposeKey(key.secret, purpose),
        iv,
      );
      decipher.setAAD(aad(purpose, keyId));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      // Try the next configured key.
    }
  }
  throw new Error(`Required encryption key for ${purpose} is not configured.`);
}

export function isServerSecretEnvelope(value: string): boolean {
  return value.startsWith(`${ENVELOPE_PREFIX}:`);
}
