import { createHash, timingSafeEqual } from "node:crypto";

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
    return { credentialId: requireString(payload, "credentialId", 512) };
  }

  const base = {
    credentialId: requireString(payload, "credentialId", 512),
    encryptedKey: requireString(payload, "encryptedKey", 8192),
    iv: requireString(payload, "iv", 128),
    address: requireString(payload, "address", 200),
    label: requireString(payload, "label", 80, { optional: true, fallback: "Passkey Wallet" }),
  };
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
