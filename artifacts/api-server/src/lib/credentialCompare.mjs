import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const COMPARE_SALT = randomBytes(32);
const scryptAsync = promisify(scrypt);
// Bounded concurrency: async scrypt runs on libuv threadpool; cap in-flight
// + queue so auth load cannot monopolise event loop/threadpool. Overflow
// fails closed (false) rather than queueing unboundedly.
const MAX_IN_FLIGHT = 4, MAX_QUEUE = 16;
let inFlight = 0; const waiters = [];
async function acquire() {
  if (inFlight < MAX_IN_FLIGHT) { inFlight++; return true; }
  if (waiters.length >= MAX_QUEUE) return false;
  await new Promise(r => waiters.push(r)); return true; // slot transferred
}
function release() { const n = waiters.shift(); if (n) n(); else inFlight--; }
async function digest(value) {
  return scryptAsync(String(value), COMPARE_SALT, 32, { N: 16384, r: 8, p: 1 });
}
/** Constant-time credential equality, async + bounded. Fail-closed. */
export async function credentialEquals(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (!presented || !expected) return false;
  if (!(await acquire())) return false;
  try {
    const [a, b] = await Promise.all([digest(presented), digest(expected)]);
    return timingSafeEqual(a, b);
  } catch { return false; } finally { release(); }
}
