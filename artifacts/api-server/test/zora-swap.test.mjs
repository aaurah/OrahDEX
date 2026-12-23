import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { OFFICIAL_ORAHDEX_COINS } from "../src/lib/officialCoins.mjs";
import {
  ZORA_SWAP_ROUTING_ENABLED,
  ZORA_TRADE_REFERRAL_ADDRESS,
  ZORA_SWAP_ALLOWLIST,
  encodeTradeReferralHookData,
  isAllowlistedZoraCoin,
  buildZoraSwapIntent,
} from "../src/lib/zoraSwap.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const baseCoins = OFFICIAL_ORAHDEX_COINS.filter((c) => c.chain === "base");
const coin = baseCoins[0];
const BACKING = "0x1111111111166b7FE7bd91427724B487980aFc69";
const NOW = 1_800_000_000;
const valid = {
  chainId: 8453,
  coinAddress: coin.address,
  direction: "buy",
  amountIn: "10000000000000000",
  quotedAmountOut: "1000000000000000000000",
  slippageBps: 500,
  recipient: "0x000000000000000000000000000000000000dEaD",
  poolKey: {
    currency0: BACKING,
    currency1: coin.address,
    fee: 10000,
    tickSpacing: 200,
    hooks: "0xC8d077444625eB300A427a6dfB2b1DBf9b159040",
  },
};

test("routing is hard-gated off and referral is the fresh wallet", () => {
  assert.equal(ZORA_SWAP_ROUTING_ENABLED, false);
  assert.equal(ZORA_TRADE_REFERRAL_ADDRESS, "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15");
});

test("hookData is abi.encode(address): exactly 32 bytes", () => {
  const data = encodeTradeReferralHookData();
  assert.equal(data.length, 2 + 64);
  assert.equal(data, "0x" + "0".repeat(24) + ZORA_TRADE_REFERRAL_ADDRESS.slice(2).toLowerCase());
  assert.throws(() => encodeTradeReferralHookData("0x1234"), /invalid referral/);
});

test("allowlist is exactly the five official Base coins from the registry", () => {
  assert.equal(ZORA_SWAP_ALLOWLIST.length, 5);
  assert.deepEqual(
    [...ZORA_SWAP_ALLOWLIST].sort(),
    baseCoins.map((c) => c.address.toLowerCase()).sort(),
  );
  for (const c of baseCoins) assert.ok(isAllowlistedZoraCoin(c.address));
  assert.equal(isAllowlistedZoraCoin("0x000000000000000000000000000000000000dEaD"), false);
  const solana = OFFICIAL_ORAHDEX_COINS.find((c) => c.chain === "solana");
  assert.equal(isAllowlistedZoraCoin(solana.address), false);
});

test("valid buy intent: hookData, minOut, zeroForOne, non-custodial flags", () => {
  const intent = buildZoraSwapIntent(valid, NOW);
  assert.equal(intent.hookData, encodeTradeReferralHookData());
  assert.equal(intent.minAmountOut, "950000000000000000000");
  assert.equal(intent.zeroForOne, true); // backing is currency0, buying coin
  assert.equal(intent.amountSpecified, "-10000000000000000");
  assert.equal(intent.nonCustodial, true);
  assert.equal(intent.ledgerAsset, false);
  assert.equal(intent.depositCrediting, false);
  const sell = buildZoraSwapIntent({ ...valid, direction: "sell" }, NOW);
  assert.equal(sell.zeroForOne, false);
});

test("refusals: wrong chain, non-allowlist, cap, slippage, deadline, poolKey", () => {
  assert.throws(() => buildZoraSwapIntent({ ...valid, chainId: 1 }, NOW), /wrong chain/);
  assert.throws(
    () => buildZoraSwapIntent({ ...valid, coinAddress: "0x000000000000000000000000000000000000dEaD" }, NOW),
    /not allowlisted/,
  );
  assert.throws(
    () => buildZoraSwapIntent({ ...valid, amountIn: "200000000000000000" }, NOW),
    /pilot cap/,
  );
  assert.throws(() => buildZoraSwapIntent({ ...valid, slippageBps: 5000 }, NOW), /slippage/);
  assert.throws(
    () => buildZoraSwapIntent({ ...valid, deadlineSeconds: NOW + 99999 }, NOW),
    /deadline/,
  );
  assert.throws(
    () =>
      buildZoraSwapIntent(
        { ...valid, poolKey: { ...valid.poolKey, currency1: BACKING } },
        NOW,
      ),
    /poolKey/,
  );
  assert.throws(() => buildZoraSwapIntent({ ...valid, recipient: "nope" }, NOW), /recipient/);
});

test("route refuses 503 before build; no ledger/deposit imports in builder", async () => {
  const route = await readFile(path.join(here, "..", "src", "routes", "tokens.ts"), "utf8");
  assert.match(route, /ZORA_SWAP_DISABLED/);
  assert.match(route, /503/);
  const lib = await readFile(path.join(here, "..", "src", "lib", "zoraSwap.mjs"), "utf8");
  assert.doesNotMatch(lib, /user_balances|creditBalance|depositCrediting:\s*true|privateKey/i);
});
