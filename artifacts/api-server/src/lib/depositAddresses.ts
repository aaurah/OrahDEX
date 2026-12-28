import { spotGateDecision } from "./spotTradingFlags.mjs";
import { depositEnvelopeDecision } from "./dwPolicy.mjs";
/**
 * depositAddresses.ts
 *
 * Manages per-user OrahDEX deposit addresses for external EVM wallets.
 * Each user wallet gets a unique custodial EVM address they can send funds to.
 * OrahDEX controls the private key; the address is only used to receive deposits.
 *
 * Deposit flow:
 *   1. User calls GET /deposit/address → receives their dedicated deposit address
 *   2. User sends ETH/tokens to that address on-chain
 *   3. User calls POST /deposit/verify with txHash → server verifies and credits ledger
 */

import * as secp from "@noble/secp256k1";
import { creditBalanceCanonical } from "./canonicalCredit.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  scryptSync,
} from "node:crypto";
import { pool } from "@workspace/db";
import { assertLedgerIdentityAllowed } from "./reservedLedgerIdentity.mjs";

const EVM_SECRET = process.env.EVM_WALLET_SECRET ?? "";

function deriveKeyV1(): Buffer {
  // Legacy: fixed salt — shared AES key across all keys. Kept for decryption only.
  return scryptSync(EVM_SECRET, "orahdex-deposit-addr-salt-v1", 32) as Buffer;
}

function deriveKeyV2(salt: Buffer): Buffer {
  // v2: per-key random 32-byte salt — each key gets a unique derived AES key.
  return scryptSync(EVM_SECRET, salt, 32) as Buffer;
}

function encrypt(plaintext: string): string {
  if (!EVM_SECRET) {
    throw new Error("EVM_WALLET_SECRET is not configured; refusing to encrypt deposit keys without a secret.");
  }
  // v2 format: salt:iv:tag:ciphertext (4 hex parts, per-key random salt)
  const salt   = randomBytes(32);
  const key    = deriveKeyV2(salt);
  const iv     = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc    = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag    = cipher.getAuthTag();
  return [salt.toString("hex"), iv.toString("hex"), tag.toString("hex"), enc.toString("hex")].join(":");
}

export function decryptDepositKey(stored: string): string {
  const parts = stored.split(":");
  if (parts.length === 4) {
    // v2: salt:iv:tag:ciphertext
    const [saltHex, ivHex, tagHex, encHex] = parts;
    const key = deriveKeyV2(Buffer.from(saltHex, "hex"));
    const iv  = Buffer.from(ivHex, "hex");
    const tag = Buffer.from(tagHex, "hex");
    const enc = Buffer.from(encHex, "hex");
    const d   = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  }
  // v1 legacy: iv:tag:ciphertext (fixed shared salt)
  const [ivHex, tagHex, encHex] = parts;
  const key = deriveKeyV1();
  const iv  = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const enc = Buffer.from(encHex, "hex");
  const d   = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

function toChecksumAddress(hexAddr: string): string {
  const addr    = hexAddr.toLowerCase();
  const hash    = keccak_256(Buffer.from(addr, "utf8"));
  const hashHex = Buffer.from(hash).toString("hex");
  let out = "0x";
  for (let i = 0; i < addr.length; i++) {
    out += parseInt(hashHex[i], 16) >= 8 ? addr[i].toUpperCase() : addr[i];
  }
  return out;
}

/**
 * Positive proof that the stored encrypted key controls `address`:
 * decrypt it and require the derived address to match exactly
 * (case-insensitive). Any malformed key/ciphertext fails closed.
 */
export function verifyDepositKeyMatchesAddress(
  encryptedKey: string,
  address: string,
): boolean {
  try {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
    const privateKey = decryptDepositKey(encryptedKey).trim();
    const hex = privateKey.startsWith("0x") ? privateKey.slice(2) : privateKey;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;
    const pubBytes = secp.getPublicKey(Buffer.from(hex, "hex"), false);
    const hash = keccak_256(pubBytes.slice(1));
    const derived = "0x" + Buffer.from(hash.slice(-20)).toString("hex");
    return derived.toLowerCase() === address.toLowerCase();
  } catch {
    return false;
  }
}

function generateEvmKeypair(): { privateKey: string; address: string } {
  const privBytes = randomBytes(32);
  const pubBytes  = secp.getPublicKey(privBytes, false);
  const hash      = keccak_256(pubBytes.slice(1));
  const addrHex   = Buffer.from(hash.slice(-20)).toString("hex");
  return {
    privateKey: "0x" + Buffer.from(privBytes).toString("hex"),
    address:    toChecksumAddress(addrHex),
  };
}

async function ensureTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS evm_deposit_addresses (
      user_wallet    TEXT PRIMARY KEY,
      deposit_address TEXT NOT NULL,
      encrypted_key  TEXT NOT NULL,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS evm_deposits_verified (
      tx_hash        TEXT NOT NULL,
      chain_id       INT  NOT NULL,
      user_wallet    TEXT NOT NULL,
      asset          TEXT NOT NULL,
      amount         NUMERIC(36,18) NOT NULL,
      verified_at    TIMESTAMPTZ DEFAULT NOW(),
      deposit_address TEXT,
      PRIMARY KEY (tx_hash, chain_id)
    )
  `);
  // Per-address attribution for the EVM watcher floor (re-audit 13 N4):
  // legacy rows have NULL and are treated as unattributed/ambiguous there.
  await pool.query(
    `ALTER TABLE evm_deposits_verified ADD COLUMN IF NOT EXISTS deposit_address TEXT`,
  );
}

/** Returns existing or freshly-generated deposit address for an EVM wallet. */
export async function getOrCreateDepositAddress(
  userWallet: string,
): Promise<{ depositAddress: string; isNew: boolean }> {
  await ensureTable();

  const { rows } = await pool.query<{ deposit_address: string }>(
    "SELECT deposit_address FROM evm_deposit_addresses WHERE user_wallet = $1",
    [userWallet],
  );

  if (rows.length > 0) {
    return { depositAddress: rows[0].deposit_address, isNew: false };
  }

  const { privateKey, address } = generateEvmKeypair();
  const enc = encrypt(privateKey);

  const inserted = await pool.query<{ deposit_address: string }>(
    `INSERT INTO evm_deposit_addresses (user_wallet, deposit_address, encrypted_key)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_wallet) DO NOTHING
     RETURNING deposit_address`,
    [userWallet, address, enc],
  );
  if (inserted.rows[0]) {
    return { depositAddress: inserted.rows[0].deposit_address, isNew: true };
  }

  // A concurrent request stored an address first. Return the stored address,
  // never the freshly generated address whose key was discarded.
  const { rows: raced } = await pool.query<{ deposit_address: string }>(
    "SELECT deposit_address FROM evm_deposit_addresses WHERE user_wallet = $1",
    [userWallet],
  );
  if (raced[0]) {
    return { depositAddress: raced[0].deposit_address, isNew: false };
  }
  throw new Error("Failed to load the EVM deposit address after creation.");
}

/** Returns just the deposit address (null if not yet provisioned). */
export async function getDepositAddress(
  userWallet: string,
): Promise<string | null> {
  await ensureTable();
  const { rows } = await pool.query<{ deposit_address: string }>(
    "SELECT deposit_address FROM evm_deposit_addresses WHERE user_wallet = $1",
    [userWallet],
  );
  return rows[0]?.deposit_address ?? null;
}

/** Returns true if this tx has already been credited. */
export async function isDepositAlreadyCredited(
  txHash: string,
  chainId: number,
): Promise<boolean> {
  await ensureTable();
  const { rows } = await pool.query(
    "SELECT 1 FROM evm_deposits_verified WHERE tx_hash = $1 AND chain_id = $2",
    [txHash, chainId],
  );
  return rows.length > 0;
}

/** Record a verified deposit so it cannot be double-credited. */
export async function recordVerifiedDeposit(params: {
  txHash:     string;
  chainId:    number;
  userWallet: string;
  asset:      string;
  amount:     string;
  depositAddress?: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO evm_deposits_verified (tx_hash, chain_id, user_wallet, asset, amount, deposit_address)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING`,
    [params.txHash, params.chainId, params.userWallet, params.asset, params.amount,
     params.depositAddress?.toLowerCase() ?? null],
  );
}

/**
 * Atomically record a one-time deposit dedup row AND credit the user's available
 * balance in a single transaction. The INSERT uses ON CONFLICT DO NOTHING so that
 * if (tx_hash, chain_id) already exists the rowCount is 0, the transaction is rolled
 * back and false is returned — preventing double-credit on retried requests.
 * Returns true the first (and only) time a credit is applied.
 *
 * Note: recurring balance-sweep credits remain disabled until the EVM watcher
 * has a verified ownership map and approved historical baseline.
 */
export async function recordAndCreditDeposit(params: {
  txHash:     string;
  chainId:    number;
  userWallet: string;
  asset:      string;
  amount:     string;
  depositAddress?: string;
}): Promise<boolean> {
  const gate = spotGateDecision("depositCrediting", process.env);
  if (!gate.allowed) throw new Error(gate.code ?? "Deposit crediting disabled");
  // DW-11: explicit per-event cap + allowlist envelope, fail-closed.
  const envelope = depositEnvelopeDecision(
    { walletAddress: params.userWallet, amount: params.amount }, process.env);
  if (!envelope.allowed) throw new Error(envelope.code ?? "Deposit envelope refused");
  assertLedgerIdentityAllowed(params.userWallet);
  await ensureTable();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Insert the dedup row — ON CONFLICT DO NOTHING returns rowCount 0 if already present
    const { rowCount } = await client.query(
      `INSERT INTO evm_deposits_verified (tx_hash, chain_id, user_wallet, asset, amount, deposit_address)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tx_hash, chain_id) DO NOTHING`,
      [params.txHash, params.chainId, params.userWallet, params.asset, params.amount,
       params.depositAddress?.toLowerCase() ?? null],
    );

    if (!rowCount) {
      // Already credited — nothing to do
      await client.query("ROLLBACK");
      return false;
    }

    // DW-03: revalidate halt + envelope inside the transaction, immediately
    // before the ledger mutation; failure rolls back dedup row and credit.
    const freshGate = spotGateDecision("depositCrediting", process.env);
    if (!freshGate.allowed) throw new Error(freshGate.code ?? "Deposit crediting disabled");
    const freshEnvelope = depositEnvelopeDecision(
      { walletAddress: params.userWallet, amount: params.amount }, process.env);
    if (!freshEnvelope.allowed) throw new Error(freshEnvelope.code ?? "Deposit envelope refused");
    await creditBalanceCanonical(client, params.userWallet, params.asset, params.amount);

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Legacy sweep helper retained for compatibility, but disabled because it
 * cannot verify address ownership, establish a safe first-scan baseline, or
 * reconcile transaction-level credits. The guarded watcher owns this path.
 */
export async function sweepAndCreditDeposit(params: {
  sweepKey:   string;
  chainId:    number;
  userWallet: string;
  asset:      string;
  balanceNative: number;
}): Promise<{ ok: false } | { ok: true; delta: number }> {
  void params;
  throw new Error("Legacy EVM deposit sweep is disabled; only the verified watcher may reconcile deposits.");
}
