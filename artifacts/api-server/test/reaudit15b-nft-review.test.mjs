/**
 * PR #92 review NFT01–NFT10 behavioural tests.
 * Pure-module behaviour + handler wiring assertions (no DB available).
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  PAID_NFT_DISABLED, paidNftBlockReason,
  verifiedOnChainRegistryBlockReason,
  isMockCollection, isMockNft, isMockBid, isMockActivity, isSeededMockListing,
} from "../src/lib/nftListingGuard.mjs";
import {
  confirmationCount, verifyEvmPaymentBinding, decimalToWei,
} from "../src/lib/evmPaymentBinding.mjs";
import {
  creatorProfileUpdateContext, creatorProfileContextError,
} from "../src/lib/creatorProfileContext.mjs";

const readSrc = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const SELLER = "0x2222222222222222222222222222222222222222";

test("NFT01/NFT05: paid mint/marketplace hard-disabled, no env re-enable", async () => {
  assert.equal(PAID_NFT_DISABLED, true);
  assert.match(paidNftBlockReason("mint"), /atomic.*verified on-chain/);
  const nft = await readSrc("../src/routes/nft.ts");
  const social = await readSrc("../src/routes/socialNft.ts");
  for (const kind of ["marketplace listing", "marketplace bidding", "marketplace purchase", "bid acceptance"]) {
    assert.match(nft, new RegExp(`sendPaidDisabled\\(res, "${kind}"\\)`), kind);
  }
  assert.match(social, /paidMintEnabled: false/);
  assert.match(social, /marketplaceEnabled: false/);
  // Paid post creation and paid mint both refuse with the code.
  assert.ok((social.match(/PAID_NFT_DISABLED/g) ?? []).length >= 2);
  // No env flag can re-enable paid settlement.
  assert.doesNotMatch(nft + social, /PAID_NFT_ENABLED|NFT_PAID.*process\.env/);
});

test("NFT02: idempotent recovery returns original result (mint/buy/accept)", async () => {
  const nft = await readSrc("../src/routes/nft.ts");
  const social = await readSrc("../src/routes/socialNft.ts");
  assert.match(social, /idempotent: true/);
  assert.match(social, /FROM post_mints[\s\S]*LOWER\(tx_hash\) = \$3/);
  assert.ok((nft.match(/idempotent: true/g) ?? []).length >= 2);
  assert.match(nft, /type = 'sale' AND nft_id = \$1/);
  // Recovery is signed (auth before lookup) in all three handlers.
  for (const src of [nft, social]) {
    assert.ok(src.indexOf("requireSocialMutationAuth") < src.indexOf("idempotent: true"));
  }
});

test("NFT04: paid trades refuse without verified on-chain registry", () => {
  const real = { chain: "ETH", contractAddress: SELLER, tokenId: "7" };
  assert.equal(verifiedOnChainRegistryBlockReason(real, { isVerified: true }), null);
  assert.match(verifiedOnChainRegistryBlockReason(real, { isVerified: false }), /verified on-chain registry/);
  assert.match(verifiedOnChainRegistryBlockReason({ ...real, contractAddress: null }, { isVerified: true }), /registry/);
  assert.match(verifiedOnChainRegistryBlockReason({ ...real, tokenId: "" }, { isVerified: true }), /registry/);
  assert.match(verifiedOnChainRegistryBlockReason({ ...real, chain: "BSV" }, { isVerified: true }), /registry/);
  assert.match(verifiedOnChainRegistryBlockReason(null, null), /registry/);
  // Social-post shaped row (no contract) can never verify.
  assert.match(verifiedOnChainRegistryBlockReason({ chain: "ETH", tokenId: "post-1" }, { isVerified: true }), /registry/);
});

test("NFT06: confirmation counting boundary is consistent", () => {
  assert.equal(confirmationCount(100, 100), 1);
  assert.equal(confirmationCount(105, 100), 6);
  assert.equal(confirmationCount(null, 100), null);
  const base = {
    tx: { from: "0x1111111111111111111111111111111111111111", to: SELLER,
          value: "0x" + decimalToWei("0.05").toString(16), chainId: "0x1" },
    receipt: { status: "0x1", blockNumber: "0x64" }, // block 100
    expectedFrom: "0x1111111111111111111111111111111111111111",
    expectedTo: SELLER, minValueWei: decimalToWei("0.05"),
    expectedChainId: 1, rpcChainId: 1, minConfirmations: 6,
  };
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 104 }).ok, false);
  assert.equal(verifyEvmPaymentBinding({ ...base, headBlock: 105 }).ok, true);
});

test("NFT07: creator delete is soft-delete only, third-party rows survive", async () => {
  const src = await readSrc("../src/routes/creatorCoins.ts");
  const handler = src.slice(src.indexOf('router.delete("/social/creators/:address"'));
  assert.doesNotMatch(handler, /DELETE FROM/);
  assert.match(handler, /UPDATE creator_profiles/);
  assert.match(handler, /username = NULL/);
  assert.match(handler, /SET status = 'deleted'/);
  assert.match(handler, /softDeleted: true/);
  // NFT07 rollback: listing/bid cancellation failures abort the
  // transaction — no swallowed errors before COMMIT.
  const cancelBlock = handler.slice(handler.indexOf("UPDATE nft_listings"), handler.indexOf("COMMIT"));
  assert.doesNotMatch(cancelBlock, /\.catch\(/);
  assert.match(handler, /ROLLBACK/);
  // Explicitly: no deletion of mints/holdings/coins anywhere in handler.
  for (const t of ["post_mints", "coin_holdings", "creator_coins", "social_posts", "creator_profiles WHERE"]) {
    assert.doesNotMatch(handler, new RegExp(`DELETE FROM ${t}`), t);
  }
});

test("NFT08: no fake inscription claims in UI or API metadata", async () => {
  const social = await readSrc("../src/routes/socialNft.ts");
  assert.match(social, /delete row\.inscription_id/);
  assert.doesNotMatch(social, /res\.json\(\{[^}]*inscriptionId/);
  const creator = await readSrc("../src/routes/creatorCoins.ts");
  assert.match(creator, /inscription_id, \.\.\.rest/);
});

test("NFT09: image challenge binds hash+length, raw fields refused", () => {
  const ctx = creatorProfileUpdateContext({ avatar_url: "data:image/png;base64,AAAA", bio: "hi" });
  assert.equal(creatorProfileContextError(ctx), null);
  assert.match(ctx.avatar_url.sha256, /^[0-9a-f]{64}$/);
  assert.equal(ctx.avatar_url.length, 26);
  // Raw values, missing keys, unknown keys, bad hash/length all refuse.
  assert.match(creatorProfileContextError({ ...ctx, avatar_url: "data:image/png;base64,AAAA" }), /must be "absent", null, or/);
  const { bio, ...missing } = ctx;
  assert.match(creatorProfileContextError(missing), /context\.bio is required/);
  assert.match(creatorProfileContextError({ ...ctx, evil: "absent" }), /unknown context field/);
  assert.match(creatorProfileContextError({ ...ctx, bio: { sha256: "zz", length: 2 } }), /sha256/);
  assert.match(creatorProfileContextError({ ...ctx, bio: { sha256: "a".repeat(64), length: 0 } }), /length/);
  assert.match(creatorProfileContextError({ ...ctx, bio: { sha256: "a".repeat(64), length: 13 * 1024 * 1024 } }), /length/);
  assert.match(creatorProfileContextError(null), /context object required/);
});

test("NFT10: mock filtering predicates cover every listing shape", async () => {
  assert.equal(isMockCollection({ id: "col-bayc" }), true);
  assert.equal(isMockCollection({ id: "real-col" }), false);
  assert.equal(isMockNft({ id: "nft-col-bayc-0", collectionId: "x", owner: SELLER }), true);
  assert.equal(isMockNft({ id: "n1", collectionId: "col-punk", owner: SELLER }), true);
  assert.equal(isMockNft({ id: "n1", collectionId: "real", owner: "0x0000000000000000000000000000000000000001" }), true);
  assert.equal(isMockNft({ id: "n1", collectionId: "real", owner: SELLER }), false);
  assert.equal(isMockBid({ nftId: "nft-col-x-1", collectionId: "real", bidder: SELLER }), true);
  assert.equal(isMockActivity({ nftId: "n1", collectionId: "social-posts" }), true);
  assert.equal(isMockActivity({ nftId: "n1", collectionId: "real", fromAddress: SELLER }), false);
  assert.equal(isSeededMockListing({ id: "lst-nft-col-bayc-0" }), true);
  // Every GET handler in nft.ts applies a mock filter.
  const src = await readSrc("../src/routes/nft.ts");
  for (const fn of ["isMockCollection", "isMockNft", "isMockBid", "isMockActivity", "isSeededMockListing"]) {
    assert.ok((src.match(new RegExp(fn, "g")) ?? []).length >= 3, fn);
  }
  // NFT10 asset integrity: browse endpoints verify an actual nfts row
  // exists instead of assuming delivery is possible.
  assert.doesNotMatch(src, /listingDeliveryBlockReason\(r, true\)/);
  assert.match(src, /existingNftIds/);
  assert.match(src, /inArray\(nftsTable\.id/);
});

test("NFT02: unrecorded-payment refund procedure is documented", async () => {
  const doc = await readFile(new URL("../../../docs/nft-paid-payment-recovery.md", import.meta.url), "utf8");
  assert.match(doc, /Unrecorded payment/);
  assert.match(doc, /refund tx/);
  assert.match(doc, /Never ask for seed phrases/);
  assert.match(doc, /do not credit internal/);
});
