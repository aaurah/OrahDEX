/**
 * BSV HTLC (Hash Time Lock Contract) script builder.
 *
 * ── Redeem script (locking logic) ────────────────────────────────────────────
 *
 *   OP_IF
 *     OP_SHA256 <secretHash32> OP_EQUALVERIFY
 *     <recipientPubKey> OP_CHECKSIG         ← Path A: recipient signs + secret
 *   OP_ELSE
 *     <locktimeBlocks> OP_CHECKLOCKTIMEVERIFY OP_DROP
 *     <senderPubKey> OP_CHECKSIG            ← Path B: sender signs after CLTV
 *   OP_ENDIF
 *
 * ── Path A — Claim (recipient signs, preimage is revealed) ───────────────────
 *
 *   scriptSig: <recipient_signature> <secret_32b> OP_1 <redeemScript>
 *
 *   Execution trace:
 *     Stack before redeemScript: [signature, secret, OP_1]
 *     OP_IF     pops OP_1 (truthy)  → takes IF branch
 *     OP_SHA256 pops secret         → pushes SHA256(secret)
 *     push <secretHash32>           → stack: [SHA256(secret), secretHash]
 *     OP_EQUALVERIFY                → fails if secret does not match
 *     push recipient key + CHECKSIG → requires recipient signature ✓
 *
 *   Use buildClaimScriptSig(signature, secret, redeemScript) to construct.
 *
 * ── Path B — Refund (user reclaims after CLTV) ───────────────────────────────
 *
 *   scriptSig: <sender_signature> OP_0 <redeemScript>
 *   tx.nLockTime must be ≥ locktimeBlocks; input.nSequence must not be 0xffffffff.
 *
 *   Execution trace:
  *     Stack before redeemScript: [signature, OP_0]
 *     OP_IF       pops OP_0 (falsy)  → takes ELSE branch; stack: [signature]
 *     push <locktimeBlocks>           → stack: [signature, locktimeBlocks]
 *     OP_CHECKLOCKTIMEVERIFY          → validates nLockTime (does not pop)
 *     OP_DROP                           → removes locktime
 *     push sender key + CHECKSIG      → requires sender signature ✓
 *
 *   Use buildRefundScriptSig(signature, redeemScript) to construct.
 *
 * ── Invariants ───────────────────────────────────────────────────────────────
 *
 *   • The script requires recipient signature + secret, or sender signature + CLTV.
 *   • Cross-chain settlement stays disabled until signing and funding are independently verified.
 *   • A caller must choose a locktime at least MIN_LOCKTIME_BLOCKS beyond the observed tip.
 *   • The secret is held server-side; only secretHash is stored on-chain.
 *
 * ── Status lifecycle ─────────────────────────────────────────────────────────
 *
 *   LOCKED   — P2SH output exists, nLockTime not yet expired
 *   CLAIMED  — output spent before locktimeBlocks (recipient signed and used secret)
 *   EXPIRED  — nLockTime passed but output not yet spent
 *   REFUNDED — output spent at or after locktimeBlocks (user reclaimed)
 *
 * ── P2SH address derivation ──────────────────────────────────────────────────
 *
 *   address = Base58Check( 0x05 || HASH160(redeemScript) )
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as secp from "@noble/secp256k1";
import { BSV_NET } from "./bsvNetworkConfig.js";

// ── BSV script opcodes ────────────────────────────────────────────────────────
const OP = {
  _0:     0x00,
  _1:     0x51,
  IF:     0x63,
  ELSE:   0x67,
  ENDIF:  0x68,
  SHA256: 0xa8,
  EQUAL:  0x87,
  EQUALVERIFY: 0x88,
  DROP:   0x75,
  CHECKLOCKTIMEVERIFY: 0xb1,
  CHECKSIG: 0xac,
  NOP:    0x61,
} as const;

// ── Base58 ────────────────────────────────────────────────────────────────────
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Encode(buf: Uint8Array): string {
  const hex = Buffer.from(buf).toString("hex");
  let n = hex ? BigInt("0x" + hex) : 0n;
  let s = "";
  while (n > 0n) {
    const rem = Number(n % 58n);
    s = BASE58_ALPHABET[rem] + s;
    n /= 58n;
  }
  // Leading zero bytes → '1'
  for (const byte of buf) {
    if (byte !== 0) break;
    s = "1" + s;
  }
  return s;
}

// ── Hash helpers ──────────────────────────────────────────────────────────────
function sha256(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}
function hash256(data: Buffer): Buffer {
  return sha256(sha256(data));
}
function hash160(data: Buffer): Buffer {
  return createHash("ripemd160").update(sha256(data)).digest();
}

// ── Script push-data encoding ─────────────────────────────────────────────────
/**
 * Encode a data push: if len ≤ 75 push <len> <data>,
 * else use OP_PUSHDATA1/2 as needed.
 */
function pushData(data: Buffer): Buffer {
  const len = data.length;
  if (len <= 75) {
    return Buffer.concat([Buffer.from([len]), data]);
  }
  if (len <= 0xff) {
    return Buffer.concat([Buffer.from([0x4c, len]), data]);
  }
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16LE(len, 0);
  return Buffer.concat([Buffer.from([0x4d]), lenBuf, data]);
}

/**
 * Encode a script number (CScriptNum) for CLTV.
 * BSV uses little-endian minimal encoding.
 */
function encodeScriptNum(n: number): Buffer {
  if (n === 0) return Buffer.alloc(0);
  const abs = Math.abs(n);
  const bytes: number[] = [];
  let temp = abs;
  while (temp > 0) {
    bytes.push(temp & 0xff);
    temp >>= 8;
  }
  if (bytes[bytes.length - 1] & 0x80) {
    bytes.push(n < 0 ? 0x80 : 0x00);
  } else if (n < 0) {
    bytes[bytes.length - 1] |= 0x80;
  }
  return Buffer.from(bytes);
}

// ── HTLC builder ─────────────────────────────────────────────────────────────
export interface HtlcParams {
  /** Current verified BSV chain height used to enforce a minimum recovery window */
  currentBlockHeight: number;
  /** Absolute BSV block height after which the user can reclaim */
  locktimeBlocks: number;
  /** Compressed secp256k1 public key authorized to claim with the preimage */
  recipientPubKey: string;
  /** Compressed secp256k1 public key authorized to refund after CLTV */
  senderPubKey: string;
}

export interface HtlcResult {
  /** 32-byte random secret (hex) — kept server-side, used by relayer to claim */
  secret: string;
  /** SHA-256(secret) (hex) — embedded in the script; confirmed on reveal */
  secretHash: string;
  /** Redeem script (hex) */
  redeemScript: string;
  /** P2SH address on BSV mainnet */
  htlcAddress: string;
  locktimeBlocks: number;
  recipientPubKey: string;
  senderPubKey: string;
}

/**
 * Generate a recipient- and sender-bound HTLC script.
 *
 * @param locktimeBlocks — absolute block height for refund path.
 *   Typically: currentBlockHeight + 144 (≈24 hours on BSV).
 */
export function buildHtlc(params: HtlcParams): HtlcResult {
  const { currentBlockHeight, locktimeBlocks } = params;
  if (!Number.isSafeInteger(currentBlockHeight) || currentBlockHeight <= 0 || currentBlockHeight >= 500_000_000) {
    throw new Error("HTLC current height must be a verified BSV block height.");
  }
  if (
    !Number.isSafeInteger(locktimeBlocks) ||
    locktimeBlocks < currentBlockHeight + MIN_LOCKTIME_BLOCKS ||
    locktimeBlocks >= 500_000_000
  ) {
    throw new Error(`HTLC locktime must be at least ${MIN_LOCKTIME_BLOCKS} blocks after the verified BSV tip.`);
  }
  const recipientPubKey = parseCompressedPubKey(params.recipientPubKey, "recipient");
  const senderPubKey = parseCompressedPubKey(params.senderPubKey, "refund sender");

  // 1. Generate random secret and compute SHA-256 hash
  const secretBuf  = randomBytes(32);
  const secretHash = sha256(secretBuf);

  // 2. Build a script requiring the recipient signature + preimage or the
  //    sender signature after CLTV.
  const locktimeBuf = encodeScriptNum(locktimeBlocks);

  const redeemScript = Buffer.concat([
    Buffer.from([OP.IF]),
      Buffer.from([OP.SHA256]),
      pushData(secretHash),
      Buffer.from([OP.EQUALVERIFY]),
      pushData(recipientPubKey),
      Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]),
      pushData(locktimeBuf),
      Buffer.from([OP.CHECKLOCKTIMEVERIFY]),
      Buffer.from([OP.DROP]),
      pushData(senderPubKey),
      Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);

  // 3. Derive P2SH address
  //   P2SH = Base58Check( p2shVersion || HASH160(redeemScript) )
  const scriptHash = hash160(redeemScript);            // 20 bytes
  const versionedHash = Buffer.concat([
    Buffer.from([BSV_NET.p2shVersion]),  // 0x05 mainnet, 0xc4 testnet
    scriptHash,
  ]);
  const checksum = hash256(versionedHash).slice(0, 4);
  const addressBytes = Buffer.concat([versionedHash, checksum]);
  const htlcAddress = base58Encode(new Uint8Array(addressBytes));

  return {
    secret:       secretBuf.toString("hex"),
    secretHash:   secretHash.toString("hex"),
    redeemScript: redeemScript.toString("hex"),
    htlcAddress,
    locktimeBlocks,
    recipientPubKey: recipientPubKey.toString("hex"),
    senderPubKey: senderPubKey.toString("hex"),
  };
}

function parseCompressedPubKey(value: string | undefined, role: string): Buffer {
  if (typeof value !== "string" || !/^(02|03)[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`HTLC ${role} public key must be compressed secp256k1 hex.`);
  }
  const bytes = Buffer.from(value, "hex");
  try {
    secp.Point.fromBytes(bytes);
  } catch {
    throw new Error(`HTLC ${role} public key is not a valid secp256k1 point.`);
  }
  return bytes;
}

// ── HTLC invariant constants ─────────────────────────────────────────────────
/** Minimum blocks from current tip before locktime (≈24h on BSV). Never go lower. */
export const MIN_LOCKTIME_BLOCKS = 144;
/** Minimum satoshis for a P2SH HTLC output (well above BSV dust limit of ~546). */
export const HTLC_MIN_SAT        = 1000;
/** Standard dust threshold in satoshis. */
export const DUST_SAT            = 546;

/**
 * Verify that a provided secret matches the stored secretHash.
 * Called by the relayer before broadcasting the claim transaction.
 */
export function verifySecret(secret: string, secretHash: string): boolean {
  try {
    if (!/^[0-9a-fA-F]{64}$/.test(secret) || !/^[0-9a-fA-F]{64}$/.test(secretHash)) {
      return false;
    }
    const hash = sha256(Buffer.from(secret, "hex"));
    const expected = Buffer.from(secretHash, "hex");
    return hash.length === expected.length && timingSafeEqual(hash, expected);
  } catch {
    return false;
  }
}

/**
 * Generate a P2SH locking script (scriptPubKey) for the HTLC output.
 * Used when constructing the funding transaction output.
 *
 *   OP_HASH160 <20-byte script hash> OP_EQUAL
 */
export function buildP2SHLockingScript(redeemScriptHex: string): string {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(redeemScriptHex)) {
    throw new Error("HTLC redeem script must be valid hex bytes.");
  }
  const scriptHash = hash160(Buffer.from(redeemScriptHex, "hex"));
  const script = Buffer.concat([
    Buffer.from([0xa9]),  // OP_HASH160
    Buffer.from([0x14]),  // push 20 bytes
    scriptHash,
    Buffer.from([0x87]),  // OP_EQUAL
  ]);
  return script.toString("hex");
}

/**
 * Build the scriptSig for Path A — recipient-authorized claim via secret reveal.
 *
 *   scriptSig: <signature> <secret_32b> <OP_1> <redeemScript>
 *
 * The caller needs the 32-byte secret and a signature from the recipient key.
 * This is a P2SH spend: push elements, then push the serialized redeemScript.
 *
 * @param signatureHex  DER ECDSA signature with SIGHASH_ALL|FORKID byte (0x41)
 * @param secret        32-byte secret as hex
 * @param redeemScriptHex  Hex-encoded redeem script from buildHtlc()
 */
export function buildClaimScriptSig(signatureHex: string, secret: string, redeemScriptHex: string): string {
  const signature = parseForkIdSignature(signatureHex);
  if (!/^[0-9a-fA-F]{64}$/.test(secret)) {
    throw new Error("HTLC claim secret must be 32-byte hex.");
  }
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(redeemScriptHex)) {
    throw new Error("HTLC redeem script must be valid hex bytes.");
  }
  const secretBuf    = Buffer.from(secret, "hex");
  const redeemScript = Buffer.from(redeemScriptHex, "hex");
  return Buffer.concat([
    pushData(signature),
    pushData(secretBuf),       // <secret>       — preimage that satisfies OP_SHA256
    Buffer.from([0x51]),       // OP_1            — truthy: OP_IF takes the IF branch
    pushData(redeemScript),    // <redeemScript>  — P2SH serialization
  ]).toString("hex");
}

/**
 * Build the scriptSig for Path B — user refund after CLTV expiry.
 *
 *   scriptSig: <signature> OP_0 <redeemScript>
 *   tx.nLockTime must be ≥ locktimeBlocks.
 *   input.nSequence must NOT be 0xffffffff (CLTV requirement).
 *
 * Stack execution in ELSE branch:
 *   [signature] [OP_0] → OP_IF pops OP_0 (false) → ELSE →
 *   push locktimeBlocks → CLTV validates → OP_DROP → CHECKSIG ✓
 *
 * @param redeemScriptHex  Hex-encoded redeem script from buildHtlc()
 */
export function buildRefundScriptSig(signatureHex: string, redeemScriptHex: string): string {
  const signature = parseForkIdSignature(signatureHex);
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(redeemScriptHex)) {
    throw new Error("HTLC redeem script must be valid hex bytes.");
  }
  const redeemScript = Buffer.from(redeemScriptHex, "hex");
  return Buffer.concat([
    pushData(signature),
    Buffer.from([0x00]),    // OP_0 — false: OP_IF takes the sender-refund branch
    pushData(redeemScript), // <redeemScript> — P2SH serialization
  ]).toString("hex");
}

function parseForkIdSignature(signatureHex: string): Buffer {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(signatureHex)) {
    throw new Error("HTLC signature must be valid hex bytes.");
  }
  const signature = Buffer.from(signatureHex, "hex");
  const derLength = signature.length - 1;
  if (
    signature.length < 9 ||
    signature.length > 73 ||
    signature[signature.length - 1] !== 0x41 ||
    signature[0] !== 0x30 ||
    signature[1] !== derLength - 2
  ) {
    throw new Error("HTLC signature must be DER-encoded SIGHASH_ALL|FORKID.");
  }
  return signature;
}

/** HTLC status lifecycle as observed on-chain. */
export type HtlcOnChainStatus = "LOCKED" | "CLAIMED" | "REFUNDED" | "EXPIRED" | "UNKNOWN";
