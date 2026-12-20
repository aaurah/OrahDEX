import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { verifyPasskeyAssertionSignature } from "../src/lib/passkeyAssertion.ts";

// N1: must be on the server-configured origin allowlist (production defaults).
const ORIGIN = "https://orahdex.com";
const RP_ID = "orahdex.com";
const CHALLENGE = Buffer.from("one-time-server-challenge").toString("base64url");

function createProof({ challenge = CHALLENGE, flags = 0x05, origin = ORIGIN } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credentialId = Buffer.from("sample-discoverable-credential-id").toString("base64url");
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.get",
    challenge,
    origin,
  }));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update(RP_ID).digest(),
    Buffer.from([flags]),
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
    { publicKeySpki: fixture.expectedPublicKey.spki, algorithm: -7 },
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
