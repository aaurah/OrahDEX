import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  isAllowedPasskeyOrigin,
  verifyPasskeyAssertionSignature,
  verifyPasskeyAttestation,
} from "../src/lib/passkeyAssertion.ts";
import { getAllowedOrigins } from "../src/lib/corsOrigins.ts";
import {
  findPasskeyBackupEntry,
  MAX_BACKUP_ENTRIES_PER_CREDENTIAL,
  MAX_REGISTERED_KEYS_PER_CREDENTIAL,
  mergePasskeyBackupEntry,
  mergePasskeyRegistration,
  parsePasskeyBackupEntries,
  parsePasskeyRegistration,
  passkeyKeyFingerprint,
  PasskeyCapacityError,
  serializePasskeyBackup,
  serializePasskeyRegistration,
  STALE_PROVISIONAL_KEY_MS,
} from "../src/lib/passkeyRegistration.ts";

const routes = readFileSync(new URL("../src/routes/index.ts", import.meta.url), "utf8");
const PROD = getAllowedOrigins({ NODE_ENV: "production" });
const CHALLENGE = Buffer.from("n1-server-challenge-0123456789ab").toString("base64url");
const VICTIM_CREDENTIAL_ID = Buffer.from("victim-credential-id-0123456789");

// Minimal CBOR encoder for attestation fixtures (fmt:"none", unsigned).
function cborHead(major, length) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  const buf = Buffer.alloc(3);
  buf[0] = (major << 5) | 25;
  buf.writeUInt16BE(length, 1);
  return buf;
}
function cbor(value) {
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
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

/** Fabricate a fmt:"none" registration exactly as a squatter (or a real authenticator) would present it. */
function registrationFixture({ credentialIdBytes = VICTIM_CREDENTIAL_ID, origin = "https://orahdex.com", rpId = "orahdex.com" } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")],
    [-3, Buffer.from(jwk.y, "base64url")],
  ]);
  const credIdLength = Buffer.alloc(2);
  credIdLength.writeUInt16BE(credentialIdBytes.length);
  const authData = Buffer.concat([
    createHash("sha256").update(rpId).digest(),
    Buffer.from([0x45]), // UP + UV + AT
    Buffer.alloc(4),
    Buffer.alloc(16),
    credIdLength,
    credentialIdBytes,
    cbor(cose),
  ]);
  const attestationObject = cbor(new Map([
    ["fmt", "none"],
    ["attStmt", new Map()],
    ["authData", authData],
  ]));
  const credentialId = credentialIdBytes.toString("base64url");
  return {
    credentialId,
    privateKey,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    attestation: {
      id: credentialId,
      rawId: credentialId,
      clientDataJSON: Buffer.from(JSON.stringify({
        type: "webauthn.create", challenge: CHALLENGE, origin, crossOrigin: false,
      })).toString("base64url"),
      attestationObject: attestationObject.toString("base64url"),
    },
  };
}

function assertionProof(fixture, { origin = "https://orahdex.com", rpId = "orahdex.com" } = {}) {
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.get", challenge: CHALLENGE, origin, crossOrigin: false,
  }));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update(rpId).digest(),
    Buffer.from([0x05]), // UP + UV
    Buffer.alloc(4),
  ]);
  const signature = sign(
    "sha256",
    Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]),
    fixture.privateKey,
  );
  return {
    challengeId: "unused-in-pure-verification",
    credentialId: fixture.credentialId,
    assertion: {
      id: fixture.credentialId,
      rawId: fixture.credentialId,
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authenticatorData.toString("base64url"),
      signature: signature.toString("base64url"),
    },
  };
}

test("N1 forged origin is rejected even when the Origin header is spoofed to match", () => {
  // Attacker fabricates clientData for their own origin and sets the Origin
  // header to the same value; header reflection previously accepted this.
  const forged = registrationFixture({ origin: "https://attacker.example", rpId: "attacker.example" });
  assert.throws(
    () => verifyPasskeyAttestation(forged.credentialId, forged.attestation, CHALLENGE, "https://attacker.example", PROD),
    /origin is not allowed/,
  );
  const proof = assertionProof(forged, { origin: "https://attacker.example", rpId: "attacker.example" });
  assert.throws(
    () => verifyPasskeyAssertionSignature(proof, CHALLENGE, "https://attacker.example", { spki: forged.spki, algorithm: -7 }, PROD),
    /origin is not allowed/,
  );
  // Non-allowlisted subdomain and plain HTTP are not trusted in production.
  const subdomain = registrationFixture({ origin: "https://wallet.orahdex.com" });
  assert.throws(
    () => verifyPasskeyAttestation(subdomain.credentialId, subdomain.attestation, CHALLENGE, "https://wallet.orahdex.com", PROD),
    /origin is not allowed/,
  );
  assert.equal(isAllowedPasskeyOrigin("http://orahdex.com", PROD), false);
  assert.equal(isAllowedPasskeyOrigin("https://orahdex.com.evil.example", PROD), false);
  assert.equal(isAllowedPasskeyOrigin(undefined, PROD), false);
});

test("N1 allowlisted origins work; operator config and dev opt-in are honoured, production fails closed", () => {
  for (const origin of ["https://orahdex.com", "https://www.orahdex.com"]) {
    const fixture = registrationFixture({ origin });
    assert.deepEqual(
      verifyPasskeyAttestation(fixture.credentialId, fixture.attestation, CHALLENGE, origin, PROD),
      { publicKeySpki: fixture.spki, algorithm: -7, signCount: 0 },
    );
  }
  // An operator-configured origin (ALLOWED_ORIGINS) becomes trusted...
  const configured = registrationFixture({ origin: "https://wallet.orahdex.com" });
  assert.equal(
    verifyPasskeyAttestation(
      configured.credentialId, configured.attestation, CHALLENGE, "https://wallet.orahdex.com",
      getAllowedOrigins({ NODE_ENV: "production", ALLOWED_ORIGINS: "https://wallet.orahdex.com" }),
    ).publicKeySpki,
    configured.spki,
  );
  // ...and then the production defaults no longer are (config replaces them).
  assert.equal(
    isAllowedPasskeyOrigin("https://orahdex.com", getAllowedOrigins({
      NODE_ENV: "production", ALLOWED_ORIGINS: "https://wallet.orahdex.com",
    })),
    false,
  );
  // Localhost: rejected in production, rejected in development without the
  // existing ALLOW_DEV_CORS_ORIGINS opt-in, allowed with it outside prod.
  const local = registrationFixture({ origin: "http://localhost:5173", rpId: "localhost" });
  assert.throws(
    () => verifyPasskeyAttestation(local.credentialId, local.attestation, CHALLENGE, "http://localhost:5173", PROD),
    /origin is not allowed/,
  );
  assert.throws(
    () => verifyPasskeyAttestation(local.credentialId, local.attestation, CHALLENGE, "http://localhost:5173", getAllowedOrigins({ NODE_ENV: "development" })),
    /origin is not allowed/,
  );
  assert.equal(
    verifyPasskeyAttestation(local.credentialId, local.attestation, CHALLENGE, "http://localhost:5173", getAllowedOrigins({
      NODE_ENV: "development", ALLOW_DEV_CORS_ORIGINS: "true",
    })).publicKeySpki,
    local.spki,
  );
  // Misconfigured production allowlist (localhost) is rejected by the shared
  // config parser, and passkeyBackupAuth turns that into an empty allowlist:
  // fails closed, never reflects.
  assert.throws(() => getAllowedOrigins({
    NODE_ENV: "production", ALLOWED_ORIGINS: "http://localhost:8080",
  }), /cannot include localhost/);
  assert.equal(isAllowedPasskeyOrigin("http://localhost:8080", []), false);
});

test("N1 squat-then-legitimate: provisional binding cannot block owner registration, backup or restore", () => {
  const squatter = registrationFixture(); // attacker key, victim credentialId, allowlisted origin claim
  const owner = registrationFixture(); // real credential key, same credentialId
  assert.notEqual(squatter.spki, owner.spki);

  // fmt:"none" is unsigned, so both registrations verify; the defence is
  // that neither is exclusive. Squatter first, owner second: no 409.
  const squatterKey = verifyPasskeyAttestation(
    squatter.credentialId, squatter.attestation, CHALLENGE, "https://orahdex.com", PROD);
  const ownerKey = verifyPasskeyAttestation(
    owner.credentialId, owner.attestation, CHALLENGE, "https://orahdex.com", PROD);
  let registration = mergePasskeyRegistration([], squatterKey, { now: 1_000 });
  registration = mergePasskeyRegistration(registration.keys, ownerKey, { now: 2_000 });
  assert.equal(registration.keys.length, 2);
  // Idempotent re-registration does not refresh age or duplicate.
  const again = mergePasskeyRegistration(registration.keys, ownerKey, { now: 9_999 });
  assert.equal(again.added, false);
  assert.equal(again.keys.find((k) => k.publicKeySpki === owner.spki).registeredAt, 2_000);
  // Round-trips through storage, and legacy single-key rows still parse.
  assert.equal(
    parsePasskeyRegistration(serializePasskeyRegistration(owner.credentialId, registration.keys)).length, 2);
  assert.equal(
    parsePasskeyRegistration(JSON.stringify({ credentialId: "x", ...ownerKey, registeredAt: 5 })).length, 1);

  // Squatter saves junk backup first; owner's backup still appends per-key.
  const junk = {
    publicKeySpki: squatter.spki, algorithm: -7,
    encryptedKey: "prf2:junk", iv: "junk-iv", address: "0xjunk", savedAt: 1_000,
  };
  const real = {
    publicKeySpki: owner.spki, algorithm: -7,
    encryptedKey: "prf2:real", iv: "real-iv", address: "0xreal", savedAt: 2_000,
  };
  let backup = mergePasskeyBackupEntry([], junk);
  backup = mergePasskeyBackupEntry(backup.entries, real);
  assert.equal(backup.entries.length, 2);
  const stored = parsePasskeyBackupEntries(serializePasskeyBackup(owner.credentialId, backup.entries));
  assert.equal(stored.length, 2);

  // Owner assertion verifies against the owner key and selects only the
  // owner's entry; squatter assertion cannot verify as the owner and can
  // only ever select the junk entry.
  const ownerProof = assertionProof(owner);
  assert.deepEqual(
    verifyPasskeyAssertionSignature(ownerProof, CHALLENGE, "https://orahdex.com", { spki: ownerKey.publicKeySpki, algorithm: ownerKey.algorithm }, PROD),
    ownerKey,
  );
  assert.equal(findPasskeyBackupEntry(stored, ownerKey).encryptedKey, "prf2:real");
  const squatterProof = assertionProof(squatter);
  assert.throws(() =>
    verifyPasskeyAssertionSignature(squatterProof, CHALLENGE, "https://orahdex.com", { spki: ownerKey.publicKeySpki, algorithm: ownerKey.algorithm }, PROD));
  assert.equal(findPasskeyBackupEntry(stored, squatterKey).encryptedKey, "prf2:junk");

  // Same-key overwrite is still refused; identical re-save is idempotent.
  assert.throws(
    () => mergePasskeyBackupEntry(stored, { ...real, encryptedKey: "prf2:evil" }),
    /cannot be overwritten/,
  );
  assert.equal(mergePasskeyBackupEntry(stored, real).added, false);
});

test("F-01/R17-4 capacity caps bound abuse; provisional evicted, backed-up never", () => {
  const now = 100 * STALE_PROVISIONAL_KEY_MS;
  const fresh = Array.from({ length: MAX_REGISTERED_KEYS_PER_CREDENTIAL }, (_, i) => ({
    publicKeySpki: `key-${i}`, algorithm: -7, registeredAt: now,
  }));
  const freshMerged = mergePasskeyRegistration(fresh, { publicKeySpki: "owner", algorithm: -7 }, { now });
  assert.equal(freshMerged.added, true);
  assert.equal(freshMerged.keys.length, MAX_REGISTERED_KEYS_PER_CREDENTIAL);
  assert.equal(freshMerged.evicted.publicKeySpki, "key-0");
  // A stale provisional key with no backup can be evicted for the owner...
  const stale = fresh.map((key, i) => (i === 0 ? { ...key, registeredAt: now - STALE_PROVISIONAL_KEY_MS - 1 } : key));
  const merged = mergePasskeyRegistration(stale, { publicKeySpki: "owner", algorithm: -7 }, { now });
  assert.equal(merged.added, true);
  assert.equal(merged.evicted.publicKeySpki, "key-0");
  // R17-4: keys with backups are protected — a full protected set refuses a
  // new provisional registration instead of evicting the oldest backup.
  assert.throws(
    () => mergePasskeyRegistration(stale, { publicKeySpki: "owner", algorithm: -7 }, {
      now,
      keysWithBackup: new Set(stale.map((k) => passkeyKeyFingerprint(k))),
    }),
    (err) => err instanceof PasskeyCapacityError && /evict a backed-up or owner-bound/.test(err.message),
  );
  const fullBackup = Array.from({ length: MAX_BACKUP_ENTRIES_PER_CREDENTIAL }, (_, i) => ({
    publicKeySpki: `key-${i}`, algorithm: -7,
    encryptedKey: "prf2:x", iv: "iv", address: "0x0", savedAt: i,
  }));
  assert.throws(
    () => mergePasskeyBackupEntry(fullBackup, {
      publicKeySpki: "owner", algorithm: -7, encryptedKey: "prf2:real", iv: "iv", address: "0x1",
    }),
    PasskeyCapacityError,
  );
  // ...while the already-backed-up owner re-saving identical data at cap
  // stays idempotent.
  assert.equal(mergePasskeyBackupEntry(fullBackup, { ...fullBackup[0] }).added, false);
});

test("N1 routes use the provisional policy and never 409 a different registered key", () => {
  assert.doesNotMatch(routes, /already registered to a different passkey/);
  assert.match(routes, /mergePasskeyRegistration\(/);
  assert.match(routes, /mergePasskeyBackupEntry\(currentEntries, entry\)/);
  // Registration keys remain trusted for backup even when a backup exists,
  // so a squatter's junk entry cannot lock the owner out of appending.
  assert.match(routes, /\.\.\.registeredKeys\.map/);
  assert.match(routes, /pg_advisory_xact_lock/);
});
