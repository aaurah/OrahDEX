import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/passkeyCrypto.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const exports = {};
vm.runInNewContext(compiled, {
  exports,
  crypto: webcrypto,
  btoa: (value) => Buffer.from(value, "binary").toString("base64"),
  atob: (value) => Buffer.from(value, "base64").toString("binary"),
  TextEncoder,
  TextDecoder,
});

test("new passkey backups decrypt from PRF output, not credential ID", async () => {
  const prfSecret = webcrypto.getRandomValues(new Uint8Array(32)).buffer;
  const rawId = webcrypto.getRandomValues(new Uint8Array(32)).buffer;
  const otherCredentialId = webcrypto.getRandomValues(new Uint8Array(32)).buffer;
  const encrypted = await exports.encryptPasskeySecret("sample recovery phrase", prfSecret);

  assert.match(encrypted.encryptedKey, /^prf2:/);
  assert.equal(
    await exports.decryptPasskeySecret(encrypted.encryptedKey, encrypted.iv, rawId, prfSecret),
    "sample recovery phrase",
  );
  assert.equal(
    await exports.decryptPasskeySecret(encrypted.encryptedKey, encrypted.iv, otherCredentialId, prfSecret),
    "sample recovery phrase",
  );
  await assert.rejects(
    exports.decryptPasskeySecret(encrypted.encryptedKey, encrypted.iv, rawId),
    /synced passkey encryption secret/,
  );
  await assert.rejects(
    exports.decryptPasskeySecret(
      encrypted.encryptedKey,
      encrypted.iv,
      rawId,
      webcrypto.getRandomValues(new Uint8Array(32)).buffer,
    ),
  );
});

test("legacy v1 backups remain readable for recovery", async () => {
  const rawId = webcrypto.getRandomValues(new Uint8Array(32)).buffer;
  const material = await webcrypto.subtle.importKey("raw", rawId, { name: "PBKDF2" }, false, ["deriveKey"]);
  const salt = new TextEncoder().encode("OrahDEX-passkey-wallet-v1");
  const key = await webcrypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await webcrypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode("legacy wallet secret"),
  );
  const encoded = (bytes) => Buffer.from(bytes).toString("base64");

  assert.equal(
    await exports.decryptPasskeySecret(encoded(ciphertext), encoded(iv), rawId),
    "legacy wallet secret",
  );
});
