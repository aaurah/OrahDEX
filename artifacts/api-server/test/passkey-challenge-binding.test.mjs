import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  assertPasskeyChallengeBinding,
  assertPasskeySignCountAdvances,
  parsePasskeyTransferRequestBody,
  passkeyChallengePayloadHash,
} from "../src/lib/passkeyChallengeBinding.ts";

const backup = {
  credentialId: "credential-id-0001",
  encryptedKey: "prf2:encrypted",
  iv: "iv-1",
  address: "0x1111111111111111111111111111111111111111",
  label: "Primary wallet",
};

test("a purpose-bound challenge accepts only its exact operation and payload", () => {
  const stored = {
    purpose: "backup",
    payloadHash: passkeyChallengePayloadHash("backup", backup),
  };
  assert.doesNotThrow(() => assertPasskeyChallengeBinding(stored, "backup", backup));
  assert.throws(
    () => assertPasskeyChallengeBinding(stored, "restore", { credentialId: backup.credentialId }),
    /purpose/,
  );
  assert.throws(
    () => assertPasskeyChallengeBinding(stored, "backup", { ...backup, address: "0x2222222222222222222222222222222222222222" }),
    /payload/,
  );
});

test("challenge payloads reject unsupported fields and malformed transfer key data", () => {
  assert.throws(
    () => passkeyChallengePayloadHash("restore", { credentialId: "credential-id-0001", address: "unexpected" }),
    /unsupported fields/,
  );
  assert.throws(
    () => passkeyChallengePayloadHash("backup", { ...backup, encryptedKey: "legacy-ciphertext" }),
    /PRF-encrypted/,
  );
  assert.throws(
    () => passkeyChallengePayloadHash("transfer", {
      ...backup,
      publicKeySpki: "public-key",
      algorithm: -999,
    }),
    /algorithm/,
  );
});

test("transfer payload binding includes its public key and algorithm", () => {
  const transfer = {
    ...backup,
    publicKeySpki: "spki-value",
    algorithm: -7,
  };
  const stored = {
    purpose: "transfer",
    payloadHash: passkeyChallengePayloadHash("transfer", transfer),
  };
  assert.doesNotThrow(() => assertPasskeyChallengeBinding(stored, "transfer", transfer));
  assert.throws(
    () => assertPasskeyChallengeBinding(stored, "transfer", { ...transfer, algorithm: -257 }),
    /payload/,
  );
});

test("transfer request parsing validates bounded request shape before authorization", () => {
  const input = {
    ...backup,
    publicKeySpki: "spki-value",
    algorithm: -7,
    challengeId: "challenge-1",
    assertion: {
      id: "credential-id-0001",
      rawId: "credential-id-0001",
      clientDataJSON: "client-data",
      authenticatorData: "authenticator-data",
      signature: "signature",
    },
  };
  assert.deepEqual(parsePasskeyTransferRequestBody(input), input);
  assert.equal(parsePasskeyTransferRequestBody({ ...input, algorithm: 0 }), null);
  assert.equal(parsePasskeyTransferRequestBody({ ...input, encryptedKey: "legacy-ciphertext" }), null);
  assert.equal(parsePasskeyTransferRequestBody({ ...input, challengeId: "" }), null);
  assert.equal(parsePasskeyTransferRequestBody({ ...input, assertion: null }), null);
  assert.equal(
    parsePasskeyTransferRequestBody({ ...input, credentialId: "x".repeat(513) }),
    null,
  );
});

test("passkey sign counters must strictly increase when the authenticator reports them", () => {
  assert.doesNotThrow(() => assertPasskeySignCountAdvances(0, 0));
  assert.doesNotThrow(() => assertPasskeySignCountAdvances(4, 5));
  assert.throws(() => assertPasskeySignCountAdvances(5, 5), /did not increase/);
  assert.throws(() => assertPasskeySignCountAdvances(5, 4), /did not increase/);
  assert.throws(() => assertPasskeySignCountAdvances(5, 0), /did not increase/);
  assert.throws(() => assertPasskeySignCountAdvances(0, 0x1_0000_0000), /did not increase/);
});

test("API save, restore, transfer, and registration routes use distinct challenge purposes", async () => {
  const routes = await readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8");
  assert.match(routes, /issuePasskeyBackupChallenge\("registration", \{\}\)/);
  assert.match(routes, /trustedKeys,\s*"backup",\s*backupPayload/);
  assert.match(routes, /"restore",\s*\{\s*credentialId\s*\}/);
  assert.match(routes, /"transfer",\s*\{\s*credentialId,\s*encryptedKey,\s*iv,\s*address,\s*label:\s*payloadLabel,\s*publicKeySpki,\s*algorithm/);
  assert.equal((routes.match(/recordPasskeySignCount\(credentialId,/g) ?? []).length, 3);
});
