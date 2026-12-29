import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
secp.hashes.hmacSha256 = (key, ...msgs) => hmac(sha256, key, secp.etc.concatBytes(...msgs));
import { AdminWalletChallengeStore } from "../src/lib/adminWalletChallengeStore.ts";
import { isValidPasskeyCredentialId } from "../src/lib/passkeyChallengeBinding.ts";
import {
  isAllowedHandCashAuthUrl,
  normalizeHandCashHandle,
  sanitizeHandCashBalances,
  sanitizeHandCashProfile,
  sanitizeHandCashResolve,
} from "../src/lib/handcashValidation.ts";

// Bundle the real walletAuth module (relative .js imports do not resolve
// under bare type-stripping).
const bundle = await build({
  entryPoints: [new URL("../src/lib/walletAuth.ts", import.meta.url).pathname],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
});
const walletAuth = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(buf) {
  let n = buf.length ? BigInt("0x" + buf.toString("hex")) : 0n;
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (let i = 0; i < buf.length && buf[i] === 0; i++) s = "1" + s;
  return s;
}
function bsvAddressFromPriv(privHex) {
  const pub = secp.getPublicKey(Buffer.from(privHex, "hex"), true);
  const hash160 = createHash("ripemd160")
    .update(createHash("sha256").update(pub).digest()).digest();
  const versioned = Buffer.concat([Buffer.from([0]), hash160]);
  const checksum = createHash("sha256")
    .update(createHash("sha256").update(versioned).digest()).digest().subarray(0, 4);
  return base58Encode(Buffer.concat([versioned, checksum]));
}
function bitcoinMessageHash(message) {
  const msg = Buffer.from(message, "utf8");
  const preimage = Buffer.concat([
    Buffer.from("\x18Bitcoin Signed Message:\n", "utf8"),
    Buffer.from([msg.length]),
    msg,
  ]);
  return createHash("sha256").update(createHash("sha256").update(preimage).digest()).digest();
}
async function bsvSignature(privHex, message) {
  const recovered = await secp.sign(
    bitcoinMessageHash(message), Buffer.from(privHex, "hex"),
    { prehash: false, format: "recovered" },
  );
  const compact = Buffer.concat([
    Buffer.from([31 + recovered[0]]),
    Buffer.from(recovered.subarray(1)),
  ]);
  return compact.toString("base64");
}

test("WAL01 EVM recovery rejects non-hex, bad v, high-s and zero scalars", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const message = "Authorize OrahDEX test";
  const signature = await account.signMessage({ message });
  assert.equal(walletAuth.recoverEthAddress(message, signature), account.address.toLowerCase());
  const raw = signature.slice(2);
  assert.throws(() => walletAuth.recoverEthAddress(message, "0x" + "zz" + raw.slice(2)), /Invalid signature/);
  assert.throws(() => walletAuth.recoverEthAddress(message, "0x" + raw.slice(0, 128) + "1d"), /recovery/);
  const n = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
  const s = BigInt("0x" + raw.slice(64, 128));
  const highS = (n - s).toString(16).padStart(64, "0");
  const flippedV = raw.slice(128) === "1b" ? "1c" : "1b";
  assert.throws(
    () => walletAuth.recoverEthAddress(message, "0x" + raw.slice(0, 64) + highS + flippedV),
    /scalar/,
  );
  assert.throws(
    () => walletAuth.recoverEthAddress(message, "0x" + "00".repeat(32) + raw.slice(64)),
    /scalar/,
  );
});

test("WAL02 BSV verification rejects bad header and non-canonical base64", async () => {
  const priv = "01".padStart(64, "0");
  const address = bsvAddressFromPriv(priv);
  const message = "Authorize OrahDEX BSV test";
  const signature = await bsvSignature(priv, message);
  assert.doesNotThrow(() => walletAuth.verifyBsvMessageSignature(address, message, signature));
  const bytes = Buffer.from(signature, "base64");
  for (const header of [0, 26, 35, 255]) {
    const bad = Buffer.from(bytes); bad[0] = header;
    assert.throws(
      () => walletAuth.verifyBsvMessageSignature(address, message, bad.toString("base64")),
      /header/,
    );
  }
  assert.throws(
    () => walletAuth.verifyBsvMessageSignature(address, message, signature.replace(/=$/, "")),
    /format/,
  );
  assert.throws(
    () => walletAuth.verifyBsvMessageSignature(address, message, " " + signature),
    /format/,
  );
});

test("WAL03/WAL04 Solana canonical signatures, small-order keys, dispatch", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const pubBytes = Buffer.from(jwk.x, "base64url");
  const address = base58Encode(pubBytes);
  const message = "Authorize OrahDEX Solana test";
  const signature = cryptoSign(null, Buffer.from(message), privateKey);
  assert.doesNotThrow(() =>
    walletAuth.verifySolanaSignature(address, message, signature.toString("base64")));
  assert.doesNotThrow(() =>
    walletAuth.verifyWalletMessageSignature(address, message, signature.toString("hex")));
  assert.throws(
    () => walletAuth.verifySolanaSignature(address, message, signature.toString("base64").replace(/==$/, "")),
    /length/,
  );
  // Identity point (small order) must never verify.
  const identity = base58Encode(Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]));
  assert.throws(
    () => walletAuth.verifySolanaSignature(identity, message, signature.toString("base64")),
    /public key/,
  );
  // 32 leading zero bytes decode to 32 bytes (point validation), not a
  // length error from the old base58 leading-zero bug.
  assert.throws(
    () => walletAuth.verifySolanaSignature("1".repeat(32), message, signature.toString("base64")),
    /public key/,
  );
  // A BSV-shaped string with a bad checksum is not dispatched to BSV.
  assert.equal(walletAuth.isValidBsvBase58Check("1" + "A".repeat(33)), false);
});

test("WAL05 challenge fields cannot inject signing-prompt lines", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  assert.throws(
    () => walletAuth.issueExchangeChallenge({
      walletAddress: account.address, assetIn: "ETH", assetOut: "APE",
      amountIn: "1\nRecipient: attacker",
    }),
    /amountIn is invalid/,
  );
  assert.throws(
    () => walletAuth.issueWithdrawChallenge(account.address, {
      account: account.address, asset: "ETH", amount: "1", network: "ETH",
      recipient: "0xabc\nAmount: 1000",
    }),
    /recipient is invalid/,
  );
  assert.throws(
    () => walletAuth.issueStakeChallenge({
      walletAddress: account.address, coin: "APE", amount: "1", lockDays: 0,
    }),
    /lockDays is invalid/,
  );
});

test("WAL06 stake signature binds the amount", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const challenge = walletAuth.issueStakeChallenge({
    walletAddress: account.address, coin: "APE", amount: "10", lockDays: 30,
  });
  const signature = await account.signMessage({ message: challenge.message });
  assert.throws(() => walletAuth.verifyStakeSignature({
    walletAddress: account.address, nonce: challenge.nonce, signature,
    coin: "APE", amount: "1000", lockDays: 30,
  }), /amount mismatch/);
  assert.doesNotThrow(() => walletAuth.verifyStakeSignature({
    walletAddress: account.address, nonce: challenge.nonce, signature,
    coin: "APE", amount: "10.0", lockDays: 30,
  }));
});

test("WAL07 consumed order nonces prune, dedupe and bound retention", () => {
  const wallet = "0x" + "ab".repeat(20);
  const past = Math.floor(Date.now() / 1000) - 60;
  walletAuth.recordConsumedOrderNonce(wallet, "expired-nonce", past);
  assert.equal(walletAuth.isOrderNonceConsumed(wallet, "expired-nonce"), false);
  const future = Math.floor(Date.now() / 1000) + 3600;
  walletAuth.recordConsumedOrderNonce(wallet, "live-nonce", future);
  walletAuth.recordConsumedOrderNonce(wallet, "live-nonce", future);
  assert.equal(walletAuth.isOrderNonceConsumed(wallet, "live-nonce"), true);
  walletAuth.recordConsumedOrderNonce(wallet, "nan-nonce", Number.NaN);
  assert.equal(walletAuth.isOrderNonceConsumed(wallet, "nan-nonce"), false);
});

test("WAL08 social context canonical form is strict and bounded", () => {
  assert.equal(
    walletAuth.canonicalSocialContext({ b: 1, a: [true, null, "x"] }),
    '{"a":[true,null,"x"],"b":1}',
  );
  assert.throws(() => walletAuth.canonicalSocialContext({ a: undefined }), /invalid/);
  assert.throws(() => walletAuth.canonicalSocialContext({ a: Number.NaN }), /invalid/);
  assert.throws(() => walletAuth.canonicalSocialContext({ a: 10n }), /invalid/);
  const circular = {}; circular.self = circular;
  assert.throws(() => walletAuth.canonicalSocialContext(circular), /invalid/);
  assert.throws(
    () => walletAuth.canonicalSocialContext({ a: "x".repeat(20_000) }),
    /too large/,
  );
});

test("AUTH-R10 admin wallet challenges are IP-bound", () => {
  const store = new AdminWalletChallengeStore();
  const wallet = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
  store.issue(wallet, "nonce-1", "message", Date.now() + 60_000, "203.0.113.7");
  assert.equal(store.forWallet(wallet, "198.51.100.9").length, 0);
  assert.equal(store.forWallet(wallet, "203.0.113.7").length, 1);
});

test("PK-R05 credential IDs are base64url only", () => {
  assert.equal(isValidPasskeyCredentialId("AbC_123-xyzABC_123-xyz"), true);
  assert.equal(isValidPasskeyCredentialId("pk_reg:victim"), false);
  assert.equal(isValidPasskeyCredentialId("short"), false);
  assert.equal(isValidPasskeyCredentialId("has space in the id value"), false);
});

test("HC-R04/R05/R06 provider payloads are sanitized, never fabricated", () => {
  assert.deepEqual(
    sanitizeHandCashProfile({
      handle: " alice ", displayName: { evil: true },
      avatarUrl: "javascript:alert(1)", paymail: undefined, extra: "drop",
    }),
    { handle: "alice", displayName: "alice", avatarUrl: null, paymail: null },
  );
  assert.equal(sanitizeHandCashProfile({ handle: "bad handle!" }), null);
  assert.equal(
    sanitizeHandCashResolve("alice", { handle: "bob", receivingAddress: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa" }),
    null,
  );
  const resolved = sanitizeHandCashResolve("alice", {
    handle: "Alice", receivingAddress: "not-an-address", paymail: "alice@handcash.io",
  });
  assert.equal(resolved.address, null);
  assert.equal(resolved.paymail, "alice@handcash.io");
  assert.equal(sanitizeHandCashBalances([{ currencyCode: "BSV", spendableBalance: 1, secret: 1 }]).bsv, 1);
  assert.equal(sanitizeHandCashBalances([{ currencyCode: "BSV", spendableBalance: -1 }]), null);
  assert.equal(normalizeHandCashHandle("$alice"), "alice");
  assert.equal(normalizeHandCashHandle("../alice"), null);
  assert.equal(isAllowedHandCashAuthUrl("https://app.handcash.io/#/authorizeApp?appId=x"), true);
  assert.equal(isAllowedHandCashAuthUrl("https://handcash.io.evil.example/"), false);
  assert.equal(isAllowedHandCashAuthUrl("http://app.handcash.io/"), false);
});

test("AUTH/PK/HC route guards are wired (source contract)", async () => {
  const index = await readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8");
  const admin = await readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8");
  const app = await readFile(new URL("../../bsv-dex/src/App.tsx", import.meta.url), "utf8");
  assert.match(index, /MAX_CONNECT_SESSIONS/);
  assert.match(index, /recordPasskeyRegistrationSignCount\(credentialId, registered/);
  assert.match(index, /one live transfer code per credential/);
  assert.match(admin, /MAX_TOTP_CHALLENGE_ATTEMPTS/);
  assert.match(admin, /challenge\.clientIp !== getClientIp\(req\)/);
  assert.match(app, /orahdex-handcash-pending/);
  // keccak import is exercised by the EVM fixture path above via viem;
  // reference it so bundlers do not tree-shake the assertion helpers.
  assert.equal(keccak_256(new Uint8Array()).length, 32);
});
