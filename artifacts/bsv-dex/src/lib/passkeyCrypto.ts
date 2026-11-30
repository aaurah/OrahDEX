const LEGACY_PBKDF2_SALT = new TextEncoder().encode("OrahDEX-passkey-wallet-v1");
const LEGACY_PBKDF2_ITERATIONS = 100_000;
const V2_INFO = new TextEncoder().encode("orahdex-passkey-wallet-encryption-v2");
export const PASSKEY_PRF_EVAL_SALT = new TextEncoder().encode("orahdex-passkey-wallet-prf-v2-01");

function buf2b64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function b642buf(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes as Uint8Array<ArrayBuffer>;
}

async function deriveV2Key(prfSecret: ArrayBuffer, salt: Uint8Array<ArrayBuffer>, usage: KeyUsage): Promise<CryptoKey> {
  if (prfSecret.byteLength < 16) throw new Error("The passkey did not provide a valid encryption secret.");
  const baseKey = await crypto.subtle.importKey("raw", prfSecret, { name: "HKDF" }, false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: V2_INFO },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

export function isPrfProtectedPasskeyBackup(encryptedKey: string): boolean {
  return encryptedKey.startsWith("prf2:");
}

/** Encrypt a new wallet secret with WebAuthn PRF output, never the public credential ID. */
export async function encryptPasskeySecret(
  secret: string,
  prfSecret: ArrayBuffer,
): Promise<{ encryptedKey: string; iv: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(16)) as Uint8Array<ArrayBuffer>;
  const iv = crypto.getRandomValues(new Uint8Array(12)) as Uint8Array<ArrayBuffer>;
  const key = await deriveV2Key(prfSecret, salt, "encrypt");
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(secret),
  );
  return { encryptedKey: `prf2:${buf2b64(salt)}:${buf2b64(ciphertext)}`, iv: buf2b64(iv) };
}

/**
 * Decrypt v2 PRF-encrypted wallets and retain read-only compatibility with
 * legacy v1 backups so existing customers can still unlock and migrate them.
 */
export async function decryptPasskeySecret(
  encryptedKey: string,
  iv: string,
  rawId: ArrayBuffer,
  prfSecret?: ArrayBuffer | null,
): Promise<string> {
  let aesKey: CryptoKey;
  let ciphertext: Uint8Array<ArrayBuffer>;

  if (isPrfProtectedPasskeyBackup(encryptedKey)) {
    if (!prfSecret) {
      throw new Error("This wallet needs its synced passkey encryption secret. Try the passkey again on the device that stores it.");
    }
    const [, saltB64, ciphertextB64, ...unexpected] = encryptedKey.split(":");
    if (!saltB64 || !ciphertextB64 || unexpected.length) {
      throw new Error("This passkey wallet backup is invalid.");
    }
    aesKey = await deriveV2Key(prfSecret, b642buf(saltB64), "decrypt");
    ciphertext = b642buf(ciphertextB64);
  } else {
    // v1 compatibility only. Credential IDs are public and must not be used
    // for new encryption; this path exists to unlock existing wallets safely.
    const material = await crypto.subtle.importKey("raw", rawId, { name: "PBKDF2" }, false, ["deriveKey"]);
    aesKey = await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: LEGACY_PBKDF2_SALT, iterations: LEGACY_PBKDF2_ITERATIONS, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    ciphertext = b642buf(encryptedKey);
  }

  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b642buf(iv) }, aesKey, ciphertext);
  return new TextDecoder().decode(plaintext);
}
