/**
 * Legacy BSV intent script builder. New intent endpoints and automation are
 * paused; this source does not provide a destination-chain payment proof.
 *
 * Extends the base HTLC script with on-chain intent enforcement.
 * The locking script commits to two SHA-256 hashes:
 *
 *   1. secretHash  — HTLC preimage (server-side, same as existing system)
 *   2. intentHash  — SHA-256 of the canonical intent JSON payload
 *
 * The claim path requires both the preimage and exact intent payload plus a
 * fixed claim-key signature. The script does not prove that the destination
 * payment happened or that minAmountOut was received; an independent verified
 * payment proof would still be required before any claim broadcast.
 *
 * ── Redeem script (locking logic) ────────────────────────────────────────
 *
 *   OP_IF                                             ← path selector
 *     OP_SHA256 <secretHash> OP_EQUALVERIFY           ← verify HTLC preimage
 *     OP_SHA256 <intentHash> OP_EQUALVERIFY           ← verify full intent
 *     OP_1                                            ← success
 *   OP_ELSE
 *     <deadlineBlocks> OP_CHECKLOCKTIMEVERIFY         ← refund path (CLTV)
 *     OP_2DROP
 *     OP_1
 *   OP_ENDIF
 *
 * ── Claim scriptSig (relayer) ─────────────────────────────────────────────
 *
 *   <claim_signature> <intentPayloadBytes> <secret32b> OP_1 <redeemScript>
 *
 *   Stack trace:
 *     before redeem: [signature, intentPayload, secret, OP_1]
 *     OP_IF pops OP_1 (truthy)         → stack: [signature, intentPayload, secret]
 *     OP_SHA256 → SHA256(secret)       → stack: [signature, intentPayload, SHA256(secret)]
 *     push secretHash                  → stack: [signature, intentPayload, SHA256(secret), secretHash]
 *     OP_EQUALVERIFY                   → stack: [signature, intentPayload]
 *     OP_SHA256 → SHA256(intentPayload)→ stack: [signature, SHA256(intentPayload)]
 *     push intentHash                  → stack: [signature, SHA256(intentPayload), intentHash]
 *     OP_EQUALVERIFY                   → stack: [signature]
 *     push claim key + CHECKSIG        → requires the fixed claim signature ✓
 *
 * ── Refund scriptSig (user / relayer after deadline) ─────────────────────
 *
 *   <refund_signature> OP_0 <redeemScript>
 *   tx.nLockTime ≥ deadlineBlocks; input.nSequence ≠ 0xffffffff
 *
 * ── Nonce replay protection ───────────────────────────────────────────────
 *
 *   (userAddress, nonce) unique in DB.  intentHash is also unique (embedded
 *   in the redeem script, so each contract address is unique by construction).
 *
 * ── Min-output enforcement ────────────────────────────────────────────────
 *
 *   Not enforced by this script. Do not broadcast claims without a trusted,
 *   independently verified destination payment proof.
 */

import { createHash, randomBytes } from "node:crypto";
import * as secp from "@noble/secp256k1";
import { BSV_NET } from "./bsvNetworkConfig.js";

// ── BSV script opcodes ────────────────────────────────────────────────────
const OP = {
  _0:                  0x00,
  _1:                  0x51,
  IF:                  0x63,
  ELSE:                0x67,
  ENDIF:               0x68,
  SHA256:              0xa8,
  EQUALVERIFY:         0x88,
  DROP:                0x75,
  CHECKLOCKTIMEVERIFY: 0xb1,
  CHECKSIG:             0xac,
} as const;

// ── Hash helpers ──────────────────────────────────────────────────────────
function sha256(data: Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}
function hash256(data: Buffer): Buffer {
  return sha256(sha256(data));
}
function hash160(data: Buffer): Buffer {
  return createHash("ripemd160").update(sha256(data)).digest();
}

// ── Script encoding ───────────────────────────────────────────────────────
function pushData(data: Buffer): Buffer {
  const len = data.length;
  if (len <= 75) return Buffer.concat([Buffer.from([len]), data]);
  if (len <= 0xff) return Buffer.concat([Buffer.from([0x4c, len]), data]);
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16LE(len, 0);
  return Buffer.concat([Buffer.from([0x4d]), lenBuf, data]);
}

function encodeScriptNum(n: number): Buffer {
  if (n === 0) return Buffer.alloc(0);
  const bytes: number[] = [];
  let temp = Math.abs(n);
  while (temp > 0) { bytes.push(temp & 0xff); temp >>= 8; }
  if (bytes[bytes.length - 1] & 0x80) bytes.push(n < 0 ? 0x80 : 0x00);
  else if (n < 0) bytes[bytes.length - 1] |= 0x80;
  return Buffer.from(bytes);
}

// ── Base58Check ───────────────────────────────────────────────────────────
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Encode(buf: Uint8Array): string {
  const hex = Buffer.from(buf).toString("hex");
  let n = hex ? BigInt("0x" + hex) : 0n;
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = "1" + s; }
  return s;
}

function p2shAddress(redeemScript: Buffer): string {
  const scriptHash   = hash160(redeemScript);
  const versioned    = Buffer.concat([Buffer.from([BSV_NET.p2shVersion]), scriptHash]);
  const checksum     = hash256(versioned).slice(0, 4);
  return base58Encode(new Uint8Array(Buffer.concat([versioned, checksum])));
}

// ── Intent canonicalization ───────────────────────────────────────────────

/** All fields that are committed on-chain via the intentHash. */
export interface IntentPayload {
  intentId:           string;
  nonce:              string;
  userAddress:        string;
  solverAddress:      string | null;
  tokenIn:            string;
  tokenOut:           string;
  amountInSat:        number;
  minAmountOut:       string;
  destinationChain:   string;
  destinationAddress: string;
  deadlineTs:         number;
  deadlineBlocks:     number;
}

/**
 * Canonical JSON serialization of the intent — deterministic key order.
 * This is what gets hashed to produce intentHash and what the solver must
 * provide verbatim in the claim scriptSig.
 */
export function canonicalizeIntent(p: IntentPayload): Buffer {
  const canonical = JSON.stringify({
    intentId:           p.intentId,
    nonce:              p.nonce,
    userAddress:        p.userAddress,
    solverAddress:      p.solverAddress,
    tokenIn:            p.tokenIn,
    tokenOut:           p.tokenOut,
    amountInSat:        p.amountInSat,
    minAmountOut:       p.minAmountOut,
    destinationChain:   p.destinationChain,
    destinationAddress: p.destinationAddress,
    deadlineTs:         p.deadlineTs,
    deadlineBlocks:     p.deadlineBlocks,
  });
  return Buffer.from(canonical, "utf8");
}

export function computeIntentHash(p: IntentPayload): string {
  return sha256(canonicalizeIntent(p)).toString("hex");
}

// ── Intent Settlement Contract ────────────────────────────────────────────

export interface IntentSettlementParams {
  intent:         IntentPayload;
  deadlineBlocks: number;
  currentBlockHeight?: number;
  claimPubKey?:   string;
  refundPubKey?:  string;
}

export interface IntentSettlementResult {
  intentId:        string;
  intentHash:      string;
  intentPayload:   string;   // canonical JSON (utf8, hex-encoded) — stored for claim
  secret:          string;   // 32-byte hex — server-side only
  secretHash:      string;
  redeemScript:    string;   // hex
  htlcAddress:     string;   // BSV P2SH address
  deadlineBlocks:  number;
  nonce:           string;
}

/**
 * Build the intent settlement P2SH contract.
 *
 * Generates a fresh HTLC secret, commits both the secretHash and the
 * SHA-256(canonicalIntent) into the redeem script, and returns the P2SH
 * address the user should fund.
 */
export function buildIntentSettlement(params: IntentSettlementParams): IntentSettlementResult {
  const { intent, deadlineBlocks, currentBlockHeight } = params;
  if (
    !Number.isSafeInteger(currentBlockHeight) ||
    currentBlockHeight! <= 0 ||
    currentBlockHeight! >= 500_000_000 ||
    !Number.isSafeInteger(deadlineBlocks) ||
    deadlineBlocks < currentBlockHeight! + 144 ||
    deadlineBlocks >= 500_000_000
  ) {
    throw new Error("Intent HTLC requires a verified BSV tip and a locktime at least 144 blocks ahead.");
  }
  const claimPubKey = parseCompressedPubKey(params.claimPubKey, "claim");
  const refundPubKey = parseCompressedPubKey(params.refundPubKey, "refund");

  const secretBuf   = randomBytes(32);
  const secretHash  = sha256(secretBuf);
  const intentBytes = canonicalizeIntent(intent);
  const intentHash  = sha256(intentBytes);

  const locktimeBuf = encodeScriptNum(deadlineBlocks);

  // ── Redeem script ────────────────────────────────────────────────────────
  //   OP_IF
  //     OP_SHA256 <secretHash32>  OP_EQUALVERIFY
  //     OP_SHA256 <intentHash32>  OP_EQUALVERIFY
  //     <claimPubKey> OP_CHECKSIG
  //   OP_ELSE
  //     <deadlineBlocks>  OP_CHECKLOCKTIMEVERIFY  OP_DROP
  //     <refundPubKey> OP_CHECKSIG
  //   OP_ENDIF
  const redeemScript = Buffer.concat([
    Buffer.from([OP.IF]),
      Buffer.from([OP.SHA256]),
      pushData(secretHash),
      Buffer.from([OP.EQUALVERIFY]),
      Buffer.from([OP.SHA256]),
      pushData(intentHash),
      Buffer.from([OP.EQUALVERIFY]),
      pushData(claimPubKey),
      Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ELSE]),
      pushData(locktimeBuf),
      Buffer.from([OP.CHECKLOCKTIMEVERIFY]),
      Buffer.from([OP.DROP]),
      pushData(refundPubKey),
      Buffer.from([OP.CHECKSIG]),
    Buffer.from([OP.ENDIF]),
  ]);

  return {
    intentId:       intent.intentId,
    intentHash:     intentHash.toString("hex"),
    intentPayload:  intentBytes.toString("hex"),
    secret:         secretBuf.toString("hex"),
    secretHash:     secretHash.toString("hex"),
    redeemScript:   redeemScript.toString("hex"),
    htlcAddress:    p2shAddress(redeemScript),
    deadlineBlocks,
    nonce:          intent.nonce,
  };
}

function parseCompressedPubKey(value: string | undefined, role: string): Buffer {
  if (typeof value !== "string" || !/^(02|03)[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`Intent HTLC ${role} key must be compressed secp256k1 hex.`);
  }
  const bytes = Buffer.from(value, "hex");
  try {
    secp.Point.fromBytes(bytes);
  } catch {
    throw new Error(`Intent HTLC ${role} key is not a valid secp256k1 point.`);
  }
  return bytes;
}

// ── P2SH locking script (scriptPubKey for the funding tx output) ──────────
export function buildIntentP2SHLockingScript(redeemScriptHex: string): string {
  const scriptHash = hash160(Buffer.from(redeemScriptHex, "hex"));
  return Buffer.concat([
    Buffer.from([0xa9]),  // OP_HASH160
    Buffer.from([0x14]),  // push 20 bytes
    scriptHash,
    Buffer.from([0x87]),  // OP_EQUAL
  ]).toString("hex");
}

// ── Claim scriptSig (relayer, after solver has filled the destination leg) ─
/**
 * Build the claim scriptSig.
 *
 * @param intentPayloadHex  Canonical intent JSON bytes as hex (from IntentSettlementResult.intentPayload)
 * @param secretHex         32-byte preimage as hex
 * @param redeemScriptHex   Redeem script hex
 */
export function buildIntentClaimScriptSig(
  intentPayloadHex: string,
  secretHex:        string,
  redeemScriptHex:  string,
  signatureHex?:    string,
): string {
  const signature = parseForkIdSignature(signatureHex);
  const intentPayload = Buffer.from(intentPayloadHex, "hex");
  const secret        = Buffer.from(secretHex, "hex");
  const redeemScript  = Buffer.from(redeemScriptHex, "hex");
  return Buffer.concat([
    pushData(signature),       // <signature>      → checked against fixed solver key
    pushData(intentPayload),   // <intentPayload>  → satisfies OP_SHA256 intentHash OP_EQUALVERIFY
    pushData(secret),          // <secret>         → satisfies OP_SHA256 secretHash OP_EQUALVERIFY
    Buffer.from([0x51]),       // OP_1             → truthy: OP_IF takes the IF branch
    pushData(redeemScript),    // <redeemScript>   → P2SH serialization
  ]).toString("hex");
}

// ── Refund scriptSig (user or relayer, after CLTV deadline) ──────────────
/**
 * Build the refund scriptSig.
 *
 * tx.nLockTime must be ≥ deadlineBlocks; input.nSequence ≠ 0xffffffff.
 */
export function buildIntentRefundScriptSig(redeemScriptHex: string, signatureHex?: string): string {
  const signature = parseForkIdSignature(signatureHex);
  const redeemScript = Buffer.from(redeemScriptHex, "hex");
  return Buffer.concat([
    pushData(signature),     // sender signature checked against fixed refund key
    Buffer.from([0x00]),     // OP_0  — falsy → takes ELSE branch
    pushData(redeemScript),  // <redeemScript> — P2SH serialization
  ]).toString("hex");
}

function parseForkIdSignature(signatureHex: string | undefined): Buffer {
  if (typeof signatureHex !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(signatureHex)) {
    throw new Error("Intent HTLC spend requires a DER SIGHASH_ALL|FORKID signature.");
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
    throw new Error("Intent HTLC signature must be DER-encoded SIGHASH_ALL|FORKID.");
  }
  return signature;
}

// ── OP_RETURN intent commitment (v3) ─────────────────────────────────────
/**
 * Build the v3 OP_RETURN payload that anchors the intent on the BSV blockchain.
 *
 * Format (pipe-separated UTF-8):
 *   ORAH|v3|<intentId16>|<tokenIn>→<tokenOut>|<amountInSat>|<minAmountOut>|<destChain>|
 *   <destAddr20…>|<deadline>|N:<nonce16>|H:<secretHash16>|I:<intentHash16>|A:<htlcAddr>
 */
export function buildIntentOpReturn(
  result:  IntentSettlementResult,
  intent:  IntentPayload,
): string {
  return [
    "ORAH",
    "v3",
    result.intentId.replace(/-/g, "").slice(0, 16),
    `${intent.tokenIn}\u2192${intent.tokenOut}`,
    intent.amountInSat.toString(),
    intent.minAmountOut,
    intent.destinationChain,
    intent.destinationAddress.slice(0, 20) + "\u2026",
    intent.deadlineTs.toString(),
    "N:" + result.nonce.slice(0, 16),
    "H:" + result.secretHash.slice(0, 16),
    "I:" + result.intentHash.slice(0, 16),
    "A:" + result.htlcAddress,
  ].join("|");
}

// ── Verification helpers ──────────────────────────────────────────────────

/** Verify that a provided secret matches the stored secretHash. */
export function verifyIntentSecret(secretHex: string, secretHashHex: string): boolean {
  try {
    return sha256(Buffer.from(secretHex, "hex")).toString("hex") === secretHashHex;
  } catch { return false; }
}

/** Verify that an intent payload produces the expected hash. */
export function verifyIntentPayload(intentPayloadHex: string, intentHashHex: string): boolean {
  try {
    return sha256(Buffer.from(intentPayloadHex, "hex")).toString("hex") === intentHashHex;
  } catch { return false; }
}

/** Minimum BSV block confirmations required before a large-value claim. */
export const INTENT_MIN_CONFIRMATIONS = 3;

/** Minimum satoshis for an intent settlement (well above BSV dust limit). */
export const INTENT_MIN_SAT = 2000;

/** Default deadline: current block + 288 (≈48 hours on BSV). */
export const INTENT_DEFAULT_LOCKTIME_BLOCKS = 288;
