/**
 * exchangeHotWallet.ts — OrahDEX
 *
 * Manages the platform's EVM hot wallet used for paying out user withdrawals.
 *
 * Key hierarchy (same pattern as BSV settlement wallet):
 *   1. EXCHANGE_HOT_WALLET_KEY env var  — operator-supplied 0x-hex private key
 *   2. DB: platform_settings.key = "exchange_hot_wallet_key"  — auto-generated + AES-256-GCM encrypted
 *   3. If neither exists → generates a fresh keypair, encrypts, and persists
 *
 * The raw private key is NEVER returned to clients.
 * Only the address is exposed via admin endpoints.
 */

import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  randomBytes,
  createDecipheriv,
  scryptSync,
} from "node:crypto";
import { db } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { logger } from "./logger.js";
import { getRequiredEnv } from "./requiredEnv.js";
import {
  decryptServerSecret,
  encryptServerSecret,
  isServerSecretEnvelope,
  loadCurrentServerEncryptionKey,
  loadServerEncryptionKeys,
} from "./serverSecretEncryption.js";

// ── Encryption (AES-256-GCM) ───────────────────────────────────────────────────
// Format v2 (new): salt:iv:tag:ciphertext  — 4 hex parts, per-key random salt
// Format v1 (legacy): iv:tag:ciphertext   — 3 hex parts, fixed salt (deprecated)

const LEGACY_SALT = "orahdex-hot-wallet-salt-v1";

function deriveLegacyKey(salt: Buffer | string): Buffer {
  return scryptSync(
    getRequiredEnv("EVM_WALLET_SECRET", "[FATAL] EVM_WALLET_SECRET is not set. Refusing to derive hot-wallet encryption keys."),
    salt,
    32,
  ) as Buffer;
}

function encrypt(plain: string): string {
  const keys = loadCurrentServerEncryptionKey(
    "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY",
    "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY_NEXT",
  );
  return encryptServerSecret(plain, "exchange-hot-wallet", keys);
}

function decrypt(stored: string): string {
  if (isServerSecretEnvelope(stored)) {
    return decryptServerSecret(
      stored,
      "exchange-hot-wallet",
      loadServerEncryptionKeys(
        "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY",
        "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY_NEXT",
      ),
    );
  }
  const parts = stored.split(":");
  let ivHex: string, tagHex: string, encHex: string;
  let key: Buffer;
  if (parts.length === 4) {
    // v2: per-key random salt
    const [saltHex, iv, tag, enc] = parts;
    key = deriveLegacyKey(Buffer.from(saltHex!, "hex"));
    ivHex = iv!; tagHex = tag!; encHex = enc!;
  } else {
    // v1 legacy: fixed salt
    const [iv, tag, enc] = parts;
    key = deriveLegacyKey(LEGACY_SALT);
    ivHex = iv!; tagHex = tag!; encHex = enc!;
  }
  const d   = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"), { authTagLength: 16 });
  d.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([d.update(Buffer.from(encHex, "hex")), d.final()]).toString("utf8");
}

// ── EVM keypair ────────────────────────────────────────────────────────────────

function checksumAddress(hex: string): string {
  const addr    = hex.toLowerCase();
  const hashHex = Buffer.from(keccak_256(Buffer.from(addr, "utf8"))).toString("hex");
  return "0x" + [...addr].map((c, i) => parseInt(hashHex[i], 16) >= 8 ? c.toUpperCase() : c).join("");
}

function generateEvmKeypair(): { privKeyHex: `0x${string}`; address: string } {
  const priv  = randomBytes(32);
  const pub   = secp.getPublicKey(priv, false);      // 65-byte uncompressed
  const hash  = keccak_256(pub.slice(1));             // skip 0x04 prefix
  const addr  = checksumAddress(Buffer.from(hash.slice(-20)).toString("hex"));
  return { privKeyHex: `0x${Buffer.from(priv).toString("hex")}`, address: addr };
}

// ── DB helpers ─────────────────────────────────────────────────────────────────

async function getSetting(key: string): Promise<string | null> {
  const rows = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, key));
  return rows[0]?.value ?? null;
}

async function insertSettingIfAbsent(key: string, value: string): Promise<boolean> {
  const rows = await db.insert(platformSettingsTable)
    .values({ key, value })
    .onConflictDoNothing({ target: platformSettingsTable.key })
    .returning({ key: platformSettingsTable.key });
  return rows.length > 0;
}

async function ensureAddressSetting(address: string): Promise<void> {
  await insertSettingIfAbsent("exchange_hot_wallet_address", address);
  const storedAddress = await getSetting("exchange_hot_wallet_address");
  if (!storedAddress) {
    throw new Error("Exchange hot wallet address metadata could not be persisted.");
  }
  if (storedAddress.toLowerCase() !== address.toLowerCase()) {
    throw new Error("Exchange hot wallet address metadata does not match its stored key; refusing to replace either value.");
  }
}

// ── Public API ─────────────────────────────────────────────────────────────────

export interface HotWalletInfo {
  address:    string;
  privKeyHex: `0x${string}`;
  source:     "env" | "db" | "generated";
}

/**
 * Returns (or creates) the exchange EVM hot wallet.
 * Returns the private key hex IN MEMORY only — never persisted in plaintext.
 */
export async function getOrCreateEvmHotWallet(): Promise<HotWalletInfo> {
  // Helper: a string is "private-key shaped" if it's exactly 64 hex chars
  // (with optional 0x prefix → 66 total).
  const isPrivKeyShape = (s?: string): boolean => {
    if (!s) return false;
    const stripped = s.startsWith("0x") ? s.slice(2) : s;
    return stripped.length === 64 && /^[0-9a-fA-F]+$/.test(stripped);
  };
  const toAccount = (s: string, source: HotWalletInfo["source"] = "env"): HotWalletInfo => {
    const raw  = (s.startsWith("0x") ? s : `0x${s}`) as `0x${string}`;
    const pub  = secp.getPublicKey(Buffer.from(raw.slice(2), "hex"), false);
    const hash = keccak_256(pub.slice(1));
    const addr = checksumAddress(Buffer.from(hash.slice(-20)).toString("hex"));
    return { privKeyHex: raw, address: addr, source };
  };
  const accountFromStored = (stored: string, source: HotWalletInfo["source"]): HotWalletInfo => {
    try {
      return toAccount(decrypt(stored), source);
    } catch (error) {
      throw new Error("Stored exchange hot wallet could not be decrypted; refusing to replace it.", { cause: error });
    }
  };

  // 1a. Standard env var
  const envKey = process.env.EXCHANGE_HOT_WALLET_KEY;
  if (isPrivKeyShape(envKey)) return toAccount(envKey!);

  // 1b. Allow operators to reuse EVM_WALLET_SECRET as the hot wallet key ONLY
  // when EXCHANGE_HOT_WALLET_KEY_ALLOW_EVM_SECRET=1 is explicitly set.
  // This opt-in prevents silent key sharing between the escrow relayer and the
  // hot withdrawal wallet (key compromise would affect both roles otherwise).
  const allowSharedKey = process.env.EXCHANGE_HOT_WALLET_KEY_ALLOW_EVM_SECRET === "1";
  const evmSecret = process.env.EVM_WALLET_SECRET;
  if (allowSharedKey && isPrivKeyShape(evmSecret) && !isPrivKeyShape(envKey)) {
    logger.warn(
      "Using EVM_WALLET_SECRET as the exchange hot wallet key because " +
      "EXCHANGE_HOT_WALLET_KEY_ALLOW_EVM_SECRET=1 is set. " +
      "This shares one key between the escrow relayer and hot wallet. " +
      "Set EXCHANGE_HOT_WALLET_KEY to a separate key for production deployments."
    );
    return toAccount(evmSecret!);
  }
  if (!allowSharedKey && isPrivKeyShape(evmSecret) && !isPrivKeyShape(envKey)) {
    logger.warn(
      "EXCHANGE_HOT_WALLET_KEY is not set. EVM_WALLET_SECRET is a private key but " +
      "EXCHANGE_HOT_WALLET_KEY_ALLOW_EVM_SECRET is not set, so it will not be used " +
      "as the hot wallet key. Set EXCHANGE_HOT_WALLET_KEY for EVM withdrawals, or " +
      "set EXCHANGE_HOT_WALLET_KEY_ALLOW_EVM_SECRET=1 to share the key (not recommended)."
    );
  }

  // 2. DB (encrypted)
  const stored = await getSetting("exchange_hot_wallet_key");
  if (stored !== null) {
    const wallet = accountFromStored(stored, "db");
    await ensureAddressSetting(wallet.address);
    return wallet;
  }

  // 3. Generate fresh keypair and persist (encrypted)
  const candidate = generateEvmKeypair();
  const encrypted = encrypt(candidate.privKeyHex);
  let inserted: boolean;
  try {
    inserted = await insertSettingIfAbsent("exchange_hot_wallet_key", encrypted);
  } catch (writeError) {
    // An insert can commit even if its connection fails before acknowledging.
    // Read the winner instead of risking an upsert with a second key.
    const persistedAfterWrite = await getSetting("exchange_hot_wallet_key");
    if (persistedAfterWrite === null) throw writeError;
    const wallet = accountFromStored(persistedAfterWrite, "db");
    await ensureAddressSetting(wallet.address);
    return wallet;
  }
  const persisted = await getSetting("exchange_hot_wallet_key");
  if (persisted === null) {
    throw new Error("Exchange hot wallet key was not available after its insert; refusing to return an unpersisted wallet.");
  }
  const wallet = accountFromStored(persisted, inserted && persisted === encrypted ? "generated" : "db");
  await ensureAddressSetting(wallet.address);
  const { privKeyHex, address } = wallet;
  if (wallet.source === "generated") {
    logger.info({ address }, "Exchange EVM hot wallet generated — fund this address to enable auto-withdrawals");
  }
  return { privKeyHex, address, source: wallet.source };
}

/**
 * Address controlled by an existing stored (encrypted) hot-wallet key.
 * Read-only: never generates, persists, or returns key material. Throws
 * a generic error when the stored value cannot be decrypted, so callers
 * refuse instead of replacing the key (re-audit 17, R17-8).
 */
export function hotWalletAddressFromStoredKey(stored: string): string {
  let privateKeyHex: string;
  try {
    privateKeyHex = decrypt(stored);
  } catch (error) {
    throw new Error("Stored exchange hot wallet could not be decrypted; refusing to replace it.", { cause: error });
  }
  const raw = privateKeyHex.startsWith("0x") ? privateKeyHex.slice(2) : privateKeyHex;
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("Stored exchange hot wallet could not be decrypted; refusing to replace it.");
  }
  const pub = secp.getPublicKey(Buffer.from(raw, "hex"), false);
  const hash = keccak_256(pub.slice(1));
  return checksumAddress(Buffer.from(hash.slice(-20)).toString("hex"));
}

/**
 * Fresh hot-wallet key material for the explicitly guarded operator
 * generation path only: returns the address and the encrypted key to
 * persist. The plaintext key never leaves this module.
 */
export function createEncryptedEvmHotWalletKey(): { address: string; encryptedKey: string } {
  const candidate = generateEvmKeypair();
  return { address: candidate.address, encryptedKey: encrypt(candidate.privKeyHex) };
}

/** Returns just the address (no key) — safe to expose to admin UI */
export async function getEvmHotWalletAddress(): Promise<string> {
  // Always go through the full loader so the swap-tolerant env logic applies.
  const { address } = await getOrCreateEvmHotWallet();
  return address;
}
