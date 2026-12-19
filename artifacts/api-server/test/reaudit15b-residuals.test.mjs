import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  decimalToWei, verifyEvmPaymentBinding, chainIdForChain,
  PAYMENT_TX_MAX_AGE_SECONDS,
} from "../src/lib/evmPaymentBinding.mjs";
import {
  listingDeliveryBlockReason, nftTradeBlockReason,
  isSeededMockListing, isPlaceholderSeller,
} from "../src/lib/nftListingGuard.mjs";
import {
  creatorProfileFieldsError, creatorProfileUpdateContext,
  creatorProfileDeleteContext,
} from "../src/lib/creatorProfileContext.mjs";

const nodeRequire = createRequire(import.meta.url);
const compile = (s) => ts.transpileModule(s, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;
async function loadTs(relPath, stubs = {}) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports, Buffer, URL, console, process: { env: {} },
    setInterval, clearInterval, setTimeout, clearTimeout, AbortSignal,
    require(name) {
      if (name in stubs) return stubs[name];
      if (name.startsWith("node:") || name.startsWith("@noble/")) return nodeRequire(name);
      throw new Error(`unexpected require ${name}`);
    },
  });
  return exports;
}
const readSrc = (rel) => readFile(new URL(rel, import.meta.url), "utf8");

const BUYER = "0x1111111111111111111111111111111111111111";
const SELLER = "0x2222222222222222222222222222222222222222";

/* ── B3 payment freshness / chainId / binding ────────────────────────── */
test("B3: fresh chain-bound payment verifies; stale/wrong-chain/wrong-party refuse", () => {
  const now = 1_800_000_000;
  const tx = {
    from: BUYER, to: SELLER,
    value: "0x" + decimalToWei("0.05").toString(16),
    chainId: "0x2105", // 8453 BASE
  };
  const base = {
    tx, receipt: { status: "0x1", blockNumber: "0x64" }, headBlock: 101,
    expectedFrom: BUYER, expectedTo: SELLER, minValueWei: decimalToWei("0.05"),
    expectedChainId: chainIdForChain("BASE"), rpcChainId: 8453,
    txBlockTimestamp: now - 600, headBlockTimestamp: now,
    maxAgeSeconds: PAYMENT_TX_MAX_AGE_SECONDS,
  };
  assert.equal(chainIdForChain("BASE"), 8453);
  assert.equal(chainIdForChain("BSV"), null);
  assert.equal(verifyEvmPaymentBinding(base).ok, true);
  // Bearer-voucher replay: an old transfer must not pay for a new purchase.
  const stale = verifyEvmPaymentBinding({ ...base, txBlockTimestamp: now - PAYMENT_TX_MAX_AGE_SECONDS - 1 });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /too old/);
  // RPC on the wrong chain, and tx naming another chain.
  assert.equal(verifyEvmPaymentBinding({ ...base, rpcChainId: 1 }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, rpcChainId: null }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, chainId: "0x1" } }).ok, false);
  // Freshness cannot be established -> fail closed.
  assert.equal(verifyEvmPaymentBinding({ ...base, txBlockTimestamp: null }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlockTimestamp: null }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, txBlockTimestamp: now + 3600 }).ok, false);
  // Buyer/seller/amount binding still enforced.
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, from: SELLER } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, tx: { ...tx, to: BUYER } }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, minValueWei: decimalToWei("0.06") }).ok, false);
});

test("B3: verifier fetches eth_chainId + block timestamps, single-use claim kept", async () => {
  const verify = await readSrc("../src/lib/evmPaymentVerify.ts");
  assert.match(verify, /eth_chainId/);
  assert.match(verify, /eth_getBlockByNumber/);
  assert.match(verify, /PAYMENT_TX_MAX_AGE_SECONDS/);
  assert.match(verify, /expectedChainId: chainIdForChain\(chain\)/);
  const nft = await readSrc("../src/routes/nft.ts");
  assert.match(nft, /claimPaymentTx\(client as any, tx_hash, "nft-buy"\)/);
  const social = await readSrc("../src/routes/socialNft.ts");
  assert.match(social, /claimPaymentTx\(client as any, tx_hash, "social-mint"\)/);
});

/* ── B2 seeded / social-post listings ────────────────────────────────── */
test("B2: seeded mock and social-post listings are undeliverable", () => {
  const seeded = {
    id: "lst-nft-col-bayc-0", nftId: "nft-col-bayc-0",
    collectionId: "col-bayc", seller: "0x0000000000000000000000000000000000000001",
  };
  assert.equal(isSeededMockListing(seeded), true);
  assert.equal(isPlaceholderSeller(seeded.seller), true);
  assert.match(listingDeliveryBlockReason(seeded, true), /seeded demo/);
  // Even with a real-looking seller, the seeded ids block it.
  assert.match(
    listingDeliveryBlockReason({ ...seeded, seller: SELLER }, true), /seeded demo/);
  const post = { id: "l1", nftId: "post-1", collectionId: "social-posts", seller: SELLER };
  assert.match(listingDeliveryBlockReason(post, false), /Social-post listings are disabled/);
  // No NFT row = no delivery, whatever the collection claims.
  assert.match(
    listingDeliveryBlockReason({ id: "l2", nftId: "x", collectionId: "real", seller: SELLER }, false),
    /no NFT record to transfer/);
  // A real listing with an NFT row is deliverable.
  assert.equal(
    listingDeliveryBlockReason({ id: "l3", nftId: "nft-real", collectionId: "real", seller: SELLER }, true),
    null);
  assert.match(nftTradeBlockReason({ nftId: "post-1", collectionId: "social-posts" }), /disabled/);
  assert.match(nftTradeBlockReason({ nftId: "nft-col-punk-1", collectionId: "col-punk" }), /seeded demo/);
  assert.equal(nftTradeBlockReason({ nftId: "nft-real", collectionId: "real", owner: SELLER }), null);
});

test("B2: handlers purge/refuse undeliverable, one active listing, delivery-bound buy", async () => {
  const src = await readSrc("../src/routes/nft.ts");
  // Seeding no longer creates mock listings.
  assert.doesNotMatch(src, /mockListings/);
  assert.match(src, /purgeUndeliverableListings/);
  assert.match(src, /collection_id = 'social-posts'/);
  // Create/bid/buy/accept all consult the guard.
  assert.ok((src.match(/UNDELIVERABLE_LISTING/g) ?? []).length >= 6);
  assert.match(src, /listingDeliveryBlockReason\(listing, !!buyNft\)/);
  // Duplicate active listing refused under the NFT row lock.
  assert.match(src, /SELECT owner, collection_id FROM nfts WHERE id = \$1 FOR UPDATE/);
  assert.match(src, /already has an active listing/);
  // Buy no longer records a paid sale without an ownership transfer.
  assert.doesNotMatch(src, /records the sale without rewriting/);
  assert.match(src, /no NFT record to transfer; sale refused/);
  // Single-sale CAS retained.
  assert.match(src, /UPDATE nft_listings SET status = 'sold' WHERE id = \$1 AND status = 'active'/);
});

/* ── B4 creator profile field binding ────────────────────────────────── */
test("B4: profile context distinguishes absent / clear / value per field", () => {
  const a = creatorProfileUpdateContext({ username: "alice", bio: "" });
  assert.equal(a.bio, null); // explicit clear
  assert.equal(a.website, "absent"); // leave alone
  assert.equal(a.username.length, 5);
  assert.match(a.username.sha256, /^[0-9a-f]{64}$/);
  // Any field change changes the context; identical fields match exactly.
  assert.deepEqual(creatorProfileUpdateContext({ username: "alice", bio: "" }), a);
  assert.notDeepEqual(creatorProfileUpdateContext({ username: "mallory", bio: "" }), a);
  assert.notDeepEqual(creatorProfileUpdateContext({ username: "alice" }), a); // bio absent != clear
  assert.notDeepEqual(
    creatorProfileUpdateContext({ username: "alice", bio: "", avatar_url: "https://x/y.png" }), a);
  assert.deepEqual(creatorProfileDeleteContext("DELETE"), { confirm: "DELETE" });
  assert.equal(creatorProfileFieldsError({ username: "ok", bio: null }), null);
  assert.match(creatorProfileFieldsError({ username: 42 }), /must be a string or null/);
  assert.match(creatorProfileFieldsError(null), /fields object required/);
  assert.match(creatorProfileFieldsError([]), /fields object required/);
});

test("B4: signed profile challenge cannot be replayed with different fields", async () => {
  const bounded = await loadTs("../src/lib/boundedMap.ts");
  const auth = await loadTs("../src/lib/walletAuth.ts", {
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false } },
    "./boundedMap.js": bounded,
  });
  const account = privateKeyToAccount(generatePrivateKey());
  const fields = { username: "alice", bio: "hi", website: "https://alice.example" };
  const challenge = auth.issueCreatorProfileChallenge({
    walletAddress: account.address, action: "update",
    context: creatorProfileUpdateContext(fields),
  });
  const signature = await account.signMessage({ message: challenge.message });
  // Same signature, swapped fields -> refused, and nonce not consumed by
  // the failed attempt is not required: a fresh challenge is the remedy.
  assert.throws(() => auth.verifyCreatorProfileSignature({
    walletAddress: account.address, nonce: challenge.nonce, signature, action: "update",
    context: creatorProfileUpdateContext({ ...fields, username: "mallory" }),
  }), /context mismatch/);
  assert.doesNotThrow(() => auth.verifyCreatorProfileSignature({
    walletAddress: account.address, nonce: challenge.nonce, signature, action: "update",
    context: creatorProfileUpdateContext(fields),
  }));
  assert.throws(() => auth.verifyCreatorProfileSignature({
    walletAddress: account.address, nonce: challenge.nonce, signature, action: "update",
    context: creatorProfileUpdateContext(fields),
  }), /expired or not found/);
});

test("B4: challenge endpoint requires fields; update recomputes from body", async () => {
  const src = await readSrc("../src/routes/creatorCoins.ts");
  assert.match(src, /creatorProfileFieldsError\(\(req\.body as any\)\?\.fields\)/);
  assert.match(src, /context: creatorProfileUpdateContext\(\(req\.body as any\)\.fields\)/);
  assert.match(src, /creatorProfileUpdateContext\(body\)/);
  assert.match(src, /creatorProfileDeleteContext\(confirm\)/);
});

/* ── ChatGPT audit extras F04/F05/F11/F12 + disable flag + confirmations ── */
test("extras: payment requires >1 confirmation per chain, fail-closed", async () => {
  const { requiredConfirmationsForChain } = await import("../src/lib/evmPaymentBinding.mjs");
  assert.equal(requiredConfirmationsForChain("ETH"), 6);
  assert.equal(requiredConfirmationsForChain("BASE"), 12);
  assert.equal(requiredConfirmationsForChain("BSV"), null);
  const now = 1_800_000_000;
  const base = {
    tx: { from: BUYER, to: SELLER, value: "0x" + decimalToWei("0.05").toString(16), chainId: "0x1" },
    receipt: { status: "0x1", blockNumber: "0x64" },
    expectedFrom: BUYER, expectedTo: SELLER, minValueWei: decimalToWei("0.05"),
    expectedChainId: 1, rpcChainId: 1,
    txBlockTimestamp: now - 300, headBlockTimestamp: now, maxAgeSeconds: 3600,
    minConfirmations: requiredConfirmationsForChain("ETH"),
  };
  // 1 confirmation (head = tx block + 1) must refuse now.
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 101 }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 105 }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 106 }).ok, true);
  const verify = await readSrc("../src/lib/evmPaymentVerify.ts");
  assert.match(verify, /requiredConfirmationsForChain\(chain\)/);
  assert.doesNotMatch(verify, /minConfirmations: 1/);
});

test("extras: NFT disable flag covers social mint; no fake inscription; no mock seeding", async () => {
  const social = await readSrc("../src/routes/socialNft.ts");
  assert.match(social, /\/social\/mint-status/);
  const mint = social.slice(social.indexOf('"/social/posts/:id/mint"'));
  assert.match(mint, /NFT_ENABLED === "false"/);
  assert.match(mint, /503/);
  // Fake inscription id generation is gone; stored as null.
  assert.doesNotMatch(social, /replace\(\/-\/g, ""\)\}i0/);
  assert.match(social, /const inscriptionId = null;/);
  const nft = await readSrc("../src/routes/nft.ts");
  assert.doesNotMatch(nft, /MOCK_COLLECTIONS|mockNftsForCollection|mockActivity/);
  assert.doesNotMatch(nft, /insert\(nftCollectionsTable\)|insert\(nftsTable\)/);
});
