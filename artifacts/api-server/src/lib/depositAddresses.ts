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
import { canonicalEvmWallet, depositEventIdentity, exactDecimalEqual } from "./escrowDwR2.mjs";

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

/**
 * REL-02 sibling / DEP-01/02: deposit schema is migration-owned
 * (0011_escrow_dw_r2). Runtime code verifies it and fails closed;
 * it never creates tables or alters columns on the money path.
 */
let depositSchemaReady: Promise<void> | null = null;
export function assertDepositSchema(
  database: { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> } = pool as any,
): Promise<void> {
  if (database !== (pool as any)) return verifyDepositSchema(database);
  depositSchemaReady ??= verifyDepositSchema(database)
    .catch((error) => { depositSchemaReady = null; throw error; });
  return depositSchemaReady;
}

export async function verifyDepositSchema(
  database: { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> },
): Promise<void> {
  const { rows } = await database.query(
    `SELECT
       to_regclass('evm_deposit_addresses') IS NOT NULL AS addresses_ok,
       to_regclass('evm_deposits_verified') IS NOT NULL AS verified_ok,
       (SELECT count(*) FROM information_schema.columns
         WHERE table_name = 'evm_deposits_verified'
           AND column_name IN ('event_index','recipient','deposit_address')) AS column_count,
       EXISTS (SELECT 1 FROM pg_indexes
         WHERE tablename = 'evm_deposits_verified'
           AND indexname = 'evm_deposits_verified_event_uidx') AS event_index_ok,
       EXISTS (SELECT 1 FROM pg_indexes
         WHERE tablename = 'evm_deposit_addresses'
           AND indexname = 'evm_deposit_addresses_user_wallet_lower_uidx') AS wallet_index_ok,
       EXISTS (SELECT 1 FROM pg_indexes
         WHERE tablename = 'evm_deposit_addresses'
           AND indexname = 'evm_deposit_addresses_deposit_address_lower_uidx') AS address_index_ok`,
  );
  const row = rows[0] ?? {};
  if (!row.addresses_ok || !row.verified_ok || Number(row.column_count) !== 3
      || !row.event_index_ok || !row.wallet_index_ok || !row.address_index_ok) {
    throw new Error(
      "EVM deposit schema missing or incomplete; apply migration " +
      "0011_escrow_dw_r2 before deposit operation (fail closed).",
    );
  }
}

/** Returns existing or freshly-generated deposit address for an EVM wallet. */
export async function getOrCreateDepositAddress(
  userWallet: string,
): Promise<{ depositAddress: string; isNew: boolean }> {
  // DEP-02: canonical lowercase identity on lookup AND insert, so a
  // checksummed and a lowercase spelling are the same owner.
  const owner = canonicalEvmWallet(userWallet);
  await assertDepositSchema();

  const existing = await findDepositAddress(owner);
  if (existing) return { depositAddress: existing, isNew: false };

  const { privateKey, address } = generateEvmKeypair();
  const enc = encrypt(privateKey);

  const inserted = await pool.query<{ deposit_address: string }>(
    `INSERT INTO evm_deposit_addresses (user_wallet, deposit_address, encrypted_key)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING deposit_address`,
    [owner, address, enc],
  );
  if (inserted.rows[0]) {
    return { depositAddress: inserted.rows[0].deposit_address, isNew: true };
  }

  // A concurrent request stored an address first. Return the stored address,
  // never the freshly generated address whose key was discarded.
  const raced = await findDepositAddress(owner);
  if (raced) return { depositAddress: raced, isNew: false };
  throw new Error("Failed to load the EVM deposit address after creation.");
}

async function findDepositAddress(owner: string): Promise<string | null> {
  const { rows } = await pool.query<{ deposit_address: string }>(
    "SELECT deposit_address FROM evm_deposit_addresses WHERE lower(user_wallet) = $1",
    [owner],
  );
  if (rows.length > 1) {
    throw new Error("Duplicate EVM deposit addresses for this wallet; reconcile before use.");
  }
  return rows[0]?.deposit_address ?? null;
}

/** Returns just the deposit address (null if not yet provisioned). */
export async function getDepositAddress(
  userWallet: string,
): Promise<string | null> {
  const owner = canonicalEvmWallet(userWallet);
  await assertDepositSchema();
  return findDepositAddress(owner);
}

/** True if this exact deposit EVENT has already been credited (DEP-01). */
export async function isDepositAlreadyCredited(
  txHash: string,
  chainId: number,
  eventIndex?: number,
): Promise<boolean> {
  await assertDepositSchema();
  if (eventIndex === undefined) {
    const { rows } = await pool.query(
      "SELECT 1 FROM evm_deposits_verified WHERE lower(tx_hash) = lower($1) AND chain_id = $2",
      [txHash, chainId],
    );
    return rows.length > 0;
  }
  const { rows } = await pool.query(
    `SELECT 1 FROM evm_deposits_verified
      WHERE lower(tx_hash) = lower($1) AND chain_id = $2 AND event_index = $3`,
    [txHash, chainId, eventIndex],
  );
  return rows.length > 0;
}

export interface VerifiedDepositEvent {
  txHash:     string;
  chainId:    number;
  /** Log index of the transfer event; -1 for the native value transfer. */
  eventIndex: number;
  userWallet: string;
  asset:      string;
  amount:     string;
  /** On-chain recipient of the event; must be the owner's deposit address. */
  recipient:  string;
  depositAddress: string;
}

function bindDepositEvent(params: VerifiedDepositEvent) {
  const identity = depositEventIdentity({
    chainId: params.chainId, txHash: params.txHash,
    eventIndex: params.eventIndex, recipient: params.recipient,
    asset: params.asset, amount: params.amount,
  });
  const owner = canonicalEvmWallet(params.userWallet);
  const depositAddress = canonicalEvmWallet(params.depositAddress);
  if (identity.recipient !== depositAddress) {
    throw new Error("Deposit event refused: recipient is not the owner's deposit address.");
  }
  return { identity, owner, depositAddress };
}

/**
 * DEP-01 authoritative ownership: the recipient must be the deposit
 * address stored for this owner in evm_deposit_addresses — caller-
 * supplied consistency (recipient === depositAddress argument) proves
 * nothing. Exactly one registry row, checked inside the credit
 * transaction under FOR SHARE so the address cannot change mid-credit.
 */
async function assertAuthoritativeDepositOwner(
  client: { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> },
  owner: string, depositAddress: string,
): Promise<void> {
  const { rows } = await client.query(
    `SELECT deposit_address FROM evm_deposit_addresses
      WHERE lower(user_wallet) = $1 FOR SHARE`,
    [owner],
  );
  if (rows.length !== 1) {
    throw new Error(
      "Deposit event refused: no unique registered deposit address for this wallet; reconcile ownership first.");
  }
  if (String(rows[0].deposit_address).toLowerCase() !== depositAddress) {
    throw new Error(
      "Deposit event refused: recipient is not the registered deposit address for this wallet.");
  }
}

/** Record a verified deposit event so it cannot be double-credited. */
export async function recordVerifiedDeposit(
  params: VerifiedDepositEvent,
): Promise<boolean> {
  const { identity, owner, depositAddress } = bindDepositEvent(params);
  await assertDepositSchema();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertAuthoritativeDepositOwner(client, owner, depositAddress);
    const { rows } = await client.query(
    `INSERT INTO evm_deposits_verified
       (tx_hash, chain_id, user_wallet, asset, amount, deposit_address, event_index, recipient)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (chain_id, lower(tx_hash), event_index)
       WHERE event_index IS NOT NULL DO NOTHING
     RETURNING tx_hash`,
    [identity.txHash, identity.chainId, owner, identity.asset, identity.amount,
     depositAddress, identity.eventIndex, identity.recipient],
    );
    await client.query("COMMIT");
    return rows.length === 1;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomically record a one-time deposit EVENT dedup row AND credit the
 * user's available balance in a single transaction (DEP-01). Dedup keys
 * (chain_id, tx_hash, event_index) with recipient/asset/amount bound and
 * re-checked against any existing row for that event: a replay naming a
 * different recipient, asset, amount or owner is refused, a second
 * distinct event in the same transaction credits normally, and a legacy
 * tx-level row (event_index NULL, pre-0011) for the same transaction
 * blocks event credit until an operator reconciles history — it may
 * already have credited one of this transaction's events.
 * Returns true the first (and only) time a credit is applied.
 *
 * Note: recurring balance-sweep credits remain disabled until the EVM watcher
 * has a verified ownership map and approved historical baseline.
 */
export async function recordAndCreditDeposit(
  params: VerifiedDepositEvent,
): Promise<boolean> {
  const { identity, owner, depositAddress } = bindDepositEvent(params);
  const gate = spotGateDecision("depositCrediting", process.env);
  if (!gate.allowed) throw new Error(gate.code ?? "Deposit crediting disabled");
  // DW-11: explicit per-event cap + allowlist envelope, fail-closed.
  const envelope = depositEnvelopeDecision(
    { walletAddress: owner, amount: identity.amount }, process.env);
  if (!envelope.allowed) throw new Error(envelope.code ?? "Deposit envelope refused");
  assertLedgerIdentityAllowed(owner);
  await assertDepositSchema();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertAuthoritativeDepositOwner(client, owner, depositAddress);

    const { rows: legacy } = await client.query(
      `SELECT 1 FROM evm_deposits_verified
        WHERE chain_id = $1 AND lower(tx_hash) = $2 AND event_index IS NULL
        FOR UPDATE`,
      [identity.chainId, identity.txHash],
    );
    if (legacy.length > 0) {
      throw new Error(
        "Deposit event refused: a legacy tx-level record exists for this " +
        "transaction; operator must reconcile history before event credit.",
      );
    }

    const { rows: inserted } = await client.query(
      `INSERT INTO evm_deposits_verified
         (tx_hash, chain_id, user_wallet, asset, amount, deposit_address, event_index, recipient)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (chain_id, lower(tx_hash), event_index)
         WHERE event_index IS NOT NULL DO NOTHING
       RETURNING tx_hash`,
      [identity.txHash, identity.chainId, owner, identity.asset, identity.amount,
       depositAddress, identity.eventIndex, identity.recipient],
    );

    if (inserted.length === 0) {
      // Replay: credit nothing, but verify the recorded event is the
      // same claim — a mismatched replay is an error, not a silent no-op.
      const { rows: existing } = await client.query<{
        user_wallet: string; asset: string; amount: string;
        recipient: string | null; deposit_address: string | null;
      }>(
        `SELECT user_wallet, asset, amount::text, recipient, deposit_address
           FROM evm_deposits_verified
          WHERE chain_id = $1 AND lower(tx_hash) = $2 AND event_index = $3`,
        [identity.chainId, identity.txHash, identity.eventIndex],
      );
      const row = existing[0];
      const sameAmount = row != null
        && exactDecimalEqual(row.amount, identity.amount);
      if (!row || row.user_wallet.toLowerCase() !== owner
          || row.asset !== identity.asset || !sameAmount
          || row.recipient?.toLowerCase() !== identity.recipient
          || row.deposit_address?.toLowerCase() !== depositAddress) {
        throw new Error("Deposit event refused: replay does not match the recorded event.");
      }
      await client.query("ROLLBACK");
      return false;
    }

    // DW-03: revalidate halt + envelope inside the transaction, immediately
    // before the ledger mutation; failure rolls back dedup row and credit.
    const freshGate = spotGateDecision("depositCrediting", process.env);
    if (!freshGate.allowed) throw new Error(freshGate.code ?? "Deposit crediting disabled");
    const freshEnvelope = depositEnvelopeDecision(
      { walletAddress: owner, amount: identity.amount }, process.env);
    if (!freshEnvelope.allowed) throw new Error(freshEnvelope.code ?? "Deposit envelope refused");
    await creditBalanceCanonical(client, owner, identity.asset, identity.amount);

    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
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
