import crypto from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

function apiKeyPepper(): string {
  const pepper = process.env["API_KEY_HMAC_SECRET"];
  if (!pepper) {
    throw new Error("API_KEY_HMAC_SECRET environment variable is required but not set");
  }
  return pepper;
}

/**
 * Hash an API key off the event loop. scrypt is memory-hard; the async form
 * runs on libuv's worker pool so a burst of API-key requests cannot block
 * request handling. The server-side pepper is the salt, so leaked hashes
 * cannot be attacked without the secret.
 */
export async function apiKeyHash(secret: string): Promise<string> {
  const pepper = apiKeyPepper();
  const digest = await scryptAsync(secret, Buffer.from(pepper), 32, {
    N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
  });
  return digest.toString("hex");
}
