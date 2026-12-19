import crypto from "node:crypto";
import { pool } from "@workspace/db";

const TOTP_PERIOD_SECONDS = 30;
const TOTP_ACCEPTED_DELTAS = [-1, 0, 1];
const USED_TOTP_PREFIX = "admin_totp_used_step:";
const USED_TOTP_RETENTION_MINUTES = 10;

function base32Decode(input: string): Buffer | null {
  const cleaned = input.trim().toUpperCase().replace(/=+$/, "");
  if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) return null;

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const character of cleaned) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function matchingTotpSteps(code: string, secret: string, nowMs: number): number[] {
  if (!/^\d{6}$/.test(code)) return [];
  const key = base32Decode(secret);
  if (!key) return [];

  const currentStep = Math.floor(nowMs / (TOTP_PERIOD_SECONDS * 1000));
  const matches: number[] = [];
  for (const delta of TOTP_ACCEPTED_DELTAS) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const counter = Buffer.alloc(8);
    counter.writeUInt32BE(Math.floor(step / 0x100000000), 0);
    counter.writeUInt32BE(step >>> 0, 4);
    const digest = crypto.createHmac("sha1", key).update(counter).digest();
    const offset = digest[digest.length - 1] & 0xf;
    const value = (
      ((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff)
    ) % 1_000_000;
    if (code === value.toString().padStart(6, "0")) matches.push(step);
  }
  return matches;
}

/**
 * Validate and atomically consume the matching time step. The unique settings
 * key makes replay rejection consistent across API instances and concurrent
 * sensitive requests.
 */
export async function consumeAdminTotpCode(
  code: string,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const steps = matchingTotpSteps(code, secret, nowMs);
  if (steps.length === 0) return false;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const step of steps) {
      const result = await client.query(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        [`${USED_TOTP_PREFIX}${step}`, String(nowMs)],
      );
      if (result.rows.length !== 1) {
        await client.query("ROLLBACK");
        return false;
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  void pool.query(
    `DELETE FROM platform_settings
     WHERE key LIKE $1 AND updated_at < NOW() - INTERVAL '${USED_TOTP_RETENTION_MINUTES} minutes'`,
    [`${USED_TOTP_PREFIX}%`],
  ).catch(() => {});
  return true;
}
