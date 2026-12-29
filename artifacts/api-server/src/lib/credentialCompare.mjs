import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

// Ephemeral per-process salt: digests are only compared in memory, never
// stored or logged, so a plain fast hash of a password/secret (offline
// guessing material if it ever leaked) is never produced. scrypt keeps the
// comparison itself computationally expensive for online guessing too.
const COMPARE_SALT = randomBytes(32);

function digest(value) {
  return scryptSync(String(value), COMPARE_SALT, 32, { N: 16384, r: 8, p: 1 });
}

/** Constant-time credential equality without plain-hashing either side. */
export function credentialEquals(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (!presented || !expected) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}
