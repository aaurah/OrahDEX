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

function decodeBase64Url(value: unknown, field: string, maxLength = 8192): Buffer {
  // PK-R06: bounded, canonical base64url only. Buffer.from silently
  // tolerates non-canonical trailing bits, so re-encode and compare.
  if (
    typeof value !== "string" || value.length === 0 || value.length > maxLength ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new Error(`Invalid passkey assertion ${field}.`);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new Error(`Invalid passkey assertion ${field}.`);
  }
  return decoded;
}

function parseClientData(bytes: Buffer, kind: "assertion" | "registration"): {
  type?: string; challenge?: string; origin?: string; crossOrigin?: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`Passkey ${kind} client data is invalid.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Passkey ${kind} client data is invalid.`);
  }
  // PK-01 (Copilot PR190): crossOrigin is optional in WebAuthn
  // clientDataJSON. Absent or false is same-origin; an explicit true
  // (cross-origin iframe ceremony) or a non-boolean value is rejected.
  const crossOrigin = (parsed as { crossOrigin?: unknown }).crossOrigin;
  if (crossOrigin !== undefined && typeof crossOrigin !== "boolean") {
    throw new Error(`Passkey ${kind} client data is invalid.`);
  }
  return parsed as { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
}

/**
 * N1: server-configured origin allowlist for WebAuthn clientData origins.
 * Callers derive it from operator configuration (getAllowedOrigins in
 * corsOrigins.ts: ALLOWED_ORIGINS, else the production defaults below, with
 * localhost/development hosts only under the existing development CORS
 * opt-in outside production) and pass it in. The default here is the
 * production list, so a caller that forgets fails closed rather than
 * reflecting the spoofable Origin header.
 */
export const DEFAULT_PASSKEY_ALLOWED_ORIGINS: readonly string[] = [
  "https://orahdex.com",
  "https://www.orahdex.com",
];

export function isAllowedPasskeyOrigin(
  origin: string | undefined,
  allowedOrigins: readonly (string | RegExp)[] = DEFAULT_PASSKEY_ALLOWED_ORIGINS,
): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin || url.username || url.password) return false;
  const hostname = url.hostname.toLowerCase();
  const isLoopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  // Plain HTTP only for loopback development hosts the allowlist opted into.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) return false;
  return allowedOrigins.some((entry) =>
    typeof entry === "string" ? entry === origin : entry.test(origin),
  );
}

/**
 * The clientData origin must (a) match the request Origin header and
 * (b) be on the server-configured allowlist. (a) alone was forgeable: a
 * non-browser caller sets both values to any HTTPS origin it likes.
 */
function validatePasskeyOrigin(
  clientDataOrigin: string | undefined,
  requestOrigin: string | undefined,
  allowedOrigins: readonly (string | RegExp)[],
  kind: "assertion" | "registration",
): URL {
  if (!requestOrigin || clientDataOrigin !== requestOrigin) {
    throw new Error(`Passkey ${kind} origin does not match the request.`);
  }
  if (!isAllowedPasskeyOrigin(clientDataOrigin, allowedOrigins)) {
    throw new Error(`Passkey ${kind} origin is not allowed.`);
  }
  return new URL(clientDataOrigin);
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
  if (
    algorithm === -257 &&
    (!Number.isInteger(key.asymmetricKeyDetails?.modulusLength) ||
      (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
  ) {
    throw new Error("RSA passkey keys must be at least 2048 bits.");
  }
  if (algorithm === -257) {
    // PK-R06: a small/even exponent (notably e=1) makes signatures
    // forgeable regardless of modulus size.
    const jwk = key.export({ format: "jwk" }) as { e?: string };
    const exponent = jwk.e ? Buffer.from(jwk.e, "base64url") : Buffer.alloc(0);
    const last = exponent[exponent.length - 1] ?? 0;
    if (exponent.length === 0 || exponent.length > 8 || last % 2 === 0 ||
        (exponent.length === 1 && last < 3)) {
      throw new Error("RSA passkey exponent is invalid.");
    }
  }
  return key;
}

export function verifyPasskeyAssertionSignature(
  proof: PasskeyBackupProof,
  expectedChallenge: string,
  requestOrigin: string | undefined,
  expectedPublicKey?: { spki: string; algorithm: number },
  allowedOrigins: readonly (string | RegExp)[] = DEFAULT_PASSKEY_ALLOWED_ORIGINS,
): { publicKeySpki: string; algorithm: number; signCount: number } {
  const assertion = proof.assertion;
  if (!assertion || assertion.id !== proof.credentialId) {
    throw new Error("Passkey credential did not match the requested wallet.");
  }

  const rawId = decodeBase64Url(assertion.rawId, "credential ID");
  if (rawId.toString("base64url") !== proof.credentialId) {
    throw new Error("Passkey credential did not match the requested wallet.");
  }

  const clientDataBytes = decodeBase64Url(assertion.clientDataJSON, "client data");
  const clientData = parseClientData(clientDataBytes, "assertion");
  if (
    clientData.type !== "webauthn.get" ||
    clientData.challenge !== expectedChallenge ||
    clientData.crossOrigin === true
  ) {
    throw new Error("Passkey assertion challenge is invalid.");
  }
  const origin = validatePasskeyOrigin(clientData.origin, requestOrigin, allowedOrigins, "assertion");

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
  const signCount = authenticatorData.readUInt32BE(33);
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new Error("Passkey user verification is required.");
  }
  // PK-R06: attested credential data never belongs in an assertion, and
  // trailing bytes are only a CBOR extensions map when ED (0x80) is set.
  if ((flags & 0x40) !== 0) {
    throw new Error("Passkey authenticator data is invalid.");
  }
  if (authenticatorData.length !== 37) {
    if ((flags & 0x80) === 0) throw new Error("Passkey authenticator data is invalid.");
    const extOffset = { pos: 37 };
    const extensions = decodeCbor(authenticatorData, extOffset);
    if (!(extensions instanceof Map) || extOffset.pos !== authenticatorData.length) {
      throw new Error("Passkey authenticator data is invalid.");
    }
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

  return { publicKeySpki: keyMaterial.spki, algorithm: keyMaterial.algorithm, signCount };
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
  // PK-R06: shortest-form lengths only (canonical CBOR).
  if ((info === 24 && length < 24) || (info === 25 && length < 256) ||
      (info === 26 && length < 65_536) || (info === 27 && length < 4_294_967_296)) {
    throw new Error("Invalid passkey attestation encoding.");
  }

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
        if (map.has(key)) throw new Error("Invalid passkey attestation encoding.");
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
  const allowedParams = kty === 2 ? [1, 2, 3, -1, -2, -3] : kty === 3 ? [1, 2, 3, -1, -2] : [];
  if ([...cose.keys()].some((key) => typeof key !== "number" || !allowedParams.includes(key))) {
    throw new Error("Invalid passkey public key.");
  }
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
    if (!Buffer.isBuffer(n) || n.length < 256 || !Buffer.isBuffer(e) || e.length === 0 || e.length > 8 ||
        e[e.length - 1]! % 2 === 0 || (e.length === 1 && e[0]! < 3)) {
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
 *
 * N1 residual risk, stated plainly: fmt:"none" attestation is UNSIGNED.
 * Challenge, UV/AT flags, RP-ID hash and the origin allowlist below are all
 * self-asserted bytes that a non-browser attacker who knows a victim's
 * (public) credentialId can fabricate for their own key, claiming an
 * allowlisted origin. Nothing in a fmt:"none" object cryptographically
 * distinguishes the real credential owner from such a squatter; only real
 * attestation verification (packed/fido-u2f/android-key/apple cert chains,
 * which synced passkey providers often do not offer) or an authenticated
 * account binding could. The anti-squatting defence therefore lives in how
 * the binding is stored: registration is NON-EXCLUSIVE and provisional
 * (see passkeyRegistration.ts), so a squatted binding can never block the
 * legitimate owner's later registration, backup or restore.
 */
export function verifyPasskeyAttestation(
  credentialId: string,
  attestation: PasskeyAttestation,
  expectedChallenge: string,
  requestOrigin: string | undefined,
  allowedOrigins: readonly (string | RegExp)[] = DEFAULT_PASSKEY_ALLOWED_ORIGINS,
): { publicKeySpki: string; algorithm: number; signCount: number } {
  if (!attestation || attestation.id !== credentialId) {
    throw new Error("Passkey credential did not match the registration.");
  }
  const rawId = decodeBase64Url(attestation.rawId, "credential ID");
  if (rawId.toString("base64url") !== credentialId) {
    throw new Error("Passkey credential did not match the registration.");
  }
  const clientDataBytes = decodeBase64Url(attestation.clientDataJSON, "client data");
  const clientData = parseClientData(clientDataBytes, "registration");
  if (clientData.type !== "webauthn.create" || clientData.challenge !== expectedChallenge || clientData.crossOrigin === true) {
    throw new Error("Passkey registration challenge is invalid.");
  }
  const origin = validatePasskeyOrigin(clientData.origin, requestOrigin, allowedOrigins, "registration");

  const attestationObject = decodeBase64Url(attestation.attestationObject, "attestation", 21_846);
  if (attestationObject.length > 16_384) throw new Error("Passkey attestation is too large.");
  const offset = { pos: 0 };
  const decoded = decodeCbor(attestationObject, offset);
  if (!(decoded instanceof Map) || offset.pos !== attestationObject.length) {
    throw new Error("Invalid passkey attestation encoding.");
  }
  if (decoded.get("fmt") !== "none") {
    throw new Error("Only unattested (fmt=none) passkey registration is accepted.");
  }
  const attStmt = decoded.get("attStmt");
  if (!(attStmt instanceof Map) || attStmt.size !== 0) {
    throw new Error("Passkey attestation statement is invalid.");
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
  // Trailing bytes may only be a CBOR extensions map when ED flag (0x80)
  // is set, and then they must parse as exactly one map (PK-R06).
  if ((flags & 0x80) === 0) {
    if (coseOffset.pos !== authData.length) {
      throw new Error("Passkey attestation data is invalid.");
    }
  } else {
    const extensions = decodeCbor(authData, coseOffset);
    if (!(extensions instanceof Map) || coseOffset.pos !== authData.length) {
      throw new Error("Passkey attestation data is invalid.");
    }
  }
  return { ...coseKeyToSpki(cose), signCount: authData.readUInt32BE(33) };
}
