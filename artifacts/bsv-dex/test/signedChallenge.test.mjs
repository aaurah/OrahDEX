/**
 * Behavioural tests for Tranche 3A signed-challenge wiring.
 * Run: node --test artifacts/bsv-dex/test/signedChallenge.test.mjs
 * (Node >= 22 strips types from the imported .ts module.)
 *
 * The context expectations below mirror the backend recomputation in
 * routes/socialNft.ts, routes/creatorCoins.ts, routes/liquidity.ts and
 * lib/socialPostValidation.mjs — if the backend context shape changes,
 * these tests must change with it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  isEvmAddress, assertEvmActor, unsupportedWalletMessage,
  buildFollowContext, buildLikeContext, buildCommentContext,
  buildFollowOfficialContext, buildPostContext, sha256Hex,
  normalizeTradeAmount, buildTradeChallengeBody,
  liquidityPoolId, buildLiquidityAddChallengeBody, buildLiquidityAddBody,
  signSocialMutation, signCreatorProfileAction, signCreatorTrade,
  signLiquidityAdd,
} from "../src/lib/signedChallenge.ts";

const ADDR = "0xAbC0000000000000000000000000000000000001";
const OTHER = "0x00000000000000000000000000000000000000B2";
const BSV_ADDR = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";

function fakeDeps({ ok = true, challenge = { nonce: "n-1", message: "sign me" }, signImpl } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok, json: async () => challenge };
  };
  const sign = signImpl ?? (async (address, message) => {
    calls.push({ sign: { address, message } });
    return "0xsig";
  });
  return { deps: { apiBase: "https://example.test/api", fetchFn, sign }, calls };
}

test("EVM gate fails closed for non-EVM / custodial-style actors", () => {
  assert.equal(isEvmAddress(ADDR), true);
  assert.equal(isEvmAddress(BSV_ADDR), false);
  assert.equal(isEvmAddress(null), false);
  assert.throws(
    () => assertEvmActor(BSV_ADDR, "Following"),
    (e) => e.code === "UNSUPPORTED_WALLET_FORMAT" && /signed EVM/.test(e.message),
  );
  assert.match(unsupportedWalletMessage("Posting"), /Non-EVM and custodial/);
});

test("sha256Hex matches node:crypto (backend digest)", () => {
  for (const s of ["", "hello", "x".repeat(5000), "data:image/png;base64,iVBORw0KGgo=", "héllo 🌐"]) {
    assert.equal(sha256Hex(s), createHash("sha256").update(s).digest("hex"), JSON.stringify(s.slice(0, 20)));
  }
});

test("social contexts mirror backend recomputation", () => {
  assert.deepEqual(buildFollowContext(ADDR, OTHER), {
    follower: ADDR.toLowerCase(), following: OTHER.toLowerCase(),
  });
  assert.deepEqual(buildLikeContext("post-1"), { postId: "post-1" });
  assert.deepEqual(buildCommentContext({ postId: "post-1", content: "hi" }), {
    postId: "post-1", content: "hi", display_name: null,
  });
  assert.deepEqual(
    buildCommentContext({ postId: "post-1", content: "hi", display_name: "  Parm " }),
    { postId: "post-1", content: "hi", display_name: "Parm" },
  );
  assert.deepEqual(buildFollowOfficialContext(` ${ADDR} `), {
    address: ADDR.toLowerCase(),
  });
});

test("post context binds every stored field with backend normalization", () => {
  const image = "data:image/png;base64,iVBORw0KGgo=";
  const ctx = buildPostContext({
    creator: ADDR, title: "T", description: "desc", image_url: ` ${image} `,
    mint_price: 0.001, mint_currency: "BSV", category: "art",
    max_supply: null, tags: null, chain: "BSV",
  });
  assert.deepEqual(ctx, {
    creator: ADDR.toLowerCase(),
    creator_name: null,
    title: "T",
    description_sha256: createHash("sha256").update("desc").digest("hex"),
    description_length: 4,
    image_url_sha256: createHash("sha256").update(image).digest("hex"),
    image_url_length: image.length,
    mint_price: "0.001",
    mint_currency: "BSV",
    chain: "BSV",
    max_supply: null,
    category: "art",
    tags: null,
  });
  // Defaults + unsupported chain collapse exactly like the backend.
  const dflt = buildPostContext({ creator: ADDR, title: "T", chain: "doge" });
  assert.equal(dflt.chain, "BSV");
  assert.equal(dflt.mint_currency, "BSV");
  assert.equal(dflt.category, "art");
  assert.equal(dflt.mint_price, "0");
  assert.equal(dflt.image_url_sha256, null);
  assert.equal(dflt.image_url_length, 0);
  assert.equal(dflt.description_length, 0);
  // Supported chain uppercases; tags stringify.
  const eth = buildPostContext({ creator: ADDR, title: "T", chain: "eth", tags: ["a", 1] });
  assert.equal(eth.chain, "ETH");
  assert.deepEqual(eth.tags, ["a", "1"]);
});

test("trade challenge amount is the canonical string the handler derives", () => {
  assert.equal(normalizeTradeAmount("0.010"), "0.01");
  assert.equal(normalizeTradeAmount(1000000), "1000000");
  assert.deepEqual(
    buildTradeChallengeBody({
      walletAddress: ADDR, creator: OTHER, side: "buy", amount: "0.010", asset: "bsv",
    }),
    { walletAddress: ADDR, creator: OTHER, side: "buy", amount: "0.01", asset: "BSV" },
  );
});

test("liquidity add preserves ordered assetA/assetB, poolId sorted", () => {
  assert.equal(liquidityPoolId("USDT", "BTC"), "BTC-USDT");
  const params = {
    walletAddress: ADDR, assetA: "usdt", assetB: "BTC",
    amountA: "100.00", amountB: "0.0010",
  };
  const challenge = buildLiquidityAddChallengeBody(params);
  assert.deepEqual(challenge, {
    walletAddress: ADDR, action: "add", poolId: "BTC-USDT",
    assetA: "USDT", assetB: "BTC", amountA: "100.00", amountB: "0.0010",
  });
  // Mutation body carries identical order + amount strings + the signature.
  const body = buildLiquidityAddBody(params, { nonce: "n", signature: "0xs" });
  assert.deepEqual(body, {
    walletAddress: ADDR, assetA: "USDT", assetB: "BTC",
    amountA: "100.00", amountB: "0.0010", nonce: "n", signature: "0xs",
  });
  // Swapped order is a different signed intent (amounts stay with assets).
  const swapped = buildLiquidityAddChallengeBody({ ...params, assetA: "BTC", assetB: "USDT", amountA: "0.0010", amountB: "100.00" });
  assert.equal(swapped.poolId, challenge.poolId);
  assert.notDeepEqual(swapped, challenge);
});

test("signSocialMutation posts challenge then signs its message", async () => {
  const { deps, calls } = fakeDeps();
  const signed = await signSocialMutation(deps, {
    address: ADDR, action: "follow",
    context: buildFollowContext(ADDR, OTHER), actionLabel: "Following",
  });
  assert.deepEqual(signed, { nonce: "n-1", signature: "0xsig" });
  assert.equal(calls[0].url, "https://example.test/api/social/challenge");
  assert.deepEqual(calls[0].body, {
    address: ADDR, action: "follow",
    context: { follower: ADDR.toLowerCase(), following: OTHER.toLowerCase() },
  });
  assert.deepEqual(calls[1].sign, { address: ADDR, message: "sign me" });
});

test("non-EVM actor never reaches the network", async () => {
  const { deps, calls } = fakeDeps();
  await assert.rejects(
    signSocialMutation(deps, {
      address: BSV_ADDR, action: "like",
      context: buildLikeContext("post-1"), actionLabel: "Liking a post",
    }),
    (e) => e.code === "UNSUPPORTED_WALLET_FORMAT",
  );
  await assert.rejects(
    signCreatorTrade(deps, {
      walletAddress: BSV_ADDR, creator: OTHER, side: "buy", amount: "0.01", asset: "BSV",
    }),
    (e) => e.code === "UNSUPPORTED_WALLET_FORMAT",
  );
  await assert.rejects(
    signLiquidityAdd(deps, {
      walletAddress: BSV_ADDR, assetA: "BTC", assetB: "USDT", amountA: "1", amountB: "2",
    }),
    (e) => e.code === "UNSUPPORTED_WALLET_FORMAT",
  );
  assert.equal(calls.length, 0);
});

test("creator profile / trade / liquidity hit their challenge endpoints", async () => {
  const a = fakeDeps();
  await signCreatorProfileAction(a.deps, { address: ADDR, action: "delete", actionLabel: "Deleting your profile" });
  assert.equal(a.calls[0].url, `https://example.test/api/social/creators/${ADDR}/challenge`);
  assert.deepEqual(a.calls[0].body, { action: "delete", confirm: null });

  const b = fakeDeps();
  await signCreatorTrade(b.deps, {
    walletAddress: ADDR, creator: OTHER, side: "sell", amount: "1000.0", asset: "bsv",
  });
  assert.equal(b.calls[0].url, "https://example.test/api/social/trade/challenge");
  assert.deepEqual(b.calls[0].body, {
    walletAddress: ADDR, creator: OTHER, side: "sell", amount: "1000", asset: "BSV",
  });

  const c = fakeDeps();
  await signLiquidityAdd(c.deps, {
    walletAddress: ADDR, assetA: "USDT", assetB: "BTC", amountA: "10", amountB: "0.1",
  });
  assert.equal(c.calls[0].url, "https://example.test/api/liquidity/challenge");
  assert.equal(c.calls[0].body.poolId, "BTC-USDT");
  assert.equal(c.calls[0].body.assetA, "USDT");
});

test("challenge failure and signature rejection surface honest errors", async () => {
  const failed = fakeDeps({ ok: false, challenge: { error: "Too many challenge requests — please wait a minute." } });
  await assert.rejects(
    signSocialMutation(failed.deps, {
      address: ADDR, action: "like", context: buildLikeContext("p"), actionLabel: "Liking a post",
    }),
    /Too many challenge requests/,
  );

  const rejected = fakeDeps({
    signImpl: async () => { const e = new Error("User rejected"); e.code = 4001; throw e; },
  });
  await assert.rejects(
    signSocialMutation(rejected.deps, {
      address: ADDR, action: "like", context: buildLikeContext("p"), actionLabel: "Liking a post",
    }),
    (e) => e.code === "SIGNATURE_REJECTED" && /cancelled/.test(e.message),
  );
});

/* ── Re-audit 15 Group B ─────────────────────────────────────────────── */
import {
  buildSocialMintContext, buildNftBuyContext, buildNftBidContext,
  buildNftListContext, buildCreatorProfileContext, paidNftSupport,
  decimalToWeiExact, undeliverableListingReason,
} from "../src/lib/signedChallenge.ts";
import { runPaidNftFlow, PaidFlowError } from "../src/lib/nftPaidFlow.ts";
import { readFile } from "node:fs/promises";

test("B1: mint/buy/bid/list contexts mirror backend recomputation", () => {
  const tx = "0x" + "AB".repeat(32);
  assert.deepEqual(
    buildSocialMintContext({
      postId: "p1", minter: ADDR, txHash: tx,
      mintPrice: "0.00100000", mintCurrency: "ETH", chain: "BASE",
    }),
    {
      postId: "p1", minter: ADDR.toLowerCase(), tx_hash: tx.toLowerCase(),
      mint_price: "0.00100000", mint_currency: "ETH", chain: "BASE",
    },
  );
  // Free mint binds tx_hash null even if a stray hash is passed.
  assert.equal(
    buildSocialMintContext({
      postId: "p1", minter: ADDR, txHash: tx,
      mintPrice: "0", mintCurrency: "BSV", chain: "BSV",
    }).tx_hash,
    null,
  );
  assert.deepEqual(
    buildNftBuyContext({
      buyer: ADDR, listingId: "l1", nftId: "n1", seller: OTHER,
      price: "1.50000000", currency: "ETH", chain: "ETH", txHash: tx,
    }),
    {
      buyer: ADDR.toLowerCase(), listingId: "l1", nftId: "n1",
      seller: OTHER.toLowerCase(), price: "1.50000000", currency: "ETH",
      chain: "ETH", tx_hash: tx.toLowerCase(),
    },
  );
  assert.deepEqual(
    buildNftBidContext({
      bidder: ADDR, nftId: "n1", collectionId: "c1",
      chain: "base", price: "0.5", currency: "eth",
    }),
    {
      bidder: ADDR.toLowerCase(), nftId: "n1", collectionId: "c1",
      chain: "BASE", price: "0.5", currency: "ETH",
    },
  );
  assert.equal(
    buildNftListContext({
      seller: ADDR, nftId: "n1", chain: "eth", price: "2", currency: "eth",
    }).collectionId,
    "uncategorized",
  );
});

test("B1: paid support matrix refuses unverifiable payments before payment", () => {
  assert.deepEqual(paidNftSupport("BASE", "ETH"), { ok: true, chainId: 8453, nativeCurrency: "ETH" });
  assert.equal(paidNftSupport("BNB", "BNB").ok, true);
  for (const [chain, currency] of [["BSV", "BSV"], ["SOL", "SOL"], ["BASE", "BNB"], ["ETH", "USDT"], [null, null]]) {
    const support = paidNftSupport(chain, currency);
    assert.equal(support.ok, false, `${chain}/${currency}`);
    assert.match(support.reason, /no payment will be taken/);
  }
  assert.equal(decimalToWeiExact("0.001"), 1000000000000000n);
  assert.equal(decimalToWeiExact("1.5"), 1500000000000000000n);
  assert.equal(decimalToWeiExact("0.0000000000000000001"), null); // >18dp
  assert.equal(decimalToWeiExact("-1"), null);
  assert.equal(decimalToWeiExact("1e-3"), null);
});

test("B1: paid flow preflights, and retry after payment never re-pays", async () => {
  const tx = "0x" + "cd".repeat(32);
  let pays = 0;
  // Preflight refusal: pay must not be called.
  await assert.rejects(
    runPaidNftFlow({
      preflight: () => { throw new Error("unsupported"); },
      pay: async () => { pays++; return tx; },
      submit: async () => "ok",
    }),
    /unsupported/,
  );
  assert.equal(pays, 0);
  // Submit fails after payment: error carries tx; retry submits only.
  let submits = 0;
  const deps = {
    preflight: () => {},
    pay: async () => { pays++; return tx; },
    wait: async () => {},
    submit: async (hash) => {
      submits++;
      assert.equal(hash, tx);
      if (submits === 1) throw new Error("backend 401");
      return "minted";
    },
  };
  const failure = await runPaidNftFlow(deps).then(
    () => null, (e) => e,
  );
  assert.ok(failure instanceof PaidFlowError);
  assert.equal(failure.txHash, tx);
  assert.match(failure.message, /no new payment/);
  const retry = await runPaidNftFlow(deps, failure.txHash);
  assert.equal(retry.result, "minted");
  assert.equal(pays, 1, "exactly one payment across failure + retry");
});

test("B2: seeded/post listings are undeliverable in the UI mirror", () => {
  assert.match(
    undeliverableListingReason({ id: "lst-nft-col-bayc-0", nftId: "nft-col-bayc-0", collectionId: "col-bayc", seller: OTHER }),
    /seeded demo/,
  );
  assert.match(
    undeliverableListingReason({ id: "l", nftId: "p", collectionId: "social-posts", seller: OTHER }),
    /Social-post listings are disabled/,
  );
  assert.match(
    undeliverableListingReason({ id: "l", nftId: "n", collectionId: "real", seller: "0x0000000000000000000000000000000000000001" }),
    /seeded demo/,
  );
  assert.equal(
    undeliverableListingReason({ id: "l", nftId: "n", collectionId: "real", seller: OTHER }),
    null,
  );
});

test("B4/NFT09: profile context binds fields; challenge carries hash+length context", async () => {
  const ctx = buildCreatorProfileContext({ username: "alice", bio: "" });
  assert.equal(ctx.bio, null);
  assert.equal(ctx.website, "absent");
  assert.deepEqual(ctx.username, {
    sha256: createHash("sha256").update("alice").digest("hex"), length: 5,
  });
  assert.notDeepEqual(buildCreatorProfileContext({ username: "mallory", bio: "" }), ctx);
  assert.notDeepEqual(buildCreatorProfileContext({ username: "alice" }), ctx);

  const fields = { username: "alice", bio: "hi" };
  const a = fakeDeps();
  await signCreatorProfileAction(a.deps, {
    address: ADDR, action: "update", actionLabel: "Updating your creator profile", fields,
  });
  assert.deepEqual(a.calls[0].body, { action: "update", context: buildCreatorProfileContext(fields) });

  const b = fakeDeps();
  await signCreatorProfileAction(b.deps, {
    address: ADDR, action: "delete", actionLabel: "Deleting your profile", confirm: "DELETE",
  });
  assert.deepEqual(b.calls[0].body, { action: "delete", confirm: "DELETE" });

  // Update without fields fails closed before any network call.
  const c = fakeDeps();
  await assert.rejects(
    signCreatorProfileAction(c.deps, {
      address: ADDR, action: "update", actionLabel: "Updating your creator profile",
    }),
    (e) => e.code === "PROFILE_FIELDS_REQUIRED",
  );
  assert.equal(c.calls.length, 0);
});

test("B1/B2: pages wire signing and never pay-then-unsigned-mint", async () => {
  const desktop = await readFile(new URL("../src/pages/NFT.tsx", import.meta.url), "utf8");
  const mobile = await readFile(new URL("../src/pages/mobile/MobileNFT.tsx", import.meta.url), "utf8");
  for (const src of [desktop, mobile]) {
    assert.match(src, /action: "social-mint"/);
    assert.match(src, /runPaidNftFlow/);
    assert.match(src, /paidNftSupport\(post\.chain, post\.mint_currency\)/);
    assert.match(src, /Social-post listings are disabled/);
    // The old unsigned mint body must be gone.
    assert.doesNotMatch(src, /body: JSON\.stringify\(\{ minter: actorAddress \}\)/);
    // Profile updates carry the exact signed fields.
    assert.match(src, /fields[,:}]/);
  }
  assert.match(desktop, /action: "nft-buy"/);
  assert.match(desktop, /action: "nft-bid"/);
  assert.match(desktop, /undeliverableListingReason\(listing\)/);
  // Mobile paid quantity is clamped to one mint per payment tx.
  assert.match(mobile, /effectiveQty = mintPrice > 0 \? 1 : qty/);
});

test("extras: confirmations mirror + mint-status preflight + honest inscription copy", async () => {
  const { requiredConfirmations } = await import("../src/lib/signedChallenge.ts");
  assert.equal(requiredConfirmations("ETH"), 6);
  assert.equal(requiredConfirmations("BASE"), 12);
  assert.equal(requiredConfirmations("BSV"), 6);
  const desktop = await readFile(new URL("../src/pages/NFT.tsx", import.meta.url), "utf8");
  const mobile = await readFile(new URL("../src/pages/mobile/MobileNFT.tsx", import.meta.url), "utf8");
  for (const src of [desktop, mobile]) {
    assert.match(src, /\/social\/mint-status/);
    assert.match(src, /requiredConfirmations\(post\.chain\)/);
    assert.doesNotMatch(src, /BSV Inscription|\(on-chain inscription\)|permanently inscribed/);
  }
});

/* ── PR #92 review NFT01/NFT02/NFT03/NFT08/NFT09 ─────────────────────── */
test("NFT01/NFT09: paid disabled; profile challenge sends hash+length only", async () => {
  const { PAID_NFT_DISABLED, PAID_NFT_DISABLED_REASON, buildCreatorProfileContext } =
    await import("../src/lib/signedChallenge.ts");
  assert.equal(PAID_NFT_DISABLED, true);
  assert.match(PAID_NFT_DISABLED_REASON, /atomic.*verified on-chain/);
  const avatar = "data:image/png;base64," + "A".repeat(5000);
  const c = fakeDeps();
  await signCreatorProfileAction(c.deps, {
    address: ADDR, action: "update", actionLabel: "Updating your creator profile",
    fields: { avatar_url: avatar, bio: "hi" },
  });
  const body = c.calls[0].body;
  assert.equal(body.fields, undefined);
  assert.deepEqual(body.context, buildCreatorProfileContext({ avatar_url: avatar, bio: "hi" }));
  assert.equal(JSON.stringify(body).includes(avatar), false);
  assert.match(body.context.avatar_url.sha256, /^[0-9a-f]{64}$/);
  assert.equal(body.context.avatar_url.length, avatar.length);
});

test("NFT02: pending payment recovery is durable and actor/target scoped", async () => {
  const { loadPendingTx, savePendingTx, pendingRecoveryKey } =
    await import("../src/lib/nftPendingRecovery.ts");
  const map = new Map();
  const store = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  const tx = "0x" + "ab".repeat(32);
  savePendingTx("social-mint", "post-1", ADDR, tx, store);
  assert.equal(loadPendingTx("social-mint", "post-1", ADDR.toLowerCase(), store), tx);
  assert.equal(loadPendingTx("social-mint", "post-2", ADDR, store), null);
  assert.equal(loadPendingTx("nft-buy", "post-1", ADDR, store), null);
  assert.match(pendingRecoveryKey("social-mint", "post-1", ADDR), /orahdex:nft-pending:/);
  savePendingTx("social-mint", "post-1", ADDR, "not-a-tx", store);
  assert.equal(loadPendingTx("social-mint", "post-1", ADDR, store), null);
  savePendingTx("social-mint", "post-1", ADDR, tx, store);
  savePendingTx("social-mint", "post-1", ADDR, null, store);
  assert.equal(loadPendingTx("social-mint", "post-1", ADDR, store), null);
});

test("NFT01/NFT03/NFT08: pages disable paid, recovery ignores balance, no inscription claims", async () => {
  const desktop = await readFile(new URL("../src/pages/NFT.tsx", import.meta.url), "utf8");
  const mobile = await readFile(new URL("../src/pages/mobile/MobileNFT.tsx", import.meta.url), "utf8");
  for (const src of [desktop, mobile]) {
    assert.match(src, /PAID_NFT_DISABLED/);
    assert.match(src, /loadPendingTx\("social-mint", post\.id, actorAddress\)/);
    assert.match(src, /insufficientFunds && !pendingTx/);
    assert.match(src, /paidMintEnabled === false/);
    assert.doesNotMatch(src, /inscription_id|inscriptionId|inscribe on/i);
  }
  assert.match(desktop, /loadPendingTx\("nft-buy", listing\.id, walletAddress\)/);
  assert.match(desktop, /Marketplace trading disabled/);
});
