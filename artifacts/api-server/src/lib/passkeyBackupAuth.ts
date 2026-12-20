import { randomBytes } from "node:crypto";
import { pool } from "@workspace/db";
import {
  verifyPasskeyAssertionSignature,
  verifyPasskeyAttestation,
  type PasskeyAttestation,
  type PasskeyBackupAssertion,
  type PasskeyBackupProof,
} from "./passkeyAssertion.js";
import { getAllowedOrigins } from "./corsOrigins.js";

/**
 * N1: passkey origins come from server configuration (ALLOWED_ORIGINS /
 * production defaults / explicit development opt-in, shared with CORS),
 * never from reflecting the request Origin header. A misconfigured
 * allowlist fails closed: no origin is trusted.
 */
function currentPasskeyAllowedOrigins(): (string | RegExp)[] {
  try {
    return getAllowedOrigins(process.env);
  } catch {
    return [];
  }
}

export type { PasskeyAttestation, PasskeyBackupAssertion, PasskeyBackupProof } from "./passkeyAssertion.js";

const CHALLENGE_TTL_MS = 5 * 60_000;

export async function issuePasskeyBackupChallenge(): Promise<{
  challengeId: string;
  challenge: string;
}> {
  await pool.query(
    "DELETE FROM platform_settings WHERE key LIKE 'pk_ch:%' AND updated_at < NOW() - INTERVAL '10 minutes'",
  );
  const challengeId = randomBytes(32).toString("base64url");
  const challenge = randomBytes(32).toString("base64url");
  const value = JSON.stringify({ challenge, expiresAt: Date.now() + CHALLENGE_TTL_MS });
  await pool.query(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`pk_ch:${challengeId}`, value],
  );
  return { challengeId, challenge };
}

async function consumePasskeyBackupChallenge(challengeId: string): Promise<string> {
  if (!/^[A-Za-z0-9_-]{40,48}$/.test(challengeId)) {
    throw new Error("Passkey backup challenge expired. Retry the operation.");
  }
  const { rows } = await pool.query<{ value: string }>(
    `DELETE FROM platform_settings WHERE key = $1 RETURNING value`,
    [`pk_ch:${challengeId}`],
  );
  if (!rows[0]) throw new Error("Passkey backup challenge expired or already used.");
  const data = JSON.parse(rows[0].value) as { challenge?: string; expiresAt?: number };
  if (
    typeof data.challenge !== "string" ||
    typeof data.expiresAt !== "number" ||
    Date.now() > data.expiresAt
  ) {
    throw new Error("Passkey backup challenge expired. Retry the operation.");
  }
  return data.challenge;
}

export async function verifyPasskeyBackupAssertion(
  proof: PasskeyBackupProof,
  requestOrigin: string | undefined,
  expectedPublicKey?: { spki: string; algorithm: number },
): Promise<{ publicKeySpki: string; algorithm: number }> {
  const challenge = await consumePasskeyBackupChallenge(proof.challengeId);
  return verifyPasskeyAssertionSignature(proof, challenge, requestOrigin, expectedPublicKey, currentPasskeyAllowedOrigins());
}

/** Verify one challenge against any of the stored keys for this credential. */
export async function verifyPasskeyBackupAssertionAgainstAny(
  proof: PasskeyBackupProof,
  requestOrigin: string | undefined,
  candidates: Array<{ spki: string; algorithm: number }>,
): Promise<{ publicKeySpki: string; algorithm: number }> {
  const challenge = await consumePasskeyBackupChallenge(proof.challengeId);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return verifyPasskeyAssertionSignature(proof, challenge, requestOrigin, candidate, currentPasskeyAllowedOrigins());
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error("Passkey backup has no registered public key.");
}

/** AUTH-01: consume a one-time challenge and verify registration attestation. */
export async function verifyPasskeyRegistration(
  credentialId: string,
  challengeId: string,
  attestation: PasskeyAttestation,
  requestOrigin: string | undefined,
): Promise<{ publicKeySpki: string; algorithm: number }> {
  const challenge = await consumePasskeyBackupChallenge(challengeId);
  return verifyPasskeyAttestation(credentialId, attestation, challenge, requestOrigin, currentPasskeyAllowedOrigins());
}
