import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isNftRemovedRoute, nftRemovedGate, NFT_REMOVED_CODE } from "../src/lib/nftRemovedGate.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("all NFT marketplace/AI endpoints removed, any method/spelling", () => {
  for (const [m, p] of [
    ["GET", "/nft/collections"], ["GET", "/nft/items/1"], ["GET", "/nft/listings"],
    ["POST", "/nft/listings"], ["POST", "/nft/bids"], ["GET", "/nft/portfolio/0x1"],
    ["GET", "/nft/activity"], ["GET", "/nft/ai/status"], ["POST", "/nft/ai/generate"],
    ["GET", "/nft/ai/generate/job1"], ["GET", "/nft"], ["POST", "//NFT//listings"],
    ["POST", "/nft%2flistings"], ["GET", "/social/mint-status"],
    ["POST", "/social/posts/9/mint"],
  ]) assert.equal(isNftRemovedRoute(m, p), true, `${m} ${p}`);
});

test("recovery + listing-cancel exits and social feed preserved", () => {
  for (const [m, p] of [
    ["POST", "/nft/listings/1/buy"], ["POST", "/nft/bids/2/accept"],
    ["DELETE", "/nft/listings/1"], ["GET", "/social/feed"],
    ["POST", "/social/posts"], ["GET", "/markets"], ["POST", "/swap/quote"],
  ]) assert.equal(isNftRemovedRoute(m, p), false, `${m} ${p}`);
});

test("challenge issuance blocked for removed actions, exits issuable", () => {
  for (const action of ["nft-ai-generate", "social-mint", "nft-list", "nft-bid"])
    assert.equal(isNftRemovedRoute("POST", "/social/challenge", { action }), true, action);
  for (const action of ["nft-cancel-listing", "nft-buy", "nft-accept-bid", "post", "like"])
    assert.equal(isNftRemovedRoute("POST", "/social/challenge", { action }), false, action);
});

test("gate returns 410 NFT_REMOVED and passes other routes", () => {
  const gate = nftRemovedGate();
  let status, payload, nexted = false;
  const res = { status(c) { status = c; return this; }, json(b) { payload = b; return this; } };
  gate({ method: "GET", path: "/nft/items", body: {} }, res, () => { nexted = true; });
  assert.equal(status, 410);
  assert.equal(payload.code, NFT_REMOVED_CODE);
  assert.equal(nexted, false);
  gate({ method: "DELETE", path: "/nft/listings/1", body: {} }, res, () => { nexted = true; });
  assert.equal(nexted, true);
});

test("gate mounted ahead of routers, AI router unmounted, no migration", () => {
  const index = read("../src/routes/index.ts");
  assert.ok(index.indexOf("router.use(nftRemovedGate())") < index.indexOf("router.use(nftRouter)"));
  assert.ok(!index.includes("nftAiGenerateRouter"));
});
