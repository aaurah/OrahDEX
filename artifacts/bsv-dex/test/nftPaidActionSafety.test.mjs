import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  NFT_PAID_ACTIONS_AVAILABLE,
  NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE,
} from "../src/lib/nftPaidActionSafety.ts";

const desktop = await readFile(new URL("../src/pages/NFT.tsx", import.meta.url), "utf8");
const mobile = await readFile(new URL("../src/pages/mobile/MobileNFT.tsx", import.meta.url), "utf8");
const mediaCapture = await readFile(new URL("../src/components/MediaCapture.tsx", import.meta.url), "utf8");

test("paid NFT actions are explicitly unavailable with a no-payment notice", () => {
  assert.equal(NFT_PAID_ACTIONS_AVAILABLE, false);
  assert.match(NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE, /No payment will be taken/);

  assert.ok((desktop.match(/disabled=\{!NFT_PAID_ACTIONS_AVAILABLE/g) ?? []).length >= 5);
  assert.ok((mobile.match(/disabled=\{!NFT_PAID_ACTIONS_AVAILABLE/g) ?? []).length >= 5);
  assert.match(desktop, /const actionDisabled = !NFT_PAID_ACTIONS_AVAILABLE/);

  for (const source of [desktop, mobile]) {
    assert.match(source, /async function doMint\(\)\s*\{\s*if \(!NFT_PAID_ACTIONS_AVAILABLE\)/);
    assert.match(source, /async function doList\(\)\s*\{\s*if \(!NFT_PAID_ACTIONS_AVAILABLE\)/);
  }
  assert.match(desktop, /async function submit\(\)\s*\{\s*if \(!NFT_PAID_ACTIONS_AVAILABLE\)/);
});

test("social-post identifiers and creation copy do not claim verified inscriptions", () => {
  assert.doesNotMatch(mobile, /Your post is permanently inscribed|Every post = NFT inscription|Inscribed on BSV · Bridgeable|Inscribe on BSV/);
  assert.doesNotMatch(desktop, /BSV Inscription:|on-chain provenance/);
  assert.match(mobile, /Off-chain record ID \(not verified on-chain\)/);
  assert.match(desktop, /Off-chain record ID \(not verified on-chain\)/);
});

test("both NFT AI polling paths pass the poll token in the authorization header", () => {
  assert.match(desktop, /poll\(job\.jobId,\s*actorAddress,\s*job\.pollToken\)/);
  assert.match(mediaCapture, /poll\(job\.jobId,\s*actorAddress,\s*job\.pollToken\)/);
  assert.match(desktop, /headers:\s*buildAiPollHeaders\(pollToken\)/);
  assert.match(mediaCapture, /headers:\s*buildAiPollHeaders\(pollToken\)/);
});
