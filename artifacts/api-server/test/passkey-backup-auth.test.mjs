import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { verifyPasskeyAssertionSignature } from "../src/lib/passkeyAssertion.ts";

// N1: must be on the server-configured origin allowlist (production defaults).
const ORIGIN = "https://orahdex.com";
const RP_ID = "orahdex.com";
const CHALLENGE = Buffer.from("one-time-server-challenge").toString("base64url");

function createProof({ challenge = CHALLENGE, flags = 0x05, origin = ORIGIN, signCount = 0 } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credentialId = Buffer.from("sample-discoverable-credential-id").toString("base64url");
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.get",
    challenge,
    origin,
    crossOrigin: false,
  }));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update(RP_ID).digest(),
    Buffer.from([flags]),
    Buffer.from([0, 0, (signCount >> 8) & 0xff, signCount & 0xff]),
  ]);
  const signedData = Buffer.concat([
    authenticatorData,
    createHash("sha256").update(clientDataJSON).digest(),
  ]);
  const signature = sign("sha256", signedData, privateKey);
  return {
    proof: {
      challengeId: "unused-in-pure-verification",
      credentialId,
      assertion: {
        id: credentialId,
        rawId: credentialId,
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: authenticatorData.toString("base64url"),
        signature: signature.toString("base64url"),
      },
    },
    requestOrigin: origin,
    expectedPublicKey: {
      spki: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      algorithm: -7,
    },
  };
}

test("passkey backup assertion requires the matching challenge, origin, RP ID, UV, and signature", () => {
  const fixture = createProof();
  assert.deepEqual(
    verifyPasskeyAssertionSignature(fixture.proof, CHALLENGE, fixture.requestOrigin, fixture.expectedPublicKey),
    { publicKeySpki: fixture.expectedPublicKey.spki, algorithm: -7, signCount: 0 },
  );

  assert.throws(() =>
    verifyPasskeyAssertionSignature(fixture.proof, "wrong-challenge", fixture.requestOrigin, fixture.expectedPublicKey),
  );
  assert.throws(() =>
    verifyPasskeyAssertionSignature(fixture.proof, CHALLENGE, "https://attacker.example", fixture.expectedPublicKey),
  );
  const withoutUserVerification = createProof({ flags: 0x01 });
  assert.throws(() =>
    verifyPasskeyAssertionSignature(
      withoutUserVerification.proof,
      CHALLENGE,
      ORIGIN,
      withoutUserVerification.expectedPublicKey,
    ),
  );
});

test("passkey assertions return the signed authenticator counter", () => {
  const fixture = createProof({ signCount: 513 });
  assert.equal(
    verifyPasskeyAssertionSignature(
      fixture.proof, CHALLENGE, fixture.requestOrigin, fixture.expectedPublicKey,
    ).signCount,
    513,
  );
});

test("passkey backup assertion rejects modified signed authenticator data", () => {
  const fixture = createProof();
  const tampered = structuredClone(fixture.proof);
  const authData = Buffer.from(tampered.assertion.authenticatorData, "base64url");
  authData[32] = 0x01;
  tampered.assertion.authenticatorData = authData.toString("base64url");
  assert.throws(() =>
    verifyPasskeyAssertionSignature(tampered, CHALLENGE, fixture.requestOrigin, fixture.expectedPublicKey),
  );
});

function createRsaProof(modulusLength) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength,
    publicExponent: 0x10001,
  });
  const credentialId = Buffer.from(`rsa-${modulusLength}-credential`).toString("base64url");
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.get",
    challenge: CHALLENGE,
    origin: ORIGIN,
    crossOrigin: false,
  }));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update(RP_ID).digest(),
    Buffer.from([0x05]),
    Buffer.alloc(4),
  ]);
  const signedData = Buffer.concat([
    authenticatorData,
    createHash("sha256").update(clientDataJSON).digest(),
  ]);
  const signature = sign("sha256", signedData, privateKey);
  return {
    proof: {
      challengeId: "unused-in-pure-verification",
      credentialId,
      assertion: {
        id: credentialId,
        rawId: credentialId,
        clientDataJSON: clientDataJSON.toString("base64url"),
        authenticatorData: authenticatorData.toString("base64url"),
        signature: signature.toString("base64url"),
      },
    },
    expectedPublicKey: {
      spki: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      algorithm: -257,
    },
  };
}

test("RSA passkey assertions accept 2048-bit keys and reject 1024-bit keys", () => {
  const strong = createRsaProof(2048);
  assert.equal(
    verifyPasskeyAssertionSignature(strong.proof, CHALLENGE, ORIGIN, strong.expectedPublicKey).algorithm,
    -257,
  );
  const weak = createRsaProof(1024);
  assert.throws(
    () => verifyPasskeyAssertionSignature(weak.proof, CHALLENGE, ORIGIN, weak.expectedPublicKey),
    /2048 bits/,
  );
});
