import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

export interface PasskeyBackupAssertion {
  id: string;
  rawId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  publicKeySpki?: string;
  algorithm?: number;
}

export interface PasskeyBackupProof {
  challengeId: string;
  credentialId: string;
  assertion: PasskeyBackupAssertion;
}

function decodeBase64Url(value: unknown, field: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(`Invalid passkey assertion ${field}.`);
  }
  return Buffer.from(value, "base64url");
}

function rpIdCandidatesForHostname(hostname: string): string[] {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (normalized === "orahdex.com" || normalized.endsWith(".orahdex.com")) {
    return [...new Set(["orahdex.com", normalized])];
  }
  return [normalized];
}

function parsePublicKey(spkiText: string, algorithm: number): KeyObject {
  const spki = decodeBase64Url(spkiText, "public key");
  const key = createPublicKey({ key: spki, format: "der", type: "spki" });
  const expectedType = algorithm === -7 ? "ec" : algorithm === -257 ? "rsa" : "";
  if (!expectedType || key.asymmetricKeyType !== expectedType) {
    throw new Error("Unsupported passkey signature algorithm.");
  }
  if (algorithm === -7 && key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("Passkey public key is not a P-256 key.");
  }
  return key;
}

export function verifyPasskeyAssertionSignature(
  proof: PasskeyBackupProof,
  expectedChallenge: string,
  requestOrigin: string | undefined,
  expectedPublicKey?: { spki: string; algorithm: number },
): { publicKeySpki: string; algorithm: number } {
  const assertion = proof.assertion;
  if (!assertion || assertion.id !== proof.credentialId) {
    throw new Error("Passkey credential did not match the requested wallet.");
  }

  const rawId = decodeBase64Url(assertion.rawId, "credential ID");
  if (rawId.toString("base64url") !== proof.credentialId) {
    throw new Error("Passkey credential did not match the requested wallet.");
  }

  const clientDataBytes = decodeBase64Url(assertion.clientDataJSON, "client data");
  const clientData = JSON.parse(clientDataBytes.toString("utf8")) as {
    type?: string;
    challenge?: string;
    origin?: string;
    crossOrigin?: boolean;
  };
  if (
    clientData.type !== "webauthn.get" ||
    clientData.challenge !== expectedChallenge ||
    clientData.crossOrigin === true
  ) {
    throw new Error("Passkey assertion challenge is invalid.");
  }
  if (!requestOrigin || clientData.origin !== requestOrigin) {
    throw new Error("Passkey assertion origin does not match the request.");
  }

  let origin: URL;
  try {
    origin = new URL(clientData.origin ?? "");
  } catch {
    throw new Error("Passkey assertion origin is invalid.");
  }
  if (origin.protocol !== "https:" && origin.hostname !== "localhost") {
    throw new Error("Passkey assertion origin is invalid.");
  }

  const authenticatorData = decodeBase64Url(assertion.authenticatorData, "authenticator data");
  if (authenticatorData.length < 37) throw new Error("Passkey authenticator data is invalid.");
  const rpIdHash = authenticatorData.subarray(0, 32);
  const validRpId = rpIdCandidatesForHostname(origin.hostname).some(rpId =>
    rpIdHash.equals(createHash("sha256").update(rpId, "utf8").digest()),
  );
  if (!validRpId) {
    throw new Error("Passkey relying-party ID is invalid.");
  }
  const flags = authenticatorData[32]!;
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new Error("Passkey user verification is required.");
  }

  const keyMaterial = expectedPublicKey ?? (
    typeof assertion.publicKeySpki === "string" && typeof assertion.algorithm === "number"
      ? { spki: assertion.publicKeySpki, algorithm: assertion.algorithm }
      : undefined
  );
  if (!keyMaterial) throw new Error("Passkey backup has no registered public key.");
  if (
    expectedPublicKey &&
    ((assertion.publicKeySpki !== undefined && assertion.publicKeySpki !== expectedPublicKey.spki) ||
      (assertion.algorithm !== undefined && assertion.algorithm !== expectedPublicKey.algorithm))
  ) {
    throw new Error("Passkey public key does not match the registered credential.");
  }

  const publicKey = parsePublicKey(keyMaterial.spki, keyMaterial.algorithm);
  const signature = decodeBase64Url(assertion.signature, "signature");
  const clientDataHash = createHash("sha256").update(clientDataBytes).digest();
  const signedData = Buffer.concat([authenticatorData, clientDataHash]);
  if (!verify("sha256", signedData, publicKey, signature)) {
    throw new Error("Passkey signature verification failed.");
  }

  return { publicKeySpki: keyMaterial.spki, algorithm: keyMaterial.algorithm };
}

export interface PasskeyAttestation {
  id: string;
  rawId: string;
  clientDataJSON: string;
  attestationObject: string;
}

type CborValue = number | string | Buffer | CborValue[] | Map<number | string, CborValue> | boolean | null;

/** Minimal bounded CBOR decoder for WebAuthn attestation objects (no indefinite lengths). */
function decodeCbor(buf: Buffer, offset: { pos: number }, depth = 0): CborValue {
  if (depth > 8 || offset.pos >= buf.length) throw new Error("Invalid passkey attestation encoding.");
  const initial = buf[offset.pos++]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let length: number;
  if (info < 24) length = info;
  else if (info === 24) { length = buf[offset.pos++]!; }
  else if (info === 25) { length = buf.readUInt16BE(offset.pos); offset.pos += 2; }
  else if (info === 26) { length = buf.readUInt32BE(offset.pos); offset.pos += 4; }
  else if (info === 27) {
    const big = buf.readBigUInt64BE(offset.pos); offset.pos += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid passkey attestation encoding.");
    length = Number(big);
  } else throw new Error("Invalid passkey attestation encoding.");
  if (length === undefined || Number.isNaN(length)) throw new Error("Invalid passkey attestation encoding.");

  switch (major) {
    case 0: return length;
    case 1: return -1 - length;
    case 2: {
      if (offset.pos + length > buf.length) throw new Error("Invalid passkey attestation encoding.");
      const bytes = Buffer.from(buf.subarray(offset.pos, offset.pos + length));
      offset.pos += length;
      return bytes;
    }
    case 3: {
      if (offset.pos + length > buf.length) throw new Error("Invalid passkey attestation encoding.");
      const text = buf.subarray(offset.pos, offset.pos + length).toString("utf8");
      offset.pos += length;
      return text;
    }
    case 4: {
      if (length > 64) throw new Error("Invalid passkey attestation encoding.");
      return Array.from({ length }, () => decodeCbor(buf, offset, depth + 1));
    }
    case 5: {
      if (length > 64) throw new Error("Invalid passkey attestation encoding.");
      const map = new Map<number | string, CborValue>();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(buf, offset, depth + 1);
        if (typeof key !== "number" && typeof key !== "string") {
          throw new Error("Invalid passkey attestation encoding.");
        }
        map.set(key, decodeCbor(buf, offset, depth + 1));
      }
      return map;
    }
    case 7:
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error("Invalid passkey attestation encoding.");
    default:
      throw new Error("Invalid passkey attestation encoding.");
  }
}

function coseKeyToSpki(cose: Map<number | string, CborValue>): { publicKeySpki: string; algorithm: number } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    // EC2 P-256: -1 curve, -2 x, -3 y
    if (cose.get(-1) !== 1) throw new Error("Passkey public key is not a P-256 key.");
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || x.length !== 32 || !Buffer.isBuffer(y) || y.length !== 32) {
      throw new Error("Invalid passkey public key.");
    }
    const spki = Buffer.concat([
      Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex"),
      x, y,
    ]);
    parsePublicKey(spki.toString("base64url"), -7);
    return { publicKeySpki: spki.toString("base64url"), algorithm: -7 };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || n.length < 128 || !Buffer.isBuffer(e) || e.length === 0 || e.length > 8) {
      throw new Error("Invalid passkey public key.");
    }
    const key = createPublicKey({
      key: { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") },
      format: "jwk",
    });
    const spki = key.export({ type: "spki", format: "der" }).toString("base64url");
    parsePublicKey(spki, -257);
    return { publicKeySpki: spki, algorithm: -257 };
  }
  throw new Error("Unsupported passkey signature algorithm.");
}

/**
 * AUTH-01: verify a WebAuthn registration (attestation "none") so the server
 * binds credentialId -> public key from authenticator-produced attested
 * credential data, never from a client-presented key in an assertion.
 */
export function verifyPasskeyAttestation(
  credentialId: string,
  attestation: PasskeyAttestation,
  expectedChallenge: string,
  requestOrigin: string | undefined,
): { publicKeySpki: string; algorithm: number } {
  if (!attestation || attestation.id !== credentialId) {
    throw new Error("Passkey credential did not match the registration.");
  }
  const rawId = decodeBase64Url(attestation.rawId, "credential ID");
  if (rawId.toString("base64url") !== credentialId) {
    throw new Error("Passkey credential did not match the registration.");
  }
  const clientDataBytes = decodeBase64Url(attestation.clientDataJSON, "client data");
  const clientData = JSON.parse(clientDataBytes.toString("utf8")) as {
    type?: string; challenge?: string; origin?: string; crossOrigin?: boolean;
  };
  if (clientData.type !== "webauthn.create" || clientData.challenge !== expectedChallenge || clientData.crossOrigin === true) {
    throw new Error("Passkey registration challenge is invalid.");
  }
  if (!requestOrigin || clientData.origin !== requestOrigin) {
    throw new Error("Passkey registration origin does not match the request.");
  }
  let origin: URL;
  try { origin = new URL(clientData.origin ?? ""); } catch { throw new Error("Passkey registration origin is invalid."); }
  if (origin.protocol !== "https:" && origin.hostname !== "localhost") {
    throw new Error("Passkey registration origin is invalid.");
  }

  const attestationObject = decodeBase64Url(attestation.attestationObject, "attestation");
  if (attestationObject.length > 16_384) throw new Error("Passkey attestation is too large.");
  const offset = { pos: 0 };
  const decoded = decodeCbor(attestationObject, offset);
  if (!(decoded instanceof Map) || offset.pos !== attestationObject.length) {
    throw new Error("Invalid passkey attestation encoding.");
  }
  if (decoded.get("fmt") !== "none") {
    throw new Error("Only unattested (fmt=none) passkey registration is accepted.");
  }
  const authData = decoded.get("authData");
  if (!Buffer.isBuffer(authData) || authData.length < 55) {
    throw new Error("Passkey attestation data is invalid.");
  }
  const rpIdHash = authData.subarray(0, 32);
  const validRpId = rpIdCandidatesForHostname(origin.hostname).some(rpId =>
    rpIdHash.equals(createHash("sha256").update(rpId, "utf8").digest()),
  );
  if (!validRpId) throw new Error("Passkey relying-party ID is invalid.");
  const flags = authData[32]!;
  // UP (0x01) + UV (0x04) + AT attested credential data (0x40) required.
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0 || (flags & 0x40) === 0) {
    throw new Error("Passkey user verification and attested credential data are required.");
  }
  const credentialIdLength = authData.readUInt16BE(53);
  const credentialIdStart = 55;
  const credentialIdEnd = credentialIdStart + credentialIdLength;
  if (credentialIdLength === 0 || credentialIdEnd > authData.length) {
    throw new Error("Passkey attestation data is invalid.");
  }
  const attestedCredentialId = authData.subarray(credentialIdStart, credentialIdEnd);
  if (!attestedCredentialId.equals(rawId)) {
    throw new Error("Passkey attested credential ID does not match the registration.");
  }
  const coseOffset = { pos: credentialIdEnd };
  const cose = decodeCbor(authData, coseOffset);
  if (!(cose instanceof Map)) throw new Error("Invalid passkey public key.");
  // Trailing bytes may only be a CBOR extensions map when ED flag (0x80) is set.
  if ((flags & 0x80) === 0 && coseOffset.pos !== authData.length) {
    throw new Error("Passkey attestation data is invalid.");
  }
  return coseKeyToSpki(cose);
}
