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
