import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export async function derivePin(pin: string, salt: string): Promise<string> {
  if (!/^\d{6}$/.test(pin)) throw new Error("Use a six-digit PIN.");
  return bytesToHex(await pbkdf2Async(sha256, pin, salt, {
    c: 210_000, dkLen: 32, asyncTick: 10,
  }));
}

export function equalHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
