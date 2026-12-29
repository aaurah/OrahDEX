import { createHash, timingSafeEqual } from "node:crypto";
import type { PasskeyBackupAssertion } from "./passkeyAssertion.js";

export type PasskeyChallengePurpose = "registration" | "backup" | "restore" | "transfer";

export type PasskeyChallengePayload =
  | Record<string, never>
  | { credentialId: string }
  | { credentialId: string; encryptedKey: string; iv: string; address: string; label: string }
  | {
      credentialId: string;
      encryptedKey: string;
      iv: string;
      address: string;
      label: string;
      publicKeySpki: string;
      algorithm: number;
    };

export interface PasskeyTransferRequestBody {
  credentialId: string;
  encryptedKey: string;
  iv: string;
  address: string;
  label: string;
  publicKeySpki: string;
  algorithm: number;
  challengeId: string;
  assertion: PasskeyBackupAssertion;
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

/** PK-R05: credential IDs are base64url. Anything else (notably ":")
 * can collide across the pk_reg:/pk_bk2:/pk_ctr: settings namespaces. */
export function isValidPasskeyCredentialId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,512}$/.test(value);
}

export function parsePasskeyTransferRequestBody(
  rawBody: unknown,
): PasskeyTransferRequestBody | null {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return null;
  const body = rawBody as Record<string, unknown>;
  const assertion = body.assertion;
  if (!assertion || typeof assertion !== "object" || Array.isArray(assertion)) return null;
  const rawAssertion = assertion as Record<string, unknown>;

  const credentialId = body.credentialId;
  const encryptedKey = body.encryptedKey;
  const iv = body.iv;
  const address = body.address;
  const publicKeySpki = body.publicKeySpki;
  const algorithm = body.algorithm;
  const challengeId = body.challengeId;
  const assertionId = rawAssertion.id;
  const rawId = rawAssertion.rawId;
  const clientDataJSON = rawAssertion.clientDataJSON;
  const authenticatorData = rawAssertion.authenticatorData;
  const signature = rawAssertion.signature;
  const label = typeof body.label === "string" ? body.label.slice(0, 80) : "Passkey Wallet";

  if (
    !isValidPasskeyCredentialId(credentialId) ||
    !boundedString(encryptedKey, 8192) ||
    !encryptedKey.startsWith("prf2:") ||
    !boundedString(iv, 128) ||
    !boundedString(address, 200) ||
    !boundedString(publicKeySpki, 4096) ||
    (algorithm !== -7 && algorithm !== -257) ||
    !boundedString(challengeId, 512) ||
    !boundedString(assertionId, 512) ||
    !boundedString(rawId, 512) ||
    !boundedString(clientDataJSON, 8192) ||
    !boundedString(authenticatorData, 8192) ||
    !boundedString(signature, 8192) ||
    (rawAssertion.publicKeySpki !== undefined &&
      !boundedString(rawAssertion.publicKeySpki, 4096)) ||
    (rawAssertion.algorithm !== undefined &&
      rawAssertion.algorithm !== -7 && rawAssertion.algorithm !== -257)
  ) {
    return null;
  }

  return {
    credentialId,
    encryptedKey,
    iv,
    address,
    label,
    publicKeySpki,
    algorithm,
    challengeId,
    assertion: {
      id: assertionId,
      rawId,
      clientDataJSON,
      authenticatorData,
      signature,
      ...(typeof rawAssertion.publicKeySpki === "string"
        ? { publicKeySpki: rawAssertion.publicKeySpki }
        : {}),
      ...(typeof rawAssertion.algorithm === "number"
        ? { algorithm: rawAssertion.algorithm }
        : {}),
    },
  };
}

export interface PasskeyRestoreRequestBody {
  credentialId: string;
  challengeId: string;
  assertion: PasskeyBackupAssertion;
}

/** Strict restore-proof shape. Returns null for any malformed field;
 * the route middleware rejects null before the handler runs, and the
 * assertion is still cryptographically verified in the handler. */
export function parsePasskeyRestoreRequestBody(
  rawBody: unknown,
): PasskeyRestoreRequestBody | null {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return null;
  const body = rawBody as Record<string, unknown>;
  const assertion = body.assertion;
  if (!assertion || typeof assertion !== "object" || Array.isArray(assertion)) return null;
  const rawAssertion = assertion as Record<string, unknown>;
  const credentialId = body.credentialId;
  const challengeId = body.challengeId;
  if (
    !isValidPasskeyCredentialId(credentialId) ||
    typeof challengeId !== "string" ||
    !/^[A-Za-z0-9_-]{40,48}$/.test(challengeId) ||
    rawAssertion.id !== credentialId ||
    typeof rawAssertion.rawId !== "string" ||
    !/^[A-Za-z0-9_-]{16,512}$/.test(rawAssertion.rawId) ||
    !boundedString(rawAssertion.clientDataJSON, 4096) ||
    !boundedString(rawAssertion.authenticatorData, 4096) ||
    !boundedString(rawAssertion.signature, 2048)
  ) {
    return null;
  }
  return {
    credentialId,
    challengeId,
    assertion: {
      id: credentialId,
      rawId: rawAssertion.rawId,
      clientDataJSON: rawAssertion.clientDataJSON,
      authenticatorData: rawAssertion.authenticatorData,
      signature: rawAssertion.signature,
    },
  };
}

function requireObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Passkey challenge payload is invalid.");
  }
  return payload as Record<string, unknown>;
}

function requireOnlyKeys(payload: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(payload).some((key) => !keys.includes(key))) {
    throw new Error("Passkey challenge payload contains unsupported fields.");
  }
}

function requireString(
  payload: Record<string, unknown>,
  key: string,
  maxLength: number,
  { optional = false, fallback = "" }: { optional?: boolean; fallback?: string } = {},
): string {
  const value = payload[key];
  if (optional && value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new Error(`Passkey challenge payload field '${key}' is invalid.`);
  }
  return value;
}

export function normalizePasskeyChallengePayload(
  purpose: PasskeyChallengePurpose,
  rawPayload: unknown,
): PasskeyChallengePayload {
  if (!["registration", "backup", "restore", "transfer"].includes(purpose)) {
    throw new Error("Passkey challenge purpose is unsupported.");
  }
  const payload = requireObject(rawPayload);
  if (purpose === "registration") {
    requireOnlyKeys(payload, []);
    return {};
  }
  if (purpose === "restore") {
    requireOnlyKeys(payload, ["credentialId"]);
    const credentialId = requireString(payload, "credentialId", 512);
    if (!isValidPasskeyCredentialId(credentialId)) {
      throw new Error("Passkey challenge payload field 'credentialId' is invalid.");
    }
    return { credentialId };
  }

  const base = {
    credentialId: requireString(payload, "credentialId", 512),
    encryptedKey: requireString(payload, "encryptedKey", 8192),
    iv: requireString(payload, "iv", 128),
    address: requireString(payload, "address", 200),
    label: requireString(payload, "label", 80, { optional: true, fallback: "Passkey Wallet" }),
  };
  if (!isValidPasskeyCredentialId(base.credentialId)) {
    throw new Error("Passkey challenge payload field 'credentialId' is invalid.");
  }
  if (!base.encryptedKey.startsWith("prf2:")) {
    throw new Error("Passkey challenge payload must use PRF-encrypted wallet data.");
  }
  if (purpose === "backup") {
    requireOnlyKeys(payload, ["credentialId", "encryptedKey", "iv", "address", "label"]);
    return base;
  }

  requireOnlyKeys(payload, [
    "credentialId", "encryptedKey", "iv", "address", "label", "publicKeySpki", "algorithm",
  ]);
  const publicKeySpki = requireString(payload, "publicKeySpki", 4096);
  const algorithm = payload.algorithm;
  if (algorithm !== -7 && algorithm !== -257) {
    throw new Error("Passkey challenge payload algorithm is unsupported.");
  }
  return { ...base, publicKeySpki, algorithm };
}

export function passkeyChallengePayloadHash(
  purpose: PasskeyChallengePurpose,
  rawPayload: unknown,
): string {
  const payload = normalizePasskeyChallengePayload(purpose, rawPayload);
  return createHash("sha256").update(JSON.stringify([purpose, payload]), "utf8").digest("hex");
}

export function assertPasskeyChallengeBinding(
  stored: { purpose?: unknown; payloadHash?: unknown },
  expectedPurpose: PasskeyChallengePurpose,
  expectedPayload: unknown,
): void {
  if (stored.purpose !== expectedPurpose) {
    throw new Error("Passkey challenge purpose does not match this operation.");
  }
  const storedHash = typeof stored.payloadHash === "string" ? stored.payloadHash : "";
  const expectedHash = passkeyChallengePayloadHash(expectedPurpose, expectedPayload);
  const storedBytes = Buffer.from(storedHash, "hex");
  const expectedBytes = Buffer.from(expectedHash, "hex");
  if (storedBytes.length !== expectedBytes.length || !timingSafeEqual(storedBytes, expectedBytes)) {
    throw new Error("Passkey challenge payload does not match this operation.");
  }
}

export function assertPasskeySignCountAdvances(previous: number, next: number): void {
  if (
    !Number.isSafeInteger(previous) || previous < 0 ||
    !Number.isSafeInteger(next) || next < 0 || next > 0xffff_ffff
  ) {
    throw new Error("Passkey authenticator sign count did not increase.");
  }
  if (previous === 0 && next === 0) return;
  if (next <= previous) throw new Error("Passkey authenticator sign count did not increase.");
}
