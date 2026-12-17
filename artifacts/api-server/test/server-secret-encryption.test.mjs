import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import {
  decryptServerSecret,
  encryptServerSecret,
  loadCurrentServerEncryptionKey,
  loadServerEncryptionKeys,
} from "../src/lib/serverSecretEncryption.ts";
import { encryptBsvWalletKey, decryptBsvWalletKey } from "../src/lib/bsvWalletCrypto.mjs";

test("server secret envelopes use purpose-bound authenticated encryption and key IDs", () => {
  const current = "current-encryption-key-0123456789abcdef";
  const next = "staged-encryption-key-0123456789abcdef";
  const keys = loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: current, NEXT: next });
  const plaintext = "example-secret-that-must-not-be-visible";
  const envelope = encryptServerSecret(plaintext, "test-role", keys);

  assert.match(envelope, /^ora2:[0-9a-f]{16}:/);
  assert.equal(envelope.includes(plaintext), false);
  assert.equal(decryptServerSecret(envelope, "test-role", keys), plaintext);
  assert.throws(() => decryptServerSecret(envelope, "different-role", keys));
  assert.throws(() => decryptServerSecret(envelope, "test-role", [
    ...loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: next }),
  ]));
  const tampered = envelope.split(":");
  tampered[3] = `${tampered[3][0] === "A" ? "B" : "A"}${tampered[3].slice(1)}`;
  assert.throws(() => decryptServerSecret(tampered.join(":"), "test-role", keys));
});

test("new writes require the current key rather than a staged key alone", () => {
  const stagedOnly = loadCurrentServerEncryptionKey("CURRENT", "NEXT", {
    NEXT: "staged-encryption-key-0123456789abcdef",
  });
  assert.deepEqual(stagedOnly, []);
  assert.throws(() => encryptServerSecret("secret", "test-role", stagedOnly));
});

test("internal BSV wallet format carries a key version while old ciphertext remains readable", () => {
  const secret = "bsv-wallet-secret-for-test-only-012345";
  const plaintext = "11".repeat(32);
  const encrypted = encryptBsvWalletKey(plaintext, secret);
  assert.match(encrypted, /^bsv2:[0-9a-f]{16}:/);
  assert.equal(decryptBsvWalletKey(encrypted, secret), plaintext);
  assert.throws(() => decryptBsvWalletKey(encrypted, "wrong-bsv-wallet-key-for-test-only"));

  const legacy = createLegacyBsvCiphertext(plaintext, secret);
  assert.equal(decryptBsvWalletKey(legacy, secret), plaintext);
});

function createLegacyBsvCiphertext(plaintext, secret) {
  const key = scryptSync(secret, "orahdex-bsv-salt-v1", 32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}
