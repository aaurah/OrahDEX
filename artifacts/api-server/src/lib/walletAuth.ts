/**
 * walletAuth.ts — Shared wallet-signature helpers for user-facing auth.
 *
 * Provides challenge/verify patterns for EVM, BSV, and Solana wallet types.
 *
 * Exported utilities
 * ──────────────────
 *  recoverEthAddress           — recover signer address from a personal_sign
 *  verifyEvmSignature          — assert signer === walletAddress (throws on mismatch)
 *  issueWithdrawChallenge      — mint a server-nonce for the EVM withdrawal flow
 *  verifyWithdrawSignature     — consume + verify the EVM withdrawal nonce
 *  issueBsvWithdrawChallenge   — mint a server-nonce for BSV withdrawal flow
 *  verifyBsvWithdrawSignature  — consume + verify the BSV withdrawal nonce
 *  issueSolWithdrawChallenge   — mint a server-nonce for Solana withdrawal flow
 *  verifySolWithdrawSignature  — consume + verify the Solana withdrawal nonce
 *  issueExchangeChallenge      — mint a server-nonce for exchange-swap flow
 *  verifyExchangeSignature     — consume + verify the exchange-swap nonce (EVM)
 *  buildOrderAuthMessage       — canonical message for spot order authorisation
 *  buildExchangeAuthMessage    — canonical message for exchange-swap authorisation
 *  recordConsumedOrderNonce    — mark an order nonce as used
 *  isOrderNonceConsumed        — check if an order nonce was already used
 */

import crypto from "node:crypto";
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import { BSV_NET } from "./bsvNetworkConfig.js";
import { BoundedMap } from "./boundedMap.js";

// @noble/ed25519 v2 requires a synchronous SHA-512 implementation to be
// provided via the utils hook before any sign/verify call.
// We wire it here once at module load time using @noble/hashes/sha512.
ed.etc.sha512Sync = (...msgs) => sha512(ed.etc.concatBytes(...msgs));

// Timing-safe string equality — prevents nonce brute-force via response timing.
function timingSafeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    // Still run timingSafeEqual on padded buffers to avoid length-leak
    crypto.timingSafeEqual(Buffer.alloc(1), Buffer.alloc(1));
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * WAL05: every value interpolated into a signing prompt must be a
 * single bounded line. A newline/control character in an amount,
 * recipient, pool or target would let a crafted challenge display
 * fake authorization lines above the real ones.
 */
export function assertChallengeField(value: unknown, field: string, maxLength = 256): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > maxLength ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`Wallet challenge ${field} is invalid.`);
  }
  return value;
}

function assertChallengeFields(fields: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null && value !== "") {
      assertChallengeField(String(value), field);
    }
  }
}

// ── EVM personal_sign recovery ────────────────────────────────────────────────

function hashPersonalMessage(message: string): Uint8Array {
  const prefix = `\x19Ethereum Signed Message:\n${Buffer.byteLength(message, "utf8")}`;
  const buf = Buffer.concat([Buffer.from(prefix, "utf8"), Buffer.from(message, "utf8")]);
  return keccak_256(buf);
}

const SECP256K1_N = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");

export function recoverEthAddress(message: string, sigHex: string): string {
  if (typeof sigHex !== "string") throw new Error("Invalid signature length");
  const sigStr = sigHex.startsWith("0x") ? sigHex.slice(2) : sigHex;
  // WAL01: Buffer.from(hex) silently truncates non-hex input, arbitrary
  // v values alias recovery ids, and high-s signatures are malleable
  // duplicates of the same authorization.
  if (!/^[0-9a-fA-F]{130}$/.test(sigStr)) throw new Error("Invalid signature length");

  const rBytes = Buffer.from(sigStr.slice(0, 64), "hex");
  const sBytes = Buffer.from(sigStr.slice(64, 128), "hex");
  const r = BigInt("0x" + sigStr.slice(0, 64));
  const sigS = BigInt("0x" + sigStr.slice(64, 128));
  if (r === 0n || r >= SECP256K1_N || sigS === 0n || sigS > SECP256K1_N / 2n) {
    throw new Error("Invalid signature scalar");
  }
  const v      = parseInt(sigStr.slice(128, 130), 16);
  if (v !== 0 && v !== 1 && v !== 27 && v !== 28) {
    throw new Error("Invalid signature recovery id");
  }
  const recovery = v >= 27 ? v - 27 : v;

  const msgHash = hashPersonalMessage(message);

  // noble-secp256k1 recovered format: [recovery_bit(1), r(32), s(32)]
  const recoveredSig = new Uint8Array(65);
  recoveredSig[0] = recovery;
  recoveredSig.set(rBytes, 1);
  recoveredSig.set(sBytes, 33);

  // Returns compressed pubkey (33 bytes); prehash: false because msgHash is keccak256 already
  const compressedPubKey   = secp.recoverPublicKey(recoveredSig, msgHash, { prehash: false });
  // Expand to uncompressed (65 bytes: 0x04 + x + y)
  const uncompressedPubKey = secp.Point.fromBytes(compressedPubKey).toBytes(false);
  // Derive Ethereum address: keccak256(x || y), take last 20 bytes
  const pubKeyBytes = uncompressedPubKey.slice(1);
  const hash        = keccak_256(pubKeyBytes);
  return "0x" + Buffer.from(hash).slice(-20).toString("hex");
}

/**
 * Verify that `signature` (MetaMask personal_sign) was produced by the
 * private key corresponding to `walletAddress` over `message`.
 * Throws a descriptive Error if the check fails.
 */
export function verifyEvmSignature(
  walletAddress: string,
  message:       string,
  signature:     string,
): void {
  let recovered: string;
  try {
    recovered = recoverEthAddress(message, signature);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid signature format: ${msg}`);
  }
  if (recovered.toLowerCase() !== walletAddress.toLowerCase()) {
    throw new Error("Signature does not match wallet address");
  }
}

// ── Withdrawal nonce store ────────────────────────────────────────────────────

interface WithdrawNonce {
  wallet:    string;
  bucket?:   string;
  intent?:   string;
  nonce:     string;
  message:   string;
  expiresAt: number;
  fields?:   WithdrawChallengeFields;
}

export interface WithdrawChallengeFields {
  account:   string;
  asset:     string;
  amount:    string;
  network:   string;
  recipient: string;
}

function normalizeWithdrawFields(fields: WithdrawChallengeFields): WithdrawChallengeFields {
  assertChallengeFields({ ...fields });
  const account = String(fields.account ?? "").trim();
  return {
    account:   /^0x[0-9a-fA-F]{40}$/.test(account) ? account.toLowerCase() : account,
    asset:     String(fields.asset ?? "").trim().toUpperCase(),
    amount:    String(fields.amount ?? "").trim(),
    network:   String(fields.network ?? "").trim().toUpperCase(),
    recipient: String(fields.recipient ?? "").trim(),
  };
}

/** The signed message must describe exactly what the withdrawal will move. */
export function buildWithdrawChallengeMessage(
  title: string,
  walletAddress: string,
  fields: WithdrawChallengeFields,
  nonce: string,
  timestamp: string,
): string {
  const f = normalizeWithdrawFields(fields);
  assertChallengeField(walletAddress, "walletAddress");
  assertChallengeField(title, "title", 64);
  return (
    `Authorize OrahDEX ${title}\n\n` +
    `Account: ${f.account}\n` +
    `Wallet: ${walletAddress}\n` +
    `Asset: ${f.asset}\n` +
    `Amount: ${f.amount}\n` +
    `Network: ${f.network}\n` +
    `Recipient: ${f.recipient}\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${timestamp}\n\n` +
    `This request will not trigger a blockchain transaction.`
  );
}

/** Refuse a withdrawal whose fields differ from the challenge that was signed. */
export function assertWithdrawChallengeFields(
  signed: WithdrawChallengeFields,
  submitted: WithdrawChallengeFields,
): void {
  const a = normalizeWithdrawFields(signed);
  const b = normalizeWithdrawFields(submitted);
  for (const field of ["account", "asset", "amount", "network", "recipient"] as const) {
    if (!timingSafeStringEqual(a[field], b[field])) {
      throw new Error(
        `Withdrawal ${field} does not match the signed challenge. Request a fresh challenge.`,
      );
    }
  }
}

const withdrawNonces = new BoundedMap<string, WithdrawNonce>(10_000);

const WITHDRAW_NONCE_TTL_MS  = 5 * 60 * 1_000;  // 5 minutes
const WITHDRAW_NONCE_SWEEP   = 5 * 60 * 1_000;  // sweep interval

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of withdrawNonces.entries()) {
    if (v.expiresAt < now) withdrawNonces.delete(k);
  }
}, WITHDRAW_NONCE_SWEEP).unref();

/**
 * Issue a single-use, 5-minute withdrawal challenge for an EVM wallet.
 * Returns the nonce + human-readable message the wallet must sign.
 * Only call for EVM (0x…) addresses.
 */
export function issueWithdrawChallenge(
  walletAddress: string,
  fields: WithdrawChallengeFields,
): { nonce: string; message: string } {
  const nonce      = crypto.randomBytes(16).toString("hex");
  const ts         = new Date().toISOString();
  const normalized = normalizeWithdrawFields(fields);
  const message    = buildWithdrawChallengeMessage("withdrawal", walletAddress, normalized, nonce, ts);

  const wallet = normalizeChallengeWalletAddress(walletAddress);
  storeWalletChallenge(withdrawNonces, nonce, {
    wallet,
    bucket: `evm:${wallet}`,
    nonce,
    message,
    expiresAt: Date.now() + WITHDRAW_NONCE_TTL_MS,
    fields: normalized,
  });

  return { nonce, message };
}

/**
 * Verify a withdrawal challenge signature.
 * Consumes the nonce on success (single-use).
 * Throws a descriptive Error on any failure — return the message as 401 to the client.
 */
export function verifyWithdrawSignature(
  walletAddress: string,
  signature:     string,
  fields:        WithdrawChallengeFields,
): void {
  verifyMatchingWalletChallenge(withdrawNonces, walletAddress, (stored) => {
    if (stored.bucket !== `evm:${normalizeChallengeWalletAddress(walletAddress)}`) {
      throw new Error("Withdrawal challenge was issued for a different wallet type.");
    }
    if (!stored.fields) {
      throw new Error("Withdrawal challenge is missing its signed request fields. Request a fresh challenge.");
    }
    assertWithdrawChallengeFields(stored.fields, fields);
    verifyEvmSignature(walletAddress, stored.message, signature);
  });
}

// ── BSV withdrawal nonce store ────────────────────────────────────────────────
// Uses a prefixed key in withdrawNonces to avoid collision with EVM entries.
// BSV wallet addresses start with "1" (P2PKH) or "3" (P2SH) on mainnet.

/**
 * Issue a single-use, 5-minute withdrawal challenge for a BSV wallet.
 * Returns the nonce + human-readable message the wallet must sign.
 */
export function issueBsvWithdrawChallenge(
  walletAddress: string,
  fields: WithdrawChallengeFields,
): { nonce: string; message: string } {
  const nonce      = crypto.randomBytes(16).toString("hex");
  const ts         = new Date().toISOString();
  const normalized = normalizeWithdrawFields(fields);
  const message    = buildWithdrawChallengeMessage("BSV withdrawal", walletAddress, normalized, nonce, ts);

  const wallet = normalizeChallengeWalletAddress(walletAddress);
  storeWalletChallenge(withdrawNonces, nonce, {
    wallet,
    bucket: `bsv:${wallet}`,
    nonce,
    message,
    expiresAt: Date.now() + WITHDRAW_NONCE_TTL_MS,
    fields: normalized,
  });

  return { nonce, message };
}

/**
 * Verify a BSV withdrawal challenge signature.
 * BSV message signing uses the Bitcoin Signed Message prefix with secp256k1 ECDSA,
 * identical to Bitcoin's message-sign spec (double-SHA256, varint-prefixed).
 * Consumes the nonce on success (single-use).
 * Throws on any failure.
 */
export function verifyBsvWithdrawSignature(
  walletAddress: string,
  signatureBase64: string,
  fields: WithdrawChallengeFields,
): void {
  verifyMatchingWalletChallenge(withdrawNonces, walletAddress, (stored) => {
    if (stored.bucket !== `bsv:${normalizeChallengeWalletAddress(walletAddress)}`) {
      throw new Error("BSV withdrawal challenge was issued for a different wallet type.");
    }
    if (!stored.fields) {
      throw new Error("BSV withdrawal challenge is missing its signed request fields. Request a fresh challenge.");
    }
    assertWithdrawChallengeFields(stored.fields, fields);
    verifyBsvMessageSignature(walletAddress, stored.message, signatureBase64);
  });
}

export function issueBsvDepositChallenge(
  creditWalletAddress: string,
  bsvSignerAddress: string,
  txHash: string,
): { nonce: string; message: string } {
  assertChallengeFields({ creditWalletAddress, bsvSignerAddress, txHash });
  const nonce = crypto.randomBytes(16).toString("hex");
  const key = `bsv-deposit:${creditWalletAddress.toLowerCase()}:${txHash.toLowerCase()}`;
  const message =
    `Authorize OrahDEX BSV deposit credit\n\n` +
    `Credit wallet: ${creditWalletAddress}\n` +
    `BSV sender: ${bsvSignerAddress}\n` +
    `Transaction: ${txHash.toLowerCase()}\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${new Date().toISOString()}\n\n` +
    `This signature only authorizes crediting this transaction. It does not send a blockchain transaction.`;

  const wallet = normalizeChallengeWalletAddress(bsvSignerAddress);
  storeWalletChallenge(withdrawNonces, nonce, {
    wallet,
    bucket: `bsv-deposit:${wallet}`,
    intent: key,
    nonce,
    message,
    expiresAt: Date.now() + WITHDRAW_NONCE_TTL_MS,
  });

  return { nonce, message };
}

export function verifyBsvDepositSignature(
  creditWalletAddress: string,
  bsvSignerAddress: string,
  txHash: string,
  signatureBase64: string,
): void {
  const key = `bsv-deposit:${creditWalletAddress.toLowerCase()}:${txHash.toLowerCase()}`;
  verifyMatchingWalletChallenge(withdrawNonces, bsvSignerAddress, (stored) => {
    if (stored.intent !== key) {
      throw new Error("BSV deposit challenge does not match the submitted wallet and transaction.");
    }
    verifyBsvMessageSignature(bsvSignerAddress, stored.message, signatureBase64);
  });
}

/**
 * Verify a Bitcoin (BSV) message signature against an address.
 * Signature is base64-encoded (compact 65-byte format: 1 byte header + r + s).
 * The signed message uses the Bitcoin Signed Message prefix.
 */
export function verifyBsvMessageSignature(
  address: string,
  message: string,
  signatureBase64: string,
): void {
  const msgHash = hashBitcoinMessage(message);
  // WAL02: canonical base64 only (Buffer tolerates whitespace, missing
  // padding and ignored characters), and the header byte must be in
  // the compact-signature range instead of aliasing via & 0x03.
  if (
    typeof signatureBase64 !== "string" ||
    !/^[A-Za-z0-9+/]{87}=$/.test(signatureBase64)
  ) {
    throw new Error("Invalid BSV signature format (expected 65-byte base64)");
  }
  const sigBuf  = Buffer.from(signatureBase64, "base64");
  if (sigBuf.length !== 65 || sigBuf.toString("base64") !== signatureBase64) {
    throw new Error("Invalid BSV signature format (expected 65-byte base64)");
  }

  const headerByte = sigBuf[0];
  // Bitcoin compact sig: header byte encodes recovery + compression flag.
  // Header range: 27–30 (uncompressed), 31–34 (compressed).
  if (headerByte < 27 || headerByte > 34) {
    throw new Error("Invalid BSV signature header");
  }
  const isCompressed = headerByte >= 31;
  const recovery     = headerByte - (isCompressed ? 31 : 27);
  const sigR = BigInt("0x" + sigBuf.subarray(1, 33).toString("hex"));
  const sigS = BigInt("0x" + sigBuf.subarray(33, 65).toString("hex"));
  if (sigR === 0n || sigR >= SECP256K1_N || sigS === 0n || sigS > SECP256K1_N / 2n) {
    throw new Error("Invalid BSV signature scalar");
  }

  const rBytes = sigBuf.subarray(1, 33);
  const sBytes = sigBuf.subarray(33, 65);

  const recoveredSig = new Uint8Array(65);
  recoveredSig[0] = recovery;
  recoveredSig.set(rBytes, 1);
  recoveredSig.set(sBytes, 33);

  const compressedPubKey   = secp.recoverPublicKey(recoveredSig, msgHash, { prehash: false });
  const recoveredAddress   = bsvPubKeyToAddress(compressedPubKey, isCompressed);

  if (recoveredAddress !== address) {
    throw new Error("BSV signature does not match wallet address");
  }
}

/**
 * Hash a message using the Bitcoin Signed Message convention:
 *   SHA256d( "\x18Bitcoin Signed Message:\n" + varint(len) + message )
 */
function hashBitcoinMessage(message: string): Uint8Array {
  const msgBuf    = Buffer.from(message, "utf8");
  const prefix    = Buffer.from("\x18Bitcoin Signed Message:\n", "utf8");
  const varint    = encodeVarint(msgBuf.length);
  const preimage  = Buffer.concat([prefix, varint, msgBuf]);
  const hash1     = crypto.createHash("sha256").update(preimage).digest();
  const hash2     = crypto.createHash("sha256").update(hash1).digest();
  return new Uint8Array(hash2);
}

function encodeVarint(n: number): Buffer {
  if (n < 0xfd) return Buffer.from([n]);
  if (n < 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = 0xfd;
    b.writeUInt16LE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = 0xfe;
  b.writeUInt32LE(n, 1);
  return b;
}

/** Derive a BSV P2PKH address from a secp256k1 public key. */
function bsvPubKeyToAddress(pubKey: Uint8Array, compressed: boolean): string {
  // If not compressed, expand to uncompressed (65 bytes) before hashing
  const keyBytes = compressed ? pubKey : secp.Point.fromBytes(pubKey).toBytes(false);
  const sha256d  = crypto.createHash("sha256").update(keyBytes).digest();
  const ripemd   = crypto.createHash("ripemd160").update(sha256d).digest();
  const versioned = Buffer.concat([Buffer.from([BSV_NET.p2pkhVersion]), ripemd]);
  const checksum  = crypto.createHash("sha256")
    .update(crypto.createHash("sha256").update(versioned).digest())
    .digest()
    .subarray(0, 4);
  return base58Encode(Buffer.concat([versioned, checksum]));
}

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Encode(buf: Buffer): string {
  let n = buf.length ? BigInt("0x" + buf.toString("hex")) : 0n;
  let s = "";
  while (n > 0n) { s = B58_ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (let i = 0; i < buf.length && buf[i] === 0; i++) s = "1" + s;
  return s;
}

// ── Solana withdrawal nonce store ─────────────────────────────────────────────
// Solana addresses are base58-encoded Ed25519 public keys (32–44 chars).
// Uses prefixed key "sol:${address}" in withdrawNonces.

/**
 * Issue a single-use, 5-minute withdrawal challenge for a Solana wallet.
 */
export function issueSolWithdrawChallenge(
  walletAddress: string,
  fields: WithdrawChallengeFields,
): { nonce: string; message: string } {
  const nonce      = crypto.randomBytes(16).toString("hex");
  const ts         = new Date().toISOString();
  const normalized = normalizeWithdrawFields(fields);
  const message    = buildWithdrawChallengeMessage("Solana withdrawal", walletAddress, normalized, nonce, ts);

  const wallet = normalizeChallengeWalletAddress(walletAddress);
  storeWalletChallenge(withdrawNonces, nonce, {
    wallet,
    bucket: `sol:${wallet}`,
    nonce,
    message,
    expiresAt: Date.now() + WITHDRAW_NONCE_TTL_MS,
    fields: normalized,
  });

  return { nonce, message };
}

/**
 * Verify a Solana withdrawal challenge signature.
 * Signature is a hex or base64 encoded 64-byte Ed25519 signature.
 * The public key is derived by base58-decoding `walletAddress`.
 * Consumes the nonce on success (single-use).
 * Throws on any failure.
 */
export function verifySolWithdrawSignature(
  walletAddress: string,
  signatureHexOrBase64: string,
  fields: WithdrawChallengeFields,
): void {
  verifyMatchingWalletChallenge(withdrawNonces, walletAddress, (stored) => {
    if (stored.bucket !== `sol:${normalizeChallengeWalletAddress(walletAddress)}`) {
      throw new Error("Solana withdrawal challenge was issued for a different wallet type.");
    }
    if (!stored.fields) {
      throw new Error("Solana withdrawal challenge is missing its signed request fields. Request a fresh challenge.");
    }
    assertWithdrawChallengeFields(stored.fields, fields);
    verifySolanaSignature(walletAddress, stored.message, signatureHexOrBase64);
  });
}

/**
 * Verify a Solana Ed25519 signature.
 * `publicKeyBase58` is the wallet address (Solana pubkey in base58).
 * `signatureHexOrBase64` is the 64-byte signature in hex or base64.
 */
export function verifySolanaSignature(
  publicKeyBase58: string,
  message: string,
  signatureHexOrBase64: string,
): void {
  const pubKeyBytes = base58Decode(publicKeyBase58);
  if (pubKeyBytes.length !== 32) {
    throw new Error("Invalid Solana public key length (expected 32 bytes)");
  }

  // WAL03: canonical hex or canonical base64 only; small-order public
  // keys are rejected because Ed25519 verification against them can be
  // forged without the private key under cofactored equations.
  try {
    if (ed.Point.fromHex(pubKeyBytes).isSmallOrder()) {
      throw new Error("Invalid Solana public key");
    }
  } catch (err) {
    if (err instanceof Error && err.message === "Invalid Solana public key") throw err;
    throw new Error("Invalid Solana public key");
  }
  let sigBytes: Uint8Array;
  if (/^[0-9a-fA-F]{128}$/.test(signatureHexOrBase64)) {
    sigBytes = Buffer.from(signatureHexOrBase64, "hex");
  } else if (/^[A-Za-z0-9+/]{86}==$/.test(signatureHexOrBase64)) {
    sigBytes = Buffer.from(signatureHexOrBase64, "base64");
    if (Buffer.from(sigBytes).toString("base64") !== signatureHexOrBase64) {
      throw new Error("Invalid Solana signature length (expected 64 bytes)");
    }
  } else {
    throw new Error("Invalid Solana signature length (expected 64 bytes)");
  }
  if (sigBytes.length !== 64) {
    throw new Error("Invalid Solana signature length (expected 64 bytes)");
  }

  const msgBytes = Buffer.from(message, "utf8");
  const valid    = ed.verify(sigBytes, msgBytes, pubKeyBytes);
  if (!valid) {
    throw new Error("Solana signature does not match wallet address");
  }
}

/**
 * Verify a detached wallet message for a supported public wallet address.
 * Used for read-only account access where a withdrawal-specific challenge
 * would be misleading. The challenge itself must bind the exact method/path.
 */
export function verifyWalletMessageSignature(
  walletAddress: string,
  message: string,
  signature: string,
): void {
  if (/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    verifyEvmSignature(walletAddress, message, signature);
    return;
  }
  // WAL04: a Solana base58 key can match the BSV address shape. Only
  // dispatch to BSV when the base58check checksum and version actually
  // validate; otherwise fall through to Solana verification.
  if (BSV_NET.addressRegex.test(walletAddress) && isValidBsvBase58Check(walletAddress)) {
    verifyBsvMessageSignature(walletAddress, message, signature);
    return;
  }
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress)) {
    verifySolanaSignature(walletAddress, message, signature);
    return;
  }
  throw new Error("Unsupported wallet address for signed access.");
}

export function isValidBsvBase58Check(address: string): boolean {
  try {
    const decoded = base58Decode(address);
    if (decoded.length !== 25 || decoded[0] !== BSV_NET.p2pkhVersion) return false;
    const payload = decoded.subarray(0, 21);
    const checksum = crypto.createHash("sha256")
      .update(crypto.createHash("sha256").update(payload).digest())
      .digest()
      .subarray(0, 4);
    return crypto.timingSafeEqual(decoded.subarray(21), checksum);
  } catch {
    return false;
  }
}

function base58Decode(str: string): Buffer {
  let n = 0n;
  for (const c of str) {
    const idx = B58_ALPHABET.indexOf(c);
    if (idx < 0) throw new Error(`Invalid base58 char: ${c}`);
    n = n * 58n + BigInt(idx);
  }
  let leadingZeros = 0;
  for (const c of str) { if (c === "1") leadingZeros++; else break; }
  // WAL03: "111...1" is leading zero bytes only; the old code appended
  // an extra 0x00 for n === 0 and rejected valid leading-zero keys.
  if (n === 0n) return Buffer.alloc(leadingZeros);
  const hex = n.toString(16);
  const buf = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  return Buffer.concat([Buffer.alloc(leadingZeros), buf]);
}

// ── Exchange swap nonce store ─────────────────────────────────────────────────
// Server-issued single-use nonces for POST /trade/exchange, keyed by nonce.

interface ExchangeNonce {
  wallet:    string;
  bucket:    string;
  nonce:     string;
  message:   string;
  expiresAt: number;
}

const exchangeNonces = new BoundedMap<string, ExchangeNonce>(10_000);

const EXCHANGE_NONCE_TTL_MS = 5 * 60 * 1_000;  // 5 minutes
const EXCHANGE_NONCE_SWEEP  = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of exchangeNonces.entries()) {
    if (v.expiresAt < now) exchangeNonces.delete(k);
  }
}, EXCHANGE_NONCE_SWEEP).unref();

/**
 * Issue a single-use, 5-minute exchange-swap challenge for an EVM wallet.
 * The client must sign the returned `message` with personal_sign and include
 * `signature` + `nonce` in POST /trade/exchange.
 */
export function issueExchangeChallenge(params: {
  walletAddress: string;
  assetIn:       string;
  assetOut:      string;
  amountIn:      string;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  const nonce   = crypto.randomBytes(16).toString("hex");
  const message = buildExchangeAuthMessage({
    walletAddress: params.walletAddress,
    assetIn:       params.assetIn,
    assetOut:      params.assetOut,
    amountIn:      params.amountIn,
    nonce,
  });

  const wallet = normalizeChallengeWalletAddress(params.walletAddress);
  storeWalletChallenge(exchangeNonces, nonce, {
    wallet,
    bucket: `exchange:${wallet}`,
    nonce,
    message,
    expiresAt: Date.now() + EXCHANGE_NONCE_TTL_MS,
  });

  return { nonce, message };
}

/**
 * Verify an exchange-swap signature.
 * Asserts the nonce matches the server-issued challenge, the signature is valid,
 * and consumes the nonce on success (single-use).
 * Throws a descriptive Error on any failure.
 */
export function verifyExchangeSignature(
  walletAddress: string,
  nonce:         string,
  signature:     string,
  intent:        { assetIn: string; assetOut: string; amountIn: string },
): void {
  const stored = takeWalletChallenge(exchangeNonces, nonce, walletAddress);

  if (!stored || stored.expiresAt < Date.now()) {
    throw new Error(
      "Exchange challenge expired or not found. " +
      "Request a fresh challenge via POST /trade/exchange/challenge.",
    );
  }

  if (!timingSafeStringEqual(stored.nonce, nonce)) {
    throw new Error(
      "Exchange nonce mismatch. " +
      "Use the nonce returned by POST /trade/exchange/challenge.",
    );
  }

  const expectedMessage = buildExchangeAuthMessage({
    walletAddress,
    assetIn: intent.assetIn,
    assetOut: intent.assetOut,
    amountIn: intent.amountIn,
    nonce,
  });
  if (!timingSafeStringEqual(stored.message, expectedMessage)) {
    throw new Error("Exchange challenge does not match the submitted assets and amount.");
  }

  // verifyEvmSignature throws on mismatch
  verifyEvmSignature(walletAddress, stored.message, signature);

  // Single-use: consume immediately after successful verification
  exchangeNonces.delete(nonce);
}

// ── Liquidity nonce store ────────────────────────────────────────────────────
// Single-use nonces for POST /liquidity and DELETE /liquidity/:id, keyed by nonce.

interface LiquidityNonce {
  wallet:     string;
  bucket:     string;
  nonce:     string;
  message:   string;
  action:    "add" | "remove";
  poolId:    string;
  amountA:   string;
  amountB:   string;
  assetA:    string;
  assetB:    string;
  positionId: number | null;
  expiresAt: number;
}

const liquidityNonces = new BoundedMap<string, LiquidityNonce>(10_000);

const LP_NONCE_TTL_MS = 5 * 60 * 1_000;
const LP_NONCE_SWEEP  = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of liquidityNonces.entries()) {
    if (v.expiresAt < now) liquidityNonces.delete(k);
  }
}, LP_NONCE_SWEEP).unref();

/**
 * Issue a single-use, 5-minute liquidity-action challenge for an EVM wallet.
 * The client signs the returned `message` and sends signature + nonce with
 * the next call to POST /liquidity or DELETE /liquidity/:positionId.
 */
export function issueLiquidityChallenge(params: {
  walletAddress: string;
  action:        "add" | "remove";
  poolId:        string;
  amountA?:      string;
  amountB?:      string;
  assetA?:       string;
  assetB?:       string;
  positionId?:   number;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  const nonce   = crypto.randomBytes(16).toString("hex");
  const ts      = new Date().toISOString();
  const amountA = params.action === "add" ? params.amountA ?? "" : "";
  const amountB = params.action === "add" ? params.amountB ?? "" : "";
  // Ordered assets are bound (REAUDIT12): poolId is sorted, so without this a
  // signature for 1 BTC + 1000 USDT replays as 1 USDT + 1000 BTC.
  const assetA = params.action === "add" ? (params.assetA ?? "").toUpperCase() : "";
  const assetB = params.action === "add" ? (params.assetB ?? "").toUpperCase() : "";
  if (params.action === "add" && (!assetA || !assetB || assetA === assetB)) {
    throw new Error("Liquidity add challenge requires two distinct assets.");
  }
  const positionId = params.action === "remove" ? params.positionId ?? null : null;
  const message =
    `Authorize OrahDEX liquidity ${params.action}\n\n` +
    `Wallet: ${params.walletAddress}\n` +
    `Pool: ${params.poolId}\n` +
    (params.action === "add"
      ? `Amount A: ${amountA} ${assetA}\nAmount B: ${amountB} ${assetB}\n`
      : `Position ID: ${positionId}\n`) +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${ts}\n\n` +
    `This request will not trigger a blockchain transaction.`;

  const wallet = normalizeChallengeWalletAddress(params.walletAddress);
  storeWalletChallenge(liquidityNonces, nonce, {
    wallet,
    bucket: `liquidity:${wallet}`,
    nonce,
    message,
    action:    params.action,
    poolId:    params.poolId,
    amountA,
    amountB,
    assetA,
    assetB,
    positionId,
    expiresAt: Date.now() + LP_NONCE_TTL_MS,
  });

  return { nonce, message };
}

/**
 * Verify a liquidity-action signature. Single-use nonce; consumed on success.
 * Adds bind both amounts; removals bind the exact position as well as its pool.
 *
 * Throws on any failure — wrap with try/catch and respond 401 to the client.
 */
export function verifyLiquiditySignature(params: {
  walletAddress: string;
  nonce:         string;
  signature:     string;
  action:        "add" | "remove";
  poolId:        string;
  amountA?:      string;
  amountB?:      string;
  assetA?:       string;
  assetB?:       string;
  positionId?:   number;
}): void {
  const stored = takeWalletChallenge(liquidityNonces, params.nonce, params.walletAddress);

  if (!stored || stored.expiresAt < Date.now()) {
    throw new Error(
      "Liquidity challenge expired or not found. " +
      "Request a fresh challenge via POST /liquidity/challenge.",
    );
  }
  if (!timingSafeStringEqual(stored.nonce, params.nonce)) {
    throw new Error("Liquidity nonce mismatch.");
  }
  if (stored.action !== params.action) {
    throw new Error(
      `Liquidity challenge was issued for '${stored.action}', not '${params.action}'. ` +
      `Request a fresh challenge for the correct action.`,
    );
  }
  if (stored.poolId !== params.poolId) {
    throw new Error(
      `Liquidity challenge was issued for pool '${stored.poolId}', not '${params.poolId}'. ` +
      `Request a fresh challenge for the correct pool.`,
    );
  }
  if (params.action === "add" &&
      (stored.amountA !== (params.amountA ?? "") || stored.amountB !== (params.amountB ?? ""))) {
    throw new Error("Liquidity challenge amounts do not match the submitted amounts.");
  }
  if (params.action === "add" &&
      (stored.assetA !== (params.assetA ?? "").toUpperCase()
        || stored.assetB !== (params.assetB ?? "").toUpperCase())) {
    throw new Error("Liquidity challenge assets do not match the submitted assets.");
  }
  if (params.action === "remove" && stored.positionId !== (params.positionId ?? null)) {
    throw new Error("Liquidity challenge position does not match the submitted position.");
  }

  verifyEvmSignature(params.walletAddress, stored.message, params.signature);
  liquidityNonces.delete(params.nonce);
}

/**
 * Look up the pool that a wallet's outstanding liquidity challenge was bound
 * to. Used by DELETE /liquidity/:positionId so the route can verify the
 * challenge against the position's resolved poolId without the client having
 * to round-trip it.
 */
export function peekLiquidityChallengePoolId(walletAddress: string, nonce?: string): string | null {
  const candidates = nonce
    ? [takeWalletChallenge(liquidityNonces, nonce, walletAddress)].filter((value): value is LiquidityNonce => value !== null)
    : getWalletChallenges(liquidityNonces, walletAddress).map(([, challenge]) => challenge);
  return candidates.length === 1 ? candidates[0].poolId : null;
}

// ── P2P intent nonce store ───────────────────────────────────────────────────
// Single-use nonces for POST /p2p/intents, POST /p2p/intents/:id/fill,
// DELETE /p2p/intents/:id. Bound to (action, target) so a captured challenge
// for one intent cannot be replayed against a different intent.
//
// `target` semantics:
//   action="post"   → SHA-256 hex of JSON canonical post terms (hashP2PPostTarget)
//   action="fill"   → intentId
//   action="cancel" → intentId

interface P2PNonce {
  wallet:    string;
  bucket:    string;
  nonce:     string;
  message:   string;
  action:    "post" | "fill" | "cancel";
  target:    string;
  expiresAt: number;
}

const p2pNonces = new BoundedMap<string, P2PNonce>(10_000);

const P2P_NONCE_TTL_MS = 5 * 60 * 1_000;
const P2P_NONCE_SWEEP  = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of p2pNonces.entries()) {
    if (v.expiresAt < now) p2pNonces.delete(k);
  }
}, P2P_NONCE_SWEEP).unref();

/** Hash the canonical fields of a post-intent challenge target. */
export function hashP2PPostTarget(params: {
  tokenIn: string; tokenOut: string; amountIn: string; minAmountOut: string;
  price?: string; fiat?: string; paymentMethods?: string; terms?: string; ttlMs?: number;
}): string {
  // Bind every economically meaningful term (REAUDIT12), including the
  // private-counterparty gate in `terms`, so a captured signature cannot be
  // front-run with altered price/fiat/payment/terms/TTL.
  // Unambiguous encoding (re-audit 13 N6): JSON array, not pipe-join, so
  // paymentMethods/terms containing "|" cannot shift field boundaries.
  const canon = JSON.stringify([
    "p2p-post",
    params.tokenIn.toUpperCase(), params.tokenOut.toUpperCase(),
    params.amountIn, params.minAmountOut,
    params.price ?? "", (params.fiat ?? "").toUpperCase(),
    params.paymentMethods ?? "", params.terms ?? "",
    String(params.ttlMs ?? ""),
  ]);
  return crypto.createHash("sha256").update(canon, "utf8").digest("hex");
}

export function hashP2PFillTarget(params: { intentId: string; amountOut: string }): string {
  return crypto.createHash("sha256")
    .update(JSON.stringify(["p2p-fill", params.intentId, params.amountOut]), "utf8").digest("hex");
}

export function issueP2PChallenge(params: {
  walletAddress: string;
  action:        "post" | "fill" | "cancel";
  target:        string;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  const nonce = crypto.randomBytes(16).toString("hex");
  const ts    = new Date().toISOString();
  const message =
    `Authorize OrahDEX P2P ${params.action}\n\n` +
    `Wallet: ${params.walletAddress}\n` +
    `Target: ${params.target}\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${ts}\n\n` +
    `This request will not trigger a blockchain transaction.`;

  const wallet = normalizeChallengeWalletAddress(params.walletAddress);
  storeWalletChallenge(p2pNonces, nonce, {
    wallet,
    bucket: `p2p:${wallet}`,
    nonce,
    message,
    action:    params.action,
    target:    params.target,
    expiresAt: Date.now() + P2P_NONCE_TTL_MS,
  });

  return { nonce, message };
}

export function verifyP2PSignature(params: {
  walletAddress: string;
  nonce:         string;
  signature:     string;
  action:        "post" | "fill" | "cancel";
  target:        string;
}): void {
  const stored = takeWalletChallenge(p2pNonces, params.nonce, params.walletAddress);

  if (!stored || stored.expiresAt < Date.now()) {
    throw new Error(
      "P2P challenge expired or not found. " +
      "Request a fresh challenge via POST /p2p/challenge.",
    );
  }
  if (!timingSafeStringEqual(stored.nonce, params.nonce)) {
    throw new Error("P2P nonce mismatch.");
  }
  if (stored.action !== params.action) {
    throw new Error(
      `P2P challenge was issued for '${stored.action}', not '${params.action}'.`,
    );
  }
  if (stored.target !== params.target) {
    throw new Error(
      `P2P challenge target mismatch — challenge was bound to a different intent.`,
    );
  }

  verifyEvmSignature(params.walletAddress, stored.message, params.signature);
  p2pNonces.delete(params.nonce);
}

// ── Creator-coin trade nonce store ───────────────────────────────────────────

// ── Nonce-keyed challenge stores ──────────────────────────────────────────────
// Challenge records are keyed by their random nonce, never by wallet address.
// Issuing another challenge cannot replace an older pending challenge. At the
// per-actor or store cap, issuance fails closed instead of evicting a live
// challenge and allowing unauthenticated challenge requests to invalidate it.
const MAX_OUTSTANDING_CHALLENGES_PER_ACTOR = 20;
const MAX_OUTSTANDING_CHALLENGES_PER_STORE = 10_000;

export function normalizeChallengeWalletAddress(address: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(address) ? address.toLowerCase() : address;
}

export function storeWalletChallenge<T extends { wallet: string; bucket?: string; expiresAt: number }>(
  store: BoundedMap<string, T>,
  nonce: string,
  entry: T,
): void {
  const now = Date.now();
  const bucket = entry.bucket ?? entry.wallet;
  const mine: string[] = [];
  for (const [k, v] of store.entries()) {
    if (v.expiresAt < now) store.delete(k);
    else if ((v.bucket ?? v.wallet) === bucket) mine.push(k);
  }
  if (store.has(nonce)) throw new Error("Wallet challenge nonce already exists.");
  if (mine.length >= MAX_OUTSTANDING_CHALLENGES_PER_ACTOR) {
    throw new Error("Too many active wallet challenges. Use an existing challenge or wait for one to expire.");
  }
  if (store.size >= MAX_OUTSTANDING_CHALLENGES_PER_STORE) {
    throw new Error("Wallet challenge capacity is full. Try again after active challenges expire.");
  }
  store.set(nonce, entry);
}

export function getWalletChallenges<T extends { wallet: string; expiresAt: number }>(
  store: BoundedMap<string, T>,
  walletAddress: string,
): Array<[string, T]> {
  const normalizedWallet = normalizeChallengeWalletAddress(walletAddress);
  const now = Date.now();
  const found: Array<[string, T]> = [];
  for (const [nonce, entry] of store.entries()) {
    if (entry.expiresAt < now) {
      store.delete(nonce);
    } else if (entry.wallet === normalizedWallet) {
      found.push([nonce, entry]);
    }
  }
  return found;
}

export function takeWalletChallenge<T extends { wallet: string; expiresAt: number }>(
  store: BoundedMap<string, T>,
  nonce: string,
  walletAddress: string,
): T | null {
  const stored = store.get(nonce);
  if (!stored || stored.expiresAt < Date.now()) return null;
  if (stored.wallet !== normalizeChallengeWalletAddress(walletAddress)) return null;
  return stored;
}

export function verifyMatchingWalletChallenge<T extends { wallet: string; expiresAt: number }>(
  store: BoundedMap<string, T>,
  walletAddress: string,
  verify: (challenge: T) => void,
): T {
  const candidates = getWalletChallenges(store, walletAddress);
  if (candidates.length === 0) {
    throw new Error("Wallet challenge expired or not found. Request a fresh challenge.");
  }
  let lastError: unknown;
  for (const [nonce, challenge] of candidates) {
    try {
      verify(challenge);
      store.delete(nonce);
      return challenge;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error("Wallet challenge did not match the submitted signature.");
}

// Single-use, 5-minute nonces for POST /social/creators/:address/trade.
// Bound to (action, creator, side, amount) so a captured challenge cannot be
// replayed against a different trade.

interface TradeNonce {
  wallet:    string;   // trader address (lowercase)
  nonce:     string;
  message:   string;
  creator:   string;   // creator address (lowercase)
  side:      "buy" | "sell";
  amount:    string;   // raw input amount (paymentAsset units for buy, tokens for sell)
  asset:     string;   // payment asset symbol (uppercase)
  expiresAt: number;
}

const tradeNonces = new BoundedMap<string, TradeNonce>(10_000);
const TRADE_NONCE_TTL_MS = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of tradeNonces.entries()) {
    if (v.expiresAt < now) tradeNonces.delete(k);
  }
}, TRADE_NONCE_TTL_MS).unref();

export function issueTradeChallenge(params: {
  walletAddress: string;
  creator:       string;
  side:          "buy" | "sell";
  amount:        string;
  asset:         string;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  const nonce = crypto.randomBytes(16).toString("hex");
  const ts    = new Date().toISOString();
  const message =
    `Authorize OrahDEX trade\n\n` +
    `Wallet: ${params.walletAddress}\n` +
    `Creator: ${params.creator}\n` +
    `Side: ${params.side}\n` +
    `Amount: ${params.amount} ${params.asset.toUpperCase()}\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${ts}\n\n` +
    `This request will not trigger a blockchain transaction.`;

  storeWalletChallenge(tradeNonces, nonce, {
    wallet: params.walletAddress.toLowerCase(),
    nonce,
    message,
    creator:   params.creator.toLowerCase(),
    side:      params.side,
    amount:    params.amount,
    asset:     params.asset.toUpperCase(),
    expiresAt: Date.now() + TRADE_NONCE_TTL_MS,
  });

  return { nonce, message };
}

export function verifyTradeSignature(params: {
  walletAddress: string;
  nonce:         string;
  signature:     string;
  creator:       string;
  side:          "buy" | "sell";
  amount:        string;
  asset:         string;
}): void {
  const stored = takeWalletChallenge(tradeNonces, params.nonce, params.walletAddress);
  if (!stored) {
    throw new Error("Trade challenge expired or not found. Request a fresh challenge.");
  }
  if (stored.creator !== params.creator.toLowerCase()) throw new Error("Trade challenge creator mismatch.");
  if (stored.side !== params.side)                 throw new Error("Trade challenge side mismatch.");
  if (stored.amount !== params.amount)             throw new Error("Trade challenge amount mismatch.");
  if (stored.asset !== params.asset.toUpperCase()) throw new Error("Trade challenge asset mismatch.");
  verifyEvmSignature(params.walletAddress, stored.message, params.signature);
  tradeNonces.delete(params.nonce);
}

// ── Creator profile nonce store ──────────────────────────────────────────────
// Single-use challenges for POST /social/creators/:address/update and
// DELETE /social/creators/:address (previously unauthenticated: anyone could
// impersonate or wipe a creator and all holders' coin_holdings).
interface CreatorProfileNonce {
  wallet: string;
  nonce: string;
  message: string;
  action: "update" | "delete";
  // Re-audit 15 B4: hash of the canonical field context (every update
  // field, or the delete confirmation) this challenge was issued for.
  contextHash: string;
  expiresAt: number;
}
const creatorProfileNonces = new BoundedMap<string, CreatorProfileNonce>(10_000);
const CREATOR_PROFILE_NONCE_TTL_MS = 5 * 60 * 1_000;
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of creatorProfileNonces.entries()) {
    if (v.expiresAt < now) creatorProfileNonces.delete(k);
  }
}, CREATOR_PROFILE_NONCE_TTL_MS).unref();

export function issueCreatorProfileChallenge(params: {
  walletAddress: string;
  action: "update" | "delete";
  /** Canonical context from creatorProfileContext.mjs — required (B4). */
  context: unknown;
}): { nonce: string; message: string } {
  assertChallengeField(params.walletAddress, "walletAddress");
  const nonce = crypto.randomBytes(16).toString("hex");
  const ts = new Date().toISOString();
  const contextHash = socialContextHash(params.context);
  const message =
    `Authorize OrahDEX creator profile ${params.action}\n\n` +
    `Wallet: ${params.walletAddress}\n` +
    `Context: ${canonicalSocialContext(params.context)}\n` +
    `Context-Hash: ${contextHash}\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${ts}\n\n` +
    `This request will not trigger a blockchain transaction.`;
  storeWalletChallenge(creatorProfileNonces, nonce, {
    wallet: params.walletAddress.toLowerCase(),
    nonce, message, action: params.action, contextHash,
    expiresAt: Date.now() + CREATOR_PROFILE_NONCE_TTL_MS,
  });
  return { nonce, message };
}

export function verifyCreatorProfileSignature(params: {
  walletAddress: string;
  nonce: string;
  signature: string;
  action: "update" | "delete";
  /** Recomputed server-side from the actual mutation fields (B4). */
  context: unknown;
}): void {
  const stored = takeWalletChallenge(creatorProfileNonces, params.nonce, params.walletAddress);
  if (!stored) {
    throw new Error("Creator profile challenge expired or not found. Request a fresh challenge.");
  }
  if (stored.action !== params.action) {
    throw new Error(`Creator profile challenge was issued for '${stored.action}', not '${params.action}'.`);
  }
  if (!timingSafeStringEqual(stored.contextHash, socialContextHash(params.context))) {
    throw new Error("Creator profile challenge context mismatch — the signed fields do not match this update.");
  }
  verifyEvmSignature(params.walletAddress, stored.message, params.signature);
  creatorProfileNonces.delete(params.nonce);
}


// ── Social mutation nonce store ─────────────────────────────────────────────
// Single-use challenges for social mutations (follow, post, like, comment,
// follow-official). Previously these trusted a body-supplied actor address,
// allowing creator impersonation and priced mint posts under a victim.
// The challenge binds action + actor + a hash of the canonical context
// (target and payload essentials) recomputed server-side at mutation time.
export type SocialMutationAction =
  | "follow" | "post" | "like" | "comment" | "follow-official" | "nft-ai-generate"
  | "social-mint" | "nft-list" | "nft-cancel-listing" | "nft-bid" | "nft-buy" | "nft-accept-bid";
interface SocialMutationNonce {
  wallet: string;
  bucket: string;
  nonce: string;
  message: string;
  action: SocialMutationAction;
  contextHash: string;
  expiresAt: number;
}
const socialMutationNonces = new BoundedMap<string, SocialMutationNonce>(10_000);
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of socialMutationNonces.entries()) {
    if (v.expiresAt < now) socialMutationNonces.delete(k);
  }
}, CREATOR_PROFILE_NONCE_TTL_MS).unref();

export function canonicalSocialContext(context: unknown): string {
  // WAL08: strict canonical form. The old version collapsed undefined,
  // NaN and Infinity to null/omitted, so distinct contexts could hash
  // identically; circular or oversized contexts are refused outright.
  const seen = new Set<object>();
  const encode = (value: unknown, depth: number): string => {
    if (depth > 8) throw new Error("Social challenge context is too deeply nested.");
    if (value === null) return "null";
    if (typeof value === "string" || typeof value === "boolean") {
      return JSON.stringify(value);
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("Social challenge context is invalid.");
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) throw new Error("Social challenge context is invalid.");
      seen.add(value);
      const encoded = `[${value.map((item) => encode(item, depth + 1)).join(",")}]`;
      seen.delete(value);
      return encoded;
    }
    if (typeof value === "object") {
      if (seen.has(value)) throw new Error("Social challenge context is invalid.");
      seen.add(value);
      const entries = Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const encoded = `{${entries
        .map(([k, v]) => `${JSON.stringify(k)}:${encode(v, depth + 1)}`)
        .join(",")}}`;
      seen.delete(value);
      return encoded;
    }
    throw new Error("Social challenge context is invalid.");
  };
  const canonical = encode(context, 0);
  if (canonical.length > 16_384) {
    throw new Error("Social challenge context is too large.");
  }
  return canonical;
}

function socialContextHash(context: unknown): string {
  return crypto.createHash("sha256").update(canonicalSocialContext(context)).digest("hex");
}

export function issueSocialMutationChallenge(params: {
  walletAddress: string;
  action: SocialMutationAction;
  context: unknown;
}): { nonce: string; message: string } {
  assertChallengeField(params.walletAddress, "walletAddress");
  const nonce = crypto.randomBytes(16).toString("hex");
  const ts = new Date().toISOString();
  const contextHash = socialContextHash(params.context);
  const message =
    `Authorize OrahDEX social ${params.action}\n\n` +
    `Wallet: ${params.walletAddress}\n` +
    `Context: ${canonicalSocialContext(params.context)}\n` +
    `Context-Hash: ${contextHash}\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${ts}\n\n` +
    `This request will not trigger a blockchain transaction.`;
  storeWalletChallenge(socialMutationNonces, nonce, {
    wallet: params.walletAddress.toLowerCase(),
    bucket: `${params.walletAddress.toLowerCase()}:${params.action}`,
    nonce, message, action: params.action, contextHash,
    expiresAt: Date.now() + CREATOR_PROFILE_NONCE_TTL_MS,
  });
  return { nonce, message };
}

export function verifySocialMutationSignature(params: {
  walletAddress: string;
  nonce: string;
  signature: string;
  action: SocialMutationAction;
  context: unknown;
}): void {
  const stored = takeWalletChallenge(socialMutationNonces, params.nonce, params.walletAddress);
  if (!stored || stored.action !== params.action) {
    throw new Error("Social challenge expired or not found. Request a fresh challenge.");
  }
  if (!timingSafeStringEqual(stored.contextHash, socialContextHash(params.context))) {
    throw new Error("Social challenge context mismatch.");
  }
  verifyEvmSignature(params.walletAddress, stored.message, params.signature);
  socialMutationNonces.delete(params.nonce);
}

// ── Consumed order nonce store ────────────────────────────────────────────────
// Tracks used (walletAddress, nonce) pairs for spot orders to prevent replay.
// Entries are pruned lazily once their expiry has passed.
// Key: walletAddress.toLowerCase() → array of { nonce, expiresAt }

interface ConsumedNonce {
  nonce:     string;
  expiresAt: number;
}

const consumedOrderNonces = new BoundedMap<string, ConsumedNonce[]>(10_000);

const ORDER_NONCE_SWEEP = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  // BoundedMap.set moves existing keys to the end. Updating a live iterator
  // would revisit retained entries forever and freeze every API endpoint.
  for (const [addr, entries] of Array.from(consumedOrderNonces.entries())) {
    const alive = entries.filter(e => e.expiresAt > now);
    if (alive.length === 0) {
      consumedOrderNonces.delete(addr);
    } else {
      consumedOrderNonces.set(addr, alive);
    }
  }
}, ORDER_NONCE_SWEEP).unref();

/**
 * Check whether an order nonce has already been consumed for `walletAddress`.
 * Returns true if the (address, nonce) pair is in the consumed set.
 */
const MAX_CONSUMED_NONCES_PER_WALLET = 1_000;

export function isOrderNonceConsumed(walletAddress: string, nonce: string): boolean {
  const addr    = walletAddress.toLowerCase();
  const entries = consumedOrderNonces.get(addr);
  if (!entries) return false;
  // WAL07: expired entries no longer block (the order expiry check and
  // the DB unique index remain the replay backstops).
  const now = Date.now();
  const alive = entries.filter(e => e.expiresAt > now);
  if (alive.length !== entries.length) {
    if (alive.length === 0) consumedOrderNonces.delete(addr);
    else consumedOrderNonces.set(addr, alive);
  }
  return alive.some(e => e.nonce === nonce);
}

/**
 * Mark a (walletAddress, nonce) pair as consumed.
 * `expiryUnixSec` is the order's expiry timestamp (Unix seconds) — entries are
 * automatically pruned after this time, since expired nonces cannot be replayed
 * anyway (the expiry check in orders.ts rejects them first).
 */
export function recordConsumedOrderNonce(
  walletAddress:  string,
  nonce:          string,
  expiryUnixSec:  number,
): void {
  const addr   = walletAddress.toLowerCase();
  // WAL07: bound retention and per-wallet growth; a far-future or
  // non-finite expiry must not pin entries forever. The DB unique
  // index on (wallet, nonce) remains authoritative after pruning.
  const now = Date.now();
  const maxExpiry = now + 30 * 24 * 60 * 60 * 1_000;
  const requested = expiryUnixSec * 1_000;
  const expiresAt = Number.isFinite(requested)
    ? Math.min(Math.max(requested, now), maxExpiry)
    : now;
  const list = (consumedOrderNonces.get(addr) ?? []).filter(e => e.expiresAt > now);
  if (!list.some(e => e.nonce === nonce)) {
    list.push({ nonce, expiresAt });
  }
  consumedOrderNonces.set(addr, list.slice(-MAX_CONSUMED_NONCES_PER_WALLET));
}

// ── Canonical auth message builders ──────────────────────────────────────────

/**
 * Canonical message a client must sign to authorise placing a spot order.
 * Both client and server MUST produce the identical string.
 */
export function buildOrderAuthMessage(params: {
  walletAddress: string;
  symbol:        string;
  side:          string;
  quantity:      string;
  type?:         string;
  price?:        string;
  stopPrice?:    string;
  chainId?:      string;
  timeInForce?:  string;
  nonce:         string;
  expiry:        string;
}): string {
  return [
    "Authorize OrahDEX order",
    `Wallet: ${params.walletAddress}`,
    `Symbol: ${params.symbol}`,
    `Side: ${params.side}`,
    `Quantity: ${params.quantity}`,
    `Type: ${params.type ?? ""}`,
    `Price: ${params.price ?? ""}`,
    `Stop price: ${params.stopPrice ?? ""}`,
    `Chain ID: ${params.chainId ?? ""}`,
    `Time in force: ${params.timeInForce ?? "GTC"}`,
    `Nonce: ${params.nonce}`,
    `Expiry: ${params.expiry}`,
  ].join("\n");
}

export function buildOrderActionAuthMessage(params: {
  walletAddress: string;
  action:        string;
  orderId:       string;
  nonce:         string;
  expiry:        string;
}): string {
  return [
    "Authorize OrahDEX order action",
    `Wallet: ${params.walletAddress}`,
    `Action: ${params.action}`,
    `Order ID: ${params.orderId}`,
    `Nonce: ${params.nonce}`,
    `Expiry: ${params.expiry}`,
  ].join("\n");
}

// ── BSV / Solana order challenge store ────────────────────────────────────────
// Server-issued single-use challenges bound to order parameters.
// These are separate from the withdrawal-challenge store to prevent a captured
// withdrawal challenge from being replayed as an order signature.

interface BsvOrderNonce {
  wallet:   string;
  nonce:    string;
  message:  string;
  intent:   {
    symbol: string; side: string; quantity: string; type: string;
    price: string; stopPrice: string; chainId: string; timeInForce: string; expiry: string;
  };
  expiresAt: number;
}

const bsvOrderNonces = new BoundedMap<string, BsvOrderNonce>(10_000);
const BSV_ORDER_NONCE_TTL_MS = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of bsvOrderNonces.entries()) {
    if (v.expiresAt < now) bsvOrderNonces.delete(k);
  }
}, BSV_ORDER_NONCE_TTL_MS).unref();

/**
 * Issue a BSV order challenge bound to specific order parameters.
 * The client must sign the returned `message` with their BSV wallet.
 */
export function issueBsvOrderChallenge(params: {
  walletAddress: string;
  symbol:        string;
  side:          string;
  quantity:      string;
  type:          string;
  price:         string;
  stopPrice:     string;
  chainId:       string;
  timeInForce:   string;
  nonce:         string;
  expiry:        string;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  // Always generate the nonce server-side to prevent nonce-grinding attacks.
  // Any client-provided nonce is intentionally ignored.
  const nonce   = crypto.randomBytes(16).toString("hex");
  const message = buildOrderAuthMessage({
    walletAddress: params.walletAddress,
    symbol:        params.symbol,
    side:          params.side,
    quantity:      params.quantity,
    type:          params.type,
    price:         params.price,
    stopPrice:     params.stopPrice,
    chainId:       params.chainId,
    timeInForce:   params.timeInForce,
    nonce,
    expiry:        params.expiry,
  });

  const wallet = normalizeChallengeWalletAddress(params.walletAddress);
  storeWalletChallenge(bsvOrderNonces, nonce, {
    wallet,
    nonce,
    message,
    intent: {
      symbol: params.symbol, side: params.side, quantity: params.quantity,
      type: params.type, price: params.price, stopPrice: params.stopPrice,
      chainId: params.chainId, timeInForce: params.timeInForce, expiry: params.expiry,
    },
    expiresAt: Date.now() + BSV_ORDER_NONCE_TTL_MS,
  });

  return { nonce, message };
}

/**
 * Verify a BSV order challenge signature.
 * Binds to the complete order intent to prevent cross-intent replay.
 * Consumes the nonce on success (single-use).
 * Throws on any failure.
 */
export function verifyBsvOrderSignature(
  walletAddress:   string,
  signatureBase64: string,
  expectedParams: {
    symbol: string; side: string; quantity: string; type: string; price: string;
    stopPrice: string; chainId: string; timeInForce: string; expiry: string;
  },
): void {
  verifyMatchingWalletChallenge(bsvOrderNonces, walletAddress, (stored) => {
    for (const key of Object.keys(expectedParams) as Array<keyof typeof expectedParams>) {
      if (stored.intent[key] !== expectedParams[key]) {
        throw new Error(`BSV order challenge ${key} mismatch.`);
      }
    }
    verifyBsvMessageSignature(walletAddress, stored.message, signatureBase64);
  });
}

// ── Solana order challenge store ──────────────────────────────────────────────

interface SolOrderNonce {
  wallet:   string;
  nonce:     string;
  message:   string;
  intent:    {
    symbol: string; side: string; quantity: string; type: string;
    price: string; stopPrice: string; chainId: string; timeInForce: string; expiry: string;
  };
  expiresAt: number;
}

const solOrderNonces = new BoundedMap<string, SolOrderNonce>(10_000);
const SOL_ORDER_NONCE_TTL_MS = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of solOrderNonces.entries()) {
    if (v.expiresAt < now) solOrderNonces.delete(k);
  }
}, SOL_ORDER_NONCE_TTL_MS).unref();

/**
 * Issue a Solana order challenge bound to specific order parameters.
 */
export function issueSolOrderChallenge(params: {
  walletAddress: string;
  symbol:        string;
  side:          string;
  quantity:      string;
  type:          string;
  price:         string;
  stopPrice:     string;
  chainId:       string;
  timeInForce:   string;
  nonce:         string;
  expiry:        string;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  // Always generate the nonce server-side to prevent nonce-grinding attacks.
  const nonce   = crypto.randomBytes(16).toString("hex");
  const message = buildOrderAuthMessage({
    walletAddress: params.walletAddress,
    symbol:        params.symbol,
    side:          params.side,
    quantity:      params.quantity,
    type:          params.type,
    price:         params.price,
    stopPrice:     params.stopPrice,
    chainId:       params.chainId,
    timeInForce:   params.timeInForce,
    nonce,
    expiry:        params.expiry,
  });

  const wallet = normalizeChallengeWalletAddress(params.walletAddress);
  storeWalletChallenge(solOrderNonces, nonce, {
    wallet,
    nonce,
    message,
    intent: {
      symbol: params.symbol, side: params.side, quantity: params.quantity,
      type: params.type, price: params.price, stopPrice: params.stopPrice,
      chainId: params.chainId, timeInForce: params.timeInForce, expiry: params.expiry,
    },
    expiresAt: Date.now() + SOL_ORDER_NONCE_TTL_MS,
  });

  return { nonce, message };
}

/**
 * Verify a Solana order challenge signature.
 * Binds to the complete order intent to prevent cross-intent replay.
 * Consumes the nonce on success (single-use).
 */
export function verifySolOrderSignature(
  walletAddress:   string,
  signatureBase64: string,
  expectedParams: {
    symbol: string; side: string; quantity: string; type: string; price: string;
    stopPrice: string; chainId: string; timeInForce: string; expiry: string;
  },
): void {
  verifyMatchingWalletChallenge(solOrderNonces, walletAddress, (stored) => {
    for (const key of Object.keys(expectedParams) as Array<keyof typeof expectedParams>) {
      if (stored.intent[key] !== expectedParams[key]) {
        throw new Error(`Solana order challenge ${key} mismatch.`);
      }
    }
    verifySolanaSignature(walletAddress, stored.message, signatureBase64);
  });
}

/**
 * Canonical message a client must sign to authorise an internal exchange swap.
 * Both client and server MUST produce the identical string.
 */
export function buildExchangeAuthMessage(params: {
  walletAddress: string;
  assetIn:       string;
  assetOut:      string;
  amountIn:      string;
  nonce:         string;
}): string {
  return [
    "Authorize OrahDEX exchange swap",
    `Wallet: ${params.walletAddress}`,
    `From: ${params.assetIn}`,
    `To: ${params.assetOut}`,
    `Amount: ${params.amountIn}`,
    `Nonce: ${params.nonce}`,
  ].join("\n");
}

// ── Staking nonce store ──────────────────────────────────────────────────────
// Single-use nonces for POST /staking/stake (EVM wallets only), keyed by nonce.

interface StakeNonce {
  wallet:    string;
  bucket:    string;
  nonce:     string;
  message:   string;
  coin:      string;
  amount:    string;
  lockDays:  number;
  expiresAt: number;
}

const stakeNonces = new BoundedMap<string, StakeNonce>(10_000);

const STAKE_NONCE_TTL_MS = 5 * 60 * 1_000;
const STAKE_NONCE_SWEEP  = 5 * 60 * 1_000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of stakeNonces.entries()) {
    if (v.expiresAt < now) stakeNonces.delete(k);
  }
}, STAKE_NONCE_SWEEP).unref();

/**
 * Issue a single-use, 5-minute staking challenge for an EVM wallet.
 * The client must sign the returned `message` with personal_sign and include
 * `signature` + `nonce` in POST /staking/stake.
 * The challenge is bound to (coin, amount, lockDays) to prevent tampering.
 */
export function issueStakeChallenge(params: {
  walletAddress: string;
  coin:          string;
  amount:        string;
  lockDays:      number;
}): { nonce: string; message: string } {
  assertChallengeFields({ ...params });
  if (!Number.isSafeInteger(params.lockDays) || params.lockDays < 1) {
    throw new Error("Wallet challenge lockDays is invalid.");
  }
  const nonce   = crypto.randomBytes(16).toString("hex");
  const ts      = new Date().toISOString();
  const message =
    `Authorize OrahDEX staking\n\n` +
    `Wallet: ${params.walletAddress}\n` +
    `Coin: ${params.coin}\n` +
    `Amount: ${params.amount}\n` +
    `Lock Period: ${params.lockDays} days\n` +
    `Nonce: ${nonce}\n` +
    `Timestamp: ${ts}\n\n` +
    `This request will not trigger a blockchain transaction.\n` +
    `Your funds will be locked for the specified period.`;

  const wallet = normalizeChallengeWalletAddress(params.walletAddress);
  storeWalletChallenge(stakeNonces, nonce, {
    wallet,
    bucket: `stake:${wallet}`,
    nonce,
    message,
    coin:      params.coin,
    amount:    params.amount,
    lockDays:  params.lockDays,
    expiresAt: Date.now() + STAKE_NONCE_TTL_MS,
  });

  return { nonce, message };
}

/**
 * Verify a staking challenge signature.
 * Bound to (coin, lockDays) — mismatch is rejected even with a valid signature.
 * Consumes the nonce on success (single-use).
 * Throws on any failure — wrap with try/catch and respond 401 to the client.
 */
export function verifyStakeSignature(params: {
  walletAddress: string;
  nonce:         string;
  signature:     string;
  coin:          string;
  /** WAL06: the signed amount must match the submitted amount. */
  amount:        string;
  lockDays:      number;
}): void {
  const stored = takeWalletChallenge(stakeNonces, params.nonce, params.walletAddress);

  if (!stored || stored.expiresAt < Date.now()) {
    throw new Error(
      "Staking challenge expired or not found. " +
      "Request a fresh challenge via POST /staking/challenge.",
    );
  }
  if (stored.nonce !== params.nonce) {
    throw new Error("Staking nonce mismatch.");
  }
  if (stored.coin !== params.coin) {
    throw new Error(
      `Staking challenge was issued for '${stored.coin}', not '${params.coin}'. ` +
      `Request a fresh challenge.`,
    );
  }
  if (String(stored.lockDays) !== String(params.lockDays)) {
    throw new Error("Staking lock period mismatch. Request a fresh challenge.");
  }
  const storedAmount = Number(stored.amount);
  const submittedAmount = Number(params.amount);
  if (!Number.isFinite(storedAmount) || !Number.isFinite(submittedAmount) ||
      storedAmount <= 0 || storedAmount !== submittedAmount) {
    throw new Error("Staking amount mismatch. Request a fresh challenge.");
  }

  verifyEvmSignature(params.walletAddress, stored.message, params.signature);
  stakeNonces.delete(params.nonce);
}
