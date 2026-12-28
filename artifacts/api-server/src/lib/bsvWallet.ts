/**
 * BSV Settlement Wallet — OrahDEX
 *
 * Manages the platform's on-chain BSV settlement address.
 * Private key is stored in platformSettingsTable (key: "bsv_settlement_wif").
 * On first boot a fresh key-pair is generated automatically.
 *
 * Address type: P2PKH (pay-to-public-key-hash), mainnet (version byte 0x00).
 *
 * Crypto stack (all pure-JS, no native addons):
 *   @noble/secp256k1  — secp256k1 ECDSA / public-key derivation
 *   node:crypto       — SHA-256, RIPEMD-160, random bytes
 */

import * as secp from "@noble/secp256k1";
import crypto from "node:crypto";
import { db } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { and, eq } from "drizzle-orm";
import { logger } from "./logger.js";
import { BSV_NET, getBsvNetworkConfig, type BsvNetwork } from "./bsvNetworkConfig.js";
import { arcBroadcast } from "./arcBroadcaster.js";
import {
  decryptServerSecret,
  encryptServerSecret,
  isServerSecretEnvelope,
  loadCurrentServerEncryptionKey,
  loadServerEncryptionKeys,
} from "./serverSecretEncryption.js";

const BSV_SETTLEMENT_ENCRYPTION_KEY = "BSV_SETTLEMENT_ENCRYPTION_KEY";
const BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT = "BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT";

function encryptSettlementWif(wif: string): string {
  const keys = loadCurrentServerEncryptionKey(
    BSV_SETTLEMENT_ENCRYPTION_KEY,
    BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT,
  );
  return encryptServerSecret(wif, "bsv-settlement-wallet", keys);
}

function decryptSettlementWif(value: string): string {
  if (!isServerSecretEnvelope(value)) return value; // legacy plaintext, retained for controlled migration
  return decryptServerSecret(
    value,
    "bsv-settlement-wallet",
    loadServerEncryptionKeys(BSV_SETTLEMENT_ENCRYPTION_KEY, BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT),
  );
}

/* ── Base-58 alphabet (Bitcoin / BSV) ──────────────────────────────────── */
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(str: string): Buffer {
  let n = 0n;
  for (const c of str) {
    const idx = B58.indexOf(c);
    if (idx < 0) throw new Error(`Invalid base58 char: ${c}`);
    n = n * 58n + BigInt(idx);
  }
  let leadingZeros = 0;
  for (const c of str) { if (c === "1") leadingZeros++; else break; }
  const hex = n.toString(16);
  const buf = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  return Buffer.concat([Buffer.alloc(leadingZeros), buf]);
}

function base58Encode(buf: Buffer): string {
  let n = BigInt("0x" + buf.toString("hex") || "00");
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (let i = 0; i < buf.length && buf[i] === 0; i++) s = "1" + s;
  return s;
}

function base58Check(payload: Buffer, version: number): string {
  const versioned = Buffer.concat([Buffer.from([version]), payload]);
  const c1 = crypto.createHash("sha256").update(versioned).digest();
  const c2 = crypto.createHash("sha256").update(c1).digest();
  return base58Encode(Buffer.concat([versioned, c2.slice(0, 4)]));
}

export function hash160(data: Buffer | Uint8Array): Buffer {
  const sha = crypto.createHash("sha256").update(data).digest();
  return crypto.createHash("ripemd160").update(sha).digest();
}

/* ── Key derivation ─────────────────────────────────────────────────────── */

/** Derive a WIF (Wallet Import Format) string from a raw 32-byte private key */
export function privKeyToWif(privKey: Buffer): string {
  return base58Check(Buffer.concat([privKey, Buffer.from([0x01])]), BSV_NET.wifVersion);
}

/** Recover raw 32-byte private key from WIF */
export function wifToPrivKey(wif: string): Buffer {
  // base58 decode
  let n = 0n;
  for (const c of wif) { n = n * 58n + BigInt(B58.indexOf(c)); }
  const hex = n.toString(16).padStart(74, "0"); // 1 version + 32 key + 1 compressed + 4 checksum = 38 bytes = 76 hex
  const buf = Buffer.from(hex, "hex");
  // strip version byte, compressed flag, checksum
  return buf.slice(1, 33);
}

function isValidCompressedWif(wif: string): boolean {
  try {
    const decoded = base58Decode(wif);
    if (decoded.length !== 38 || decoded[33] !== 0x01) return false;
    return dsha256(decoded.subarray(0, 34)).subarray(0, 4).equals(decoded.subarray(34));
  } catch {
    return false;
  }
}

/** Derive P2PKH address from 32-byte private key */
export function privKeyToAddress(privKey: Buffer): string {
  const pubKey = secp.getPublicKey(privKey, true); // compressed 33 bytes
  const h160   = hash160(Buffer.from(pubKey));
  return base58Check(h160, BSV_NET.p2pkhVersion);
}

/** Get compressed public key bytes from private key */
export function privKeyToPubKey(privKey: Buffer): Buffer {
  return Buffer.from(secp.getPublicKey(privKey, true));
}

/** Derive P2PKH address from a compressed public key (33-byte hex or Buffer) */
export function pubKeyToAddress(
  pubKeyHexOrBuf: string | Buffer | Uint8Array,
  network: BsvNetwork = BSV_NET.network,
): string {
  const buf = typeof pubKeyHexOrBuf === "string"
    ? Buffer.from(pubKeyHexOrBuf.replace(/^0x/, ""), "hex")
    : Buffer.from(pubKeyHexOrBuf);
  const h160 = hash160(buf);
  return base58Check(h160, getBsvNetworkConfig(network).p2pkhVersion);
}

/** Check whether a string looks like a BSV P2PKH address on the configured network */
export function isBsvAddress(addr: string, network: BsvNetwork = BSV_NET.network): boolean {
  return getBsvNetworkConfig(network).addressRegex.test(addr);
}

/** Check whether a string looks like a paymail address (user@domain.tld) */
export function isPaymail(addr: string): boolean {
  // Use [^@\s.]+ in domain parts to avoid ReDoS via backtracking on inputs with no dot
  return /^[^@\s]+@[^@\s.]+\.[^@\s.]+$/.test(addr);
}

/* ── Persistent key storage ─────────────────────────────────────────────── */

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

async function replaceSettingIfUnchanged(key: string, expected: string, value: string): Promise<boolean> {
  const rows = await db.update(platformSettingsTable)
    .set({ value, updatedAt: new Date() })
    .where(and(
      eq(platformSettingsTable.key, key),
      eq(platformSettingsTable.value, expected),
    ))
    .returning({ key: platformSettingsTable.key });
  return rows.length > 0;
}

async function ensureAddressSetting(address: string): Promise<void> {
  await insertSettingIfAbsent("bsv_settlement_address", address);
  const storedAddress = await getSetting("bsv_settlement_address");
  if (!storedAddress) {
    throw new Error("BSV settlement address metadata could not be persisted.");
  }
  if (storedAddress !== address) {
    throw new Error("BSV settlement address metadata does not match its stored key; refusing to replace either value.");
  }
}

export interface WalletInfo {
  address: string;
  wif: string;
  pubKeyHex: string;
  privKeyHex: string;
}

/** Load or generate the platform settlement wallet */
export async function getOrCreateWallet(): Promise<WalletInfo> {
  // 1. Try env secret first
  const envWif = process.env["BSV_SETTLEMENT_KEY"];
  if (envWif && envWif.length > 50) {
    const privKey = wifToPrivKey(envWif);
    return {
      address:    privKeyToAddress(privKey),
      wif:        envWif,
      pubKeyHex:  privKeyToPubKey(privKey).toString("hex"),
      privKeyHex: privKey.toString("hex"),
    };
  }

  const walletFromWif = (wif: string): WalletInfo => {
    if (!isValidCompressedWif(wif)) {
      throw new Error("Stored BSV settlement wallet is invalid; refusing to replace it.");
    }
    const privKey = wifToPrivKey(wif);
    return {
      address:    privKeyToAddress(privKey),
      wif,
      pubKeyHex:  privKeyToPubKey(privKey).toString("hex"),
      privKeyHex: privKey.toString("hex"),
    };
  };

  const walletFromStoredValue = async (storedValue: string): Promise<WalletInfo> => {
    const storedWif = decryptSettlementWif(storedValue);
    const wallet = walletFromWif(storedWif);

    // Legacy plaintext rows are migrated only if the value is still unchanged.
    // A concurrent reader must never replace ciphertext that another process
    // has already written.
    if (!isServerSecretEnvelope(storedValue)) {
      let encrypted: string | null = null;
      try {
        encrypted = encryptSettlementWif(storedWif);
      } catch {
        // Fail closed (C-4): never keep using a plaintext hot-wallet WIF
        // that cannot be envelope-encrypted. Operator sets
        // BSV_SETTLEMENT_ENCRYPTION_KEY (and rotates the wallet, since the
        // plaintext was exposed at rest) before settlement resumes.
        throw new Error(
          "BSV settlement wallet is stored as legacy plaintext and BSV_SETTLEMENT_ENCRYPTION_KEY is not configured; refusing to use it.",
        );
      }
      if (encrypted) {
        let migrated = false;
        try {
          migrated = await replaceSettingIfUnchanged(
            "bsv_settlement_wif",
            storedValue,
            encrypted,
          );
        } catch {
          throw new Error(
            "BSV settlement wallet legacy plaintext migration failed to persist; refusing to use the plaintext key.",
          );
        }
        if (!migrated) {
          const latest = await getSetting("bsv_settlement_wif");
          if (latest === null) {
            throw new Error("BSV settlement wallet disappeared during legacy-key migration.");
          }
          const latestWallet = walletFromWif(decryptSettlementWif(latest));
          if (latestWallet.address !== wallet.address) {
            throw new Error("BSV settlement wallet changed during legacy-key migration.");
          }
        }
      }
    }

    await ensureAddressSetting(wallet.address);
    return wallet;
  };

  // 2. Try DB
  const storedValue = await getSetting("bsv_settlement_wif");
  if (storedValue !== null) {
    return walletFromStoredValue(storedValue);
  }

  // 3. Generate fresh key and persist it
  if (!loadCurrentServerEncryptionKey(BSV_SETTLEMENT_ENCRYPTION_KEY, BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT).length) {
    throw new Error("BSV settlement encryption keys are not configured; refusing to store a new wallet key.");
  }
  const candidateWif = privKeyToWif(crypto.randomBytes(32));
  const encrypted = encryptSettlementWif(candidateWif);
  let inserted: boolean;
  try {
    inserted = await insertSettingIfAbsent("bsv_settlement_wif", encrypted);
  } catch (writeError) {
    // The database may have committed before the connection failed. Read the
    // persisted winner; never retry with an upsert or return an unpersisted key.
    const persistedAfterWrite = await getSetting("bsv_settlement_wif");
    if (persistedAfterWrite === null) throw writeError;
    return walletFromStoredValue(persistedAfterWrite);
  }

  const persisted = await getSetting("bsv_settlement_wif");
  if (persisted === null) {
    throw new Error("BSV settlement key was not available after its insert; refusing to return an unpersisted wallet.");
  }
  const wallet = await walletFromStoredValue(persisted);
  if (inserted) {
    logger.info({ address: wallet.address }, "BSV settlement wallet generated — fund this address to enable on-chain broadcasting");
  }
  return wallet;
}

/* ── UTXO & balance from WhatsOnChain ───────────────────────────────────── */

export interface Utxo {
  txid: string;
  vout: number;
  satoshis: number;
  height: number;
}

export interface WalletBalance {
  address: string;
  confirmedSatoshis: number;
  unconfirmedSatoshis: number;
  totalSatoshis: number;
  bsv: number;
  utxos: Utxo[];
  funded: boolean;
}

/* ── Address decoding ───────────────────────────────────────────────────── */

/** Extract the 20-byte hash160 from a BSV P2PKH address */
function decodeAddressToHash160(address: string): Buffer {
  const decoded = base58Decode(address); // [version(1) | hash160(20) | checksum(4)] = 25 bytes
  if (decoded.length !== 25) throw new Error(`Invalid BSV address (decoded length ${decoded.length})`);
  return decoded.slice(1, 21);
}

/* ── Raw-transaction helpers ────────────────────────────────────────────── */

function dsha256(data: Buffer): Buffer {
  const h1 = crypto.createHash("sha256").update(data).digest();
  return crypto.createHash("sha256").update(h1).digest();
}

function u32LE(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

export function toSatoshiBigInt(value: number | bigint | string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid satoshi amount: ${value}`);
    }
    return BigInt(value);
  }
  const v = value.trim();
  if (!/^\d+$/.test(v)) throw new Error(`Invalid satoshi amount string: ${value}`);
  return BigInt(v);
}

function u64LE(satoshis: number | bigint | string): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(toSatoshiBigInt(satoshis), 0);
  return b;
}

function varint(n: number): Buffer {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}

function p2pkhScript(address: string): Buffer {
  const h160 = decodeAddressToHash160(address);
  return Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), h160, Buffer.from([0x88, 0xac])]);
}

/** BSV BIP143 sighash (SIGHASH_ALL | SIGHASH_FORKID = 0x41) */
function bsvSighash(
  inputIdx: number,
  utxoSatoshis: number | bigint | string,
  scriptCode: Buffer,
  inputs: Array<{ txid: string; vout: number }>,
  outputsRaw: Buffer[],
): Buffer {
  const SIGHASH = 0x41;
  const SEQ = 0xffffffff;

  const prevouts    = Buffer.concat(inputs.map(i => Buffer.concat([Buffer.from(i.txid, "hex").reverse(), u32LE(i.vout)])));
  const hashPrevouts = dsha256(prevouts);
  const sequences   = Buffer.concat(inputs.map(() => u32LE(SEQ)));
  const hashSeq     = dsha256(sequences);
  const hashOutputs = dsha256(Buffer.concat(outputsRaw));

  const inp     = inputs[inputIdx];
  const outpoint = Buffer.concat([Buffer.from(inp.txid, "hex").reverse(), u32LE(inp.vout)]);

  const preimage = Buffer.concat([
    u32LE(1),           // version
    hashPrevouts,
    hashSeq,
    outpoint,
    varint(scriptCode.length), scriptCode,
    u64LE(utxoSatoshis),
    u32LE(SEQ),         // nSequence of this input
    hashOutputs,
    u32LE(0),           // locktime
    u32LE(SIGHASH),     // sighash type (4 bytes)
  ]);
  return dsha256(preimage);
}

/** DER-encode r||s (each 32 bytes, big-endian) from secp compact signature */
function derEncode(compact64: Uint8Array): Buffer {
  const pad = (b: Buffer) => (b[0] & 0x80) ? Buffer.concat([Buffer.from([0x00]), b]) : b;
  const r = pad(Buffer.from(compact64.slice(0, 32)));
  const s = pad(Buffer.from(compact64.slice(32, 64)));
  const inner = Buffer.concat([Buffer.from([0x02, r.length]), r, Buffer.from([0x02, s.length]), s]);
  return Buffer.concat([Buffer.from([0x30, inner.length]), inner]);
}

export interface BroadcastResult {
  txid:      string;
  hex:       string;
  arcTxid:   string | null;
  arcStatus: string | null;
}

/**
 * Build a BSV P2PKH transaction from UTXOs, sign, and broadcast via WhatsOnChain.
 * @param toAddress  Destination BSV address
 * @param satoshis   Amount to send in satoshis
 * @param wallet     Settlement wallet (private key)
 * @param utxos      Spendable UTXOs
 * @param feeSats    Miner fee in satoshis (default 500)
 */
export async function buildAndBroadcastBsvTx(
  toAddress: string,
  satoshis: number | bigint | string,
  wallet: WalletInfo,
  utxos: Utxo[],
  feeSats: number | bigint | string = 500,
  options?: {
    /** DW-R06: revalidated after signing, immediately before broadcast,
     *  with the signed txid so callers can journal it durably first. */
    guard?: (info: { txid: string }) => Promise<void> | void;
  },
): Promise<BroadcastResult> {
  const satoshisRaw = toSatoshiBigInt(satoshis);
  const feeRaw = toSatoshiBigInt(feeSats);

  // Select UTXOs
  let totalIn = 0n;
  const selected: Utxo[] = [];
  for (const u of utxos) {
    selected.push(u);
    totalIn += toSatoshiBigInt(u.satoshis);
    if (totalIn >= satoshisRaw + feeRaw) break;
  }
  if (totalIn < satoshisRaw + feeRaw) {
    throw new Error(
      `Insufficient BSV: wallet has ${totalIn} sat, need ${satoshisRaw + feeRaw} sat (incl. fee)`,
    );
  }

  const change = totalIn - satoshisRaw - feeRaw;
  const privKey     = Buffer.from(wallet.privKeyHex, "hex");
  const pubKeyBuf   = Buffer.from(wallet.pubKeyHex,  "hex"); // 33-byte compressed

  // Build outputs: [recipient, change if > dust]
  const toScript     = p2pkhScript(toAddress);
  const changeScript = p2pkhScript(wallet.address);
  const outputsRaw: Buffer[] = [
    Buffer.concat([u64LE(satoshisRaw), varint(toScript.length), toScript]),
    ...(change > 546n
      ? [Buffer.concat([u64LE(change), varint(changeScript.length), changeScript])]
      : []),
  ];

  const inputs = selected.map(u => ({ txid: u.txid, vout: u.vout }));
  const fromScript = p2pkhScript(wallet.address);

  // Sign each input
  const scriptSigs: Buffer[] = [];
  for (let i = 0; i < selected.length; i++) {
    const msgHash = bsvSighash(i, toSatoshiBigInt(selected[i].satoshis), fromScript, inputs, outputsRaw);
    const sig     = await secp.signAsync(msgHash, privKey, { lowS: true, prehash: false }); // returns compact Uint8Array [r|s]
    const der     = derEncode(sig); // compact [r|s] → DER
    const derWithType = Buffer.concat([der, Buffer.from([0x41])]); // SIGHASH_ALL|FORKID
    const scriptSig = Buffer.concat([
      varint(derWithType.length), derWithType,
      varint(pubKeyBuf.length),   pubKeyBuf,
    ]);
    scriptSigs.push(scriptSig);
  }

  // Serialize full transaction
  const serialInputs = selected.map((u, i) => Buffer.concat([
    Buffer.from(u.txid, "hex").reverse(),
    u32LE(u.vout),
    varint(scriptSigs[i].length), scriptSigs[i],
    u32LE(0xffffffff),
  ]));

  const txHex = Buffer.concat([
    u32LE(1),
    varint(serialInputs.length), ...serialInputs,
    varint(outputsRaw.length),   ...outputsRaw,
    u32LE(0),
  ]).toString("hex");

  // DW-R06: signed txid is known before transmission; the guard
  // revalidates the halt and journals it durably before any broadcast.
  const signedTxid = Buffer.from(dsha256(Buffer.from(txHex, "hex"))).reverse().toString("hex");
  if (options?.guard) await options.guard({ txid: signedTxid });

  // Broadcast via ARC (with automatic WoC fallback)
  const arcResult = await arcBroadcast(txHex);
  logger.info(
    { txid: arcResult.txid, arcStatus: arcResult.arcStatus, satoshis: satoshisRaw.toString(), toAddress },
    "BSV transaction broadcast",
  );
  return { txid: arcResult.txid, hex: txHex, arcTxid: arcResult.arcTxid, arcStatus: arcResult.arcStatus };
}

export async function fetchWalletBalance(address: string): Promise<WalletBalance> {
  const BASE = BSV_NET.wocBase;

  const empty: WalletBalance = {
    address, confirmedSatoshis: 0, unconfirmedSatoshis: 0,
    totalSatoshis: 0, bsv: 0, utxos: [], funded: false,
  };

  try {
    const balRes = await fetch(`${BASE}/address/${address}/balance`, { signal: AbortSignal.timeout(8000) });
    if (!balRes.ok) return empty;
    const bal = await balRes.json() as { confirmed: number; unconfirmed: number };

    const utxoRes = await fetch(`${BASE}/address/${address}/unspent`, { signal: AbortSignal.timeout(8000) });
    const utxos: Utxo[] = [];
    if (utxoRes.ok) {
      const raw = await utxoRes.json() as Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>;
      for (const u of raw) {
        utxos.push({ txid: u.tx_hash, vout: u.tx_pos, satoshis: u.value, height: u.height });
      }
    }

    const totalSatoshis = (bal.confirmed ?? 0) + (bal.unconfirmed ?? 0);
    return {
      address,
      confirmedSatoshis:   bal.confirmed   ?? 0,
      unconfirmedSatoshis: bal.unconfirmed  ?? 0,
      totalSatoshis,
      bsv: totalSatoshis / 1e8,
      utxos,
      funded: totalSatoshis > 1000, // at least 1000 satoshis to cover fees
    };
  } catch (err) {
    logger.warn({ err }, "BSV wallet: balance fetch failed");
    return empty;
  }
}
