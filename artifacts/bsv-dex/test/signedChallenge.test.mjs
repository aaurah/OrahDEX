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
  assert.deepEqual(a.calls[0].body, { action: "delete" });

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
