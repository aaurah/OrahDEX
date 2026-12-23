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

/**
 * R17-4 storage bound: challenges are issued unauthenticated (and carry no
 * credentialId, so a per-wallet cap is not possible here), and the per-IP
 * rate limit is distributable. Cap total outstanding challenge rows so
 * minting cannot grow platform_settings without bound; expired rows are
 * deleted on each issue. The cap is far above legitimate concurrent use
 * (5-minute TTL, 30 requests/10min/IP at the routes).
 */
export const MAX_OUTSTANDING_PASSKEY_CHALLENGES = 5_000;

export async function issuePasskeyBackupChallenge(): Promise<{
  challengeId: string;
  challenge: string;
}> {
  const challengeId = randomBytes(32).toString("base64url");
  const challenge = randomBytes(32).toString("base64url");
  const value = JSON.stringify({ challenge, expiresAt: Date.now() + CHALLENGE_TTL_MS });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize issuers so the count-then-insert cap cannot be raced past.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["pk_ch:issue"]);
    await client.query(
      "DELETE FROM platform_settings WHERE key LIKE 'pk_ch:%' AND updated_at < NOW() - INTERVAL '5 minutes'",
    );
    const { rows } = await client.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM platform_settings WHERE key LIKE 'pk_ch:%'",
    );
    if (Number(rows[0]?.count ?? 0) >= MAX_OUTSTANDING_PASSKEY_CHALLENGES) {
      throw new Error("Too many passkey challenges outstanding. Try again later.");
    }
    await client.query(
      `INSERT INTO platform_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [`pk_ch:${challengeId}`, value],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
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
