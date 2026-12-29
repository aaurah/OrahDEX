import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync } from "node:crypto";
import { verifyPasskeyAttestation } from "../src/lib/passkeyAssertion.ts";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const routes = read("../src/routes/index.ts");
const walletRequestAuth = read("../src/lib/walletRequestAuth.ts");
const adminAuth = read("../src/middleware/adminAuth.ts");
const adminRoutes = read("../src/routes/admin.ts");

// N1: must be on the server-configured origin allowlist (production defaults).
const ORIGIN = "https://orahdex.com";
const CHALLENGE = Buffer.from("registration-challenge-0123456789").toString("base64url");

// Minimal CBOR encoder for attestation fixtures.
function cborHead(major, length) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  const buf = Buffer.alloc(3);
  buf[0] = (major << 5) | 25;
  buf.writeUInt16BE(length, 1);
  return buf;
}
function cbor(value) {
  if (typeof value === "number") {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error("unsupported fixture value");
}

function attestationFixture({ credentialIdBytes, flags = 0x45, challenge = CHALLENGE, origin = ORIGIN } = {}) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = credentialIdBytes ?? Buffer.from("attested-credential-id-0123456789");
  const cose = new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")],
    [-3, Buffer.from(jwk.y, "base64url")],
  ]);
  const credIdLength = Buffer.alloc(2);
  credIdLength.writeUInt16BE(credId.length);
  const authData = Buffer.concat([
    createHash("sha256").update("orahdex.com").digest(),
    Buffer.from([flags]),
    Buffer.alloc(4), // sign count
    Buffer.alloc(16), // AAGUID
    credIdLength,
    credId,
    cbor(cose),
  ]);
  const attestationObject = cbor(new Map([
    ["fmt", "none"],
    ["attStmt", new Map()],
    ["authData", authData],
  ]));
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.create", challenge, origin, crossOrigin: false,
  }));
  const credentialId = credId.toString("base64url");
  return {
    credentialId,
    attestation: {
      id: credentialId,
      rawId: credentialId,
      clientDataJSON: clientDataJSON.toString("base64url"),
      attestationObject: attestationObject.toString("base64url"),
    },
    expectedSpki: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
  };
}

test("AUTH-01 attestation binds credential ID to the authenticator public key", () => {
  const fixture = attestationFixture();
  assert.deepEqual(
    verifyPasskeyAttestation(fixture.credentialId, fixture.attestation, CHALLENGE, ORIGIN),
    { publicKeySpki: fixture.expectedSpki, algorithm: -7, signCount: 0 },
  );
  // Wrong challenge / origin / missing UV+AT flags are rejected.
  assert.throws(() =>
    verifyPasskeyAttestation(fixture.credentialId, fixture.attestation, "wrong-challenge", ORIGIN));
  assert.throws(() =>
    verifyPasskeyAttestation(fixture.credentialId, fixture.attestation, CHALLENGE, "https://attacker.example"));
  const noUv = attestationFixture({ flags: 0x41 });
  assert.throws(() =>
    verifyPasskeyAttestation(noUv.credentialId, noUv.attestation, CHALLENGE, ORIGIN));
  // Claiming a different credential ID than the attested one is rejected.
  const otherId = Buffer.from("someone-elses-credential-id-0000").toString("base64url");
  assert.throws(() =>
    verifyPasskeyAttestation(otherId, { ...fixture.attestation, id: otherId, rawId: otherId }, CHALLENGE, ORIGIN));
});

test("AUTH-01/02/05 backup and transfer trust only registered/stored keys", () => {
  assert.match(routes, /\/passkey\/register"/);
  assert.match(routes, /pk_reg:\$\{credentialId\}/);
  assert.match(routes, /This passkey is not registered for cloud backup/);
  // Client-presented key is never an assertion candidate on its own.
  assert.doesNotMatch(routes, /presentedKey/);
  // N1: per-key backup entries may append for an already-registered key so a
  // squatted fmt:"none" binding cannot block the legitimate owner, but the
  // append goes through the merge policy that never overwrites an entry.
  assert.match(routes, /mergePasskeyBackupEntry\(currentEntries, entry\)/);
  assert.match(routes, /mergePasskeyRegistration\(/);
  // Transfer requires exact stored-entry match and verifies against stored key.
  assert.match(routes, /Transfer data does not match the registered cloud backup/);
  assert.match(routes, /spki: matchedEntry\.publicKeySpki/);
});

test("AUTH-03 QR pairing requires a session-bound wallet signature", () => {
  assert.match(walletRequestAuth, /"connect-session"/);
  assert.match(walletRequestAuth, /connectSessionRequestContext/);
  const put = routes.slice(routes.indexOf('router.put("/connect-session/:token"'));
  assert.match(put, /requireWalletProof/);
  assert.match(put, /resource: "connect-session"/);
  assert.match(put, /already connected/);
});

test("AUTH-04 internal wallet provisioning requires signed ownership", () => {
  assert.match(walletRequestAuth, /"internal-wallet"/);
  for (const kind of ["evm", "bsv"]) {
    assert.match(routes, new RegExp(`resource: "internal-wallet", method: "POST", resourceId: "${kind}"`));
    assert.match(routes, new RegExp(`resource: "internal-wallet", method: "GET", resourceId: "${kind}"`));
  }
});

test("AUTH-06/07 logout revocation fails closed and malformed sessions are deleted", () => {
  assert.doesNotMatch(adminAuth, /best-effort/);
  assert.match(adminAuth, /revocation could not be confirmed/);
  assert.match(adminRoutes, /status\(503\)/);
  assert.match(adminAuth, /malformed admin session row — deleting/);
  assert.doesNotMatch(adminAuth, /malformed admin session row — skipping/);
});
