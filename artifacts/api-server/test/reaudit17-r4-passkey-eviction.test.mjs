import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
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
} from "../src/lib/passkeyRegistration.ts";

// R17-4: squatter churn with fabricated fmt:"none" keys must not evict the
// owner's backed-up entry. Fixtures mirror passkey-registration-n1.test.mjs:
// real EC keys, unsigned fmt:"none" attestation claiming an allowlisted
// origin — exactly what a squatter (or the real authenticator) presents.
const PROD = getAllowedOrigins({ NODE_ENV: "production" });
const CHALLENGE = Buffer.from("r17-4-server-challenge-012345678").toString("base64url");
const CREDENTIAL_ID_BYTES = Buffer.from("victim-credential-id-0123456789");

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

function registrationFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, "base64url")],
    [-3, Buffer.from(jwk.y, "base64url")],
  ]);
  const credIdLength = Buffer.alloc(2);
  credIdLength.writeUInt16BE(CREDENTIAL_ID_BYTES.length);
  const authData = Buffer.concat([
    createHash("sha256").update("orahdex.com").digest(),
    Buffer.from([0x45]), // UP + UV + AT
    Buffer.alloc(4),
    Buffer.alloc(16),
    credIdLength,
    CREDENTIAL_ID_BYTES,
    cbor(cose),
  ]);
  const credentialId = CREDENTIAL_ID_BYTES.toString("base64url");
  return {
    credentialId,
    privateKey,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    attestation: {
      id: credentialId,
      rawId: credentialId,
      clientDataJSON: Buffer.from(JSON.stringify({
        type: "webauthn.create", challenge: CHALLENGE, origin: "https://orahdex.com", crossOrigin: false,
      })).toString("base64url"),
      attestationObject: cbor(new Map([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ])).toString("base64url"),
    },
  };
}

function verifiedKey(fixture) {
  return verifyPasskeyAttestation(
    fixture.credentialId, fixture.attestation, CHALLENGE, "https://orahdex.com", PROD);
}

function backupEntry(fixture, savedAt) {
  return {
    publicKeySpki: fixture.spki,
    algorithm: -7,
    encryptedKey: `prf2:${fixture.spki.slice(0, 16)}`,
    iv: "iv",
    address: "0xowner",
    savedAt,
  };
}

test("R17-4 squatter register+backup churn cannot evict the owner's backup", () => {
  const owner = registrationFixture();
  const ownerKey = verifiedKey(owner);
  let keys = mergePasskeyRegistration([], ownerKey, { now: 1_000 }).keys;
  let entries = mergePasskeyBackupEntry([], backupEntry(owner, 1_000)).entries;

  // Sustained churn: twice the cap in fabricated keys, each register+backup,
  // mirroring the route (keysWithBackup from stored backup entries).
  let registrationRefusals = 0;
  let backupRefusals = 0;
  for (let i = 0; i < 2 * MAX_BACKUP_ENTRIES_PER_CREDENTIAL; i++) {
    const squatter = registrationFixture();
    const squatterKey = verifiedKey(squatter); // fmt:"none" verifies; tier is what protects
    try {
      keys = mergePasskeyRegistration(keys, squatterKey, {
        now: 2_000 + i,
        keysWithBackup: new Set(entries.map(passkeyKeyFingerprint)),
      }).keys;
    } catch (err) {
      assert.ok(err instanceof PasskeyCapacityError, String(err));
      assert.match(err.message, /evict a backed-up or owner-bound/);
      registrationRefusals++;
      continue;
    }
    try {
      entries = mergePasskeyBackupEntry(entries, backupEntry(squatter, 2_000 + i)).entries;
    } catch (err) {
      assert.ok(err instanceof PasskeyCapacityError, String(err));
      assert.match(err.message, /evict a backed-up or owner-bound/);
      backupRefusals++;
    }
    assert.ok(keys.length <= MAX_REGISTERED_KEYS_PER_CREDENTIAL);
    assert.ok(entries.length <= MAX_BACKUP_ENTRIES_PER_CREDENTIAL);
  }

  // Caps filled with protected entries, further provisional churn refused —
  // and the owner's key + encrypted backup survived every round.
  assert.ok(registrationRefusals > 0, "expected registration refusals at protected cap");
  // Registration refuses first once every key is backed-up, so a churned
  // squatter never reaches backup; a direct provisional save at the full
  // protected backup cap is refused too.
  assert.equal(backupRefusals, 0);
  assert.throws(
    () => mergePasskeyBackupEntry(entries, backupEntry(registrationFixture(), 999_999)),
    (err) => err instanceof PasskeyCapacityError && /evict a backed-up or owner-bound/.test(err.message),
  );
  assert.ok(keys.some((k) => k.publicKeySpki === owner.spki), "owner key evicted");
  const stored = parsePasskeyBackupEntries(serializePasskeyBackup(owner.credentialId, entries));
  assert.equal(findPasskeyBackupEntry(stored, ownerKey).encryptedKey, backupEntry(owner, 0).encryptedKey);

  // Positive control at cap: owner re-register and identical re-save are
  // idempotent, and the owner assertion still selects only the owner entry.
  const reRegistered = mergePasskeyRegistration(keys, ownerKey, {
    now: 999_999,
    keysWithBackup: new Set(entries.map(passkeyKeyFingerprint)),
  });
  assert.equal(reRegistered.added, false);
  assert.equal(mergePasskeyBackupEntry(entries, backupEntry(owner, 999_999)).added, false);
  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.get", challenge: CHALLENGE, origin: "https://orahdex.com", crossOrigin: false,
  }));
  const authenticatorData = Buffer.concat([
    createHash("sha256").update("orahdex.com").digest(),
    Buffer.from([0x05]),
    Buffer.alloc(4),
  ]);
  const proof = {
    challengeId: "unused-in-pure-verification",
    credentialId: owner.credentialId,
    assertion: {
      id: owner.credentialId,
      rawId: owner.credentialId,
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authenticatorData.toString("base64url"),
      signature: sign(
        "sha256",
        Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]),
        owner.privateKey,
      ).toString("base64url"),
    },
  };
  assert.deepEqual(
    verifyPasskeyAssertionSignature(
      proof, CHALLENGE, "https://orahdex.com",
      { spki: ownerKey.publicKeySpki, algorithm: ownerKey.algorithm }, PROD),
    ownerKey,
  );
});

test("R17-4 provisional keys still evict oldest provisional; protected set refuses", () => {
  const provisional = Array.from({ length: MAX_REGISTERED_KEYS_PER_CREDENTIAL }, (_, i) => ({
    publicKeySpki: `prov-${i}`, algorithm: -7, registeredAt: i,
  }));
  const churned = mergePasskeyRegistration(
    provisional, { publicKeySpki: "prov-new", algorithm: -7 }, { now: 10_000 });
  assert.equal(churned.added, true);
  assert.equal(churned.evicted.publicKeySpki, "prov-0");
  assert.equal(churned.keys.length, MAX_REGISTERED_KEYS_PER_CREDENTIAL);

  // Oldest is backed-up, second-oldest provisional: evict the provisional,
  // never the backed-up key, even though it is older.
  const mixed = provisional.map((k, i) => ({ ...k, publicKeySpki: `mix-${i}` }));
  const mixedMerged = mergePasskeyRegistration(
    mixed, { publicKeySpki: "mix-new", algorithm: -7 },
    { now: 10_000, keysWithBackup: new Set([passkeyKeyFingerprint(mixed[0])]) });
  assert.equal(mixedMerged.evicted.publicKeySpki, "mix-1");
  assert.ok(mixedMerged.keys.some((k) => k.publicKeySpki === "mix-0"));

  // Every key backed-up (or owner-bound): refuse, do not evict.
  assert.throws(
    () => mergePasskeyRegistration(
      mixed, { publicKeySpki: "late", algorithm: -7 },
      { now: 10_000, keysWithBackup: new Set(mixed.map(passkeyKeyFingerprint)) }),
    (err) => err instanceof PasskeyCapacityError && /cannot evict/.test(err.message),
  );
  const ownerBoundKeys = mixed.map((k) => ({ ...k, ownerBound: true }));
  assert.throws(
    () => mergePasskeyRegistration(
      ownerBoundKeys, { publicKeySpki: "late", algorithm: -7 },
      { now: 10_000, incomingOwnerBound: true }),
    PasskeyCapacityError,
  );
});

test("R17-4 backup cap: provisional refused, owner-bound displaces provisional only", () => {
  const full = Array.from({ length: MAX_BACKUP_ENTRIES_PER_CREDENTIAL }, (_, i) => ({
    publicKeySpki: `bk-${i}`, algorithm: -7,
    encryptedKey: "prf2:x", iv: "iv", address: "0x0", savedAt: i,
  }));
  const incoming = {
    publicKeySpki: "bk-new", algorithm: -7,
    encryptedKey: "prf2:new", iv: "iv", address: "0x1", savedAt: 10_000,
  };
  assert.throws(() => mergePasskeyBackupEntry(full, incoming), PasskeyCapacityError);
  // A client-smuggled ownerBound flag on the entry itself grants nothing.
  assert.throws(
    () => mergePasskeyBackupEntry(full, { ...incoming, ownerBound: true }),
    PasskeyCapacityError,
  );
  const appended = mergePasskeyBackupEntry(full.slice(1), { ...incoming, ownerBound: true });
  assert.equal(appended.entries.at(-1).ownerBound, undefined);

  // Server-established owner-bound save displaces oldest provisional entry.
  const displaced = mergePasskeyBackupEntry(full, incoming, { incomingOwnerBound: true });
  assert.equal(displaced.added, true);
  assert.equal(displaced.evicted.publicKeySpki, "bk-0");
  assert.equal(displaced.entries.at(-1).ownerBound, true);

  // Full of owner-bound entries: even an owner-bound save is refused.
  const allOwnerBound = full.map((e) => ({ ...e, ownerBound: true }));
  assert.throws(
    () => mergePasskeyBackupEntry(allOwnerBound, incoming, { incomingOwnerBound: true }),
    PasskeyCapacityError,
  );
});

test("R17-4 legitimate owner flow still works and owner-bound tier round-trips", () => {
  const owner = registrationFixture();
  const squatter = registrationFixture();
  let keys = mergePasskeyRegistration([], verifiedKey(squatter), { now: 1_000 }).keys;
  keys = mergePasskeyRegistration(keys, verifiedKey(owner), { now: 2_000 }).keys;
  assert.equal(keys.length, 2); // non-exclusive binding preserved
  let entries = mergePasskeyBackupEntry([], backupEntry(squatter, 1_000)).entries;
  entries = mergePasskeyBackupEntry(entries, backupEntry(owner, 2_000)).entries;
  assert.equal(entries.length, 2);

  // Owner-bound re-register / identical re-save upgrade the tier in place.
  keys = mergePasskeyRegistration(keys, verifiedKey(owner), {
    now: 3_000, incomingOwnerBound: true,
  }).keys;
  entries = mergePasskeyBackupEntry(entries, backupEntry(owner, 3_000), {
    incomingOwnerBound: true,
  }).entries;
  const parsedKeys = parsePasskeyRegistration(
    serializePasskeyRegistration(owner.credentialId, keys));
  assert.equal(parsedKeys.find((k) => k.publicKeySpki === owner.spki).ownerBound, true);
  assert.equal(parsedKeys.find((k) => k.publicKeySpki === squatter.spki).ownerBound, undefined);
  const parsedEntries = parsePasskeyBackupEntries(
    serializePasskeyBackup(owner.credentialId, entries));
  assert.equal(findPasskeyBackupEntry(parsedEntries, verifiedKey(owner)).ownerBound, true);
  assert.equal(findPasskeyBackupEntry(parsedEntries, verifiedKey(squatter)).ownerBound, undefined);
});

test("R17-4 challenge storage is capped with expiry cleanup", () => {
  // passkeyBackupAuth imports the DB pool, so this is a source check; the
  // merge policy above is covered behaviourally.
  const src = readFileSync(new URL("../src/lib/passkeyBackupAuth.ts", import.meta.url), "utf8");
  assert.match(src, /MAX_OUTSTANDING_PASSKEY_CHALLENGES = 5_000/);
  assert.match(src, /pg_advisory_xact_lock\(hashtext\(\$1\)\)", \["pk_ch:issue"\]/);
  assert.match(src, /DELETE FROM platform_settings WHERE starts_with\(key, 'pk_ch:'\) AND updated_at < NOW\(\) - INTERVAL '5 minutes'/);
  assert.match(src, />= MAX_OUTSTANDING_PASSKEY_CHALLENGES/);
});
