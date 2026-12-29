import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { verifyPasskeyAssertionSignature } from "../src/lib/passkeyAssertion.ts";
import { parsePasskeyRestoreRequestBody } from "../src/lib/passkeyChallengeBinding.ts";

// Copilot PR #190 review: HC-01, PK-01, PK-02 + CodeQL
// user-controlled-bypass at routes/index.ts restore gate.

const ORIGIN = "https://orahdex.com";
const CHALLENGE = Buffer.from("one-time-server-challenge").toString("base64url");

function createProof(crossOrigin) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credentialId = Buffer.from("sample-discoverable-credential-id").toString("base64url");
  const clientData = { type: "webauthn.get", challenge: CHALLENGE, origin: ORIGIN };
  if (crossOrigin !== undefined) clientData.crossOrigin = crossOrigin;
  const clientDataJSON = Buffer.from(JSON.stringify(clientData));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update("orahdex.com").digest(),
    Buffer.from([0x05]),
    Buffer.from([0, 0, 0, 0]),
  ]);
  const signature = sign("sha256", Buffer.concat([
    authenticatorData,
    createHash("sha256").update(clientDataJSON).digest(),
  ]), privateKey);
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
      algorithm: -7,
    },
  };
}

test("PK-01: crossOrigin absent or false accepted, true or non-boolean rejected", () => {
  for (const value of [undefined, false]) {
    const f = createProof(value);
    assert.equal(
      verifyPasskeyAssertionSignature(f.proof, CHALLENGE, ORIGIN, f.expectedPublicKey).algorithm,
      -7,
    );
  }
  for (const value of [true, "false", 0, null]) {
    const f = createProof(value);
    assert.throws(() =>
      verifyPasskeyAssertionSignature(f.proof, CHALLENGE, ORIGIN, f.expectedPublicKey),
    );
  }
});

test("HC-01/PK-02/CodeQL source guards", async () => {
  const app = await readFile(new URL("../../bsv-dex/src/App.tsx", import.meta.url), "utf8");
  const chooser = await readFile(
    new URL("../../bsv-dex/src/components/WalletChooserDialog.tsx", import.meta.url), "utf8");
  const handcash = await readFile(new URL("../src/routes/handcash.ts", import.meta.url), "utf8");
  const index = await readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8");

  // Unpredictable state generated, stored with issue time, sent to server.
  assert.match(chooser, /crypto\.getRandomValues\(stateBytes\)/);
  assert.match(chooser, /handcash\/auth-url\?state=/);
  assert.match(chooser, /JSON\.stringify\(\{ state: handCashState, issuedAt: Date\.now\(\) \}\)/);
  // Server fails closed without valid state and forwards it via SDK.
  assert.match(handcash, /\^\[A-Za-z0-9_-\]\{43,64\}\$/);
  assert.match(handcash, /getRedirectionUrl\(\{ state \}\)/);
  // Callback: exact state equality, future/expired rejected, consumed once.
  assert.match(app, /callbackState === pending\.state/);
  assert.match(app, /pending\.issuedAt <= now \+ 60 \* 1000/);
  assert.match(app, /now - pending\.issuedAt <= 10 \* 60 \* 1000/);
  assert.ok(app.indexOf('localStorage.removeItem("orahdex-handcash-pending")') <
    app.indexOf("callbackState === pending.state"));
  assert.doesNotMatch(app, /Number\(localStorage\.getItem\("orahdex-handcash-pending"\)/);

  // PK-02: one transaction + credential advisory lock + strpos match.
  assert.match(index, /pg_advisory_xact_lock\(hashtext\(\$1\)\)", \[`pk_tc:\$\{credentialId\}`\]/);
  assert.match(index, /strpos\(value, \$1\) > 0/);
  assert.doesNotMatch(index, /value LIKE \$1/);

  // CodeQL 9333 restore gate: parsed by middleware, handler never
  // branches on raw user-controlled proof fields.
  assert.match(index, /requirePasskeyRestoreRequest/);
  assert.match(index, /parsePasskeyRestoreRequestBody\(req\.body\)/);
  assert.doesNotMatch(index, /assertionShapeOk/);
  // HC-02: no legacy timestamp fallback for callback binding.
  assert.match(app, /no legacy fallback resolver/);
});

test("CodeQL 9333: restore proof parser accepts only strict shape", () => {
  const credentialId = Buffer.from("sample-discoverable-credential-id").toString("base64url");
  const good = {
    credentialId,
    challengeId: "a".repeat(43),
    assertion: {
      id: credentialId, rawId: credentialId,
      clientDataJSON: "e30", authenticatorData: "AA", signature: "AA",
    },
  };
  assert.equal(parsePasskeyRestoreRequestBody(good)?.credentialId, credentialId);
  for (const bad of [
    null, {}, { ...good, challengeId: "short" }, { ...good, challengeId: 42 },
    { ...good, credentialId: "has:colon:namespace" },
    { ...good, assertion: { ...good.assertion, id: "other-credential-id-1234" } },
    { ...good, assertion: { ...good.assertion, signature: "" } },
    { ...good, assertion: "yes" },
  ]) {
    assert.equal(parsePasskeyRestoreRequestBody(bad), null);
  }
});
