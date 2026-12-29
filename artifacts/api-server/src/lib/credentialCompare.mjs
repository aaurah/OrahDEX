import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Ephemeral per-process key: digests are only compared in memory, never
// stored or logged, so a plain fast hash of a password/secret (offline
// guessing material if it ever leaked) is never produced.
const COMPARE_KEY = randomBytes(32);

function digest(value) {
  return createHmac("sha256", COMPARE_KEY).update(String(value), "utf8").digest();
}

/** Constant-time credential equality without plain-hashing either side. */
export function credentialEquals(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (!presented || !expected) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}
