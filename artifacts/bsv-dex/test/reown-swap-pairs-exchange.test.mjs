import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  parseReownTokenAddress, tokenIdentityKey, mergeReownSwapCoins,
  hasSymbolCollision, coinSearchMatches, isSameCoinIdentity,
  swapQuoteEligibility,
} from "../src/lib/reownSwapPairs.mjs";

const realUsdt = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const fakeUsdt = "0x1111111111111111111111111111111111111111";
const baseUsdt = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const catalog = [{
  symbol: "USDT", name: "Tether USD", network: "ETH", networkName: "Ethereum",
  provider: "simpleswap", providerTicker: "usdterc20", image: null,
  hasExtraId: false, minAmount: null, maxAmount: null,
}];
const reown = (address, chainId = 1, network = "ETH", networkName = "Ethereum") => ({
  symbol: "USDT", name: "Tether USD", address, decimals: 6,
  logoUri: null, chainId, network, networkName,
});

test("CAIP and bare token addresses parse to chain + contract", () => {
  assert.deepEqual(parseReownTokenAddress(`eip155:1:${realUsdt}`, 1),
    { chainId: 1, address: realUsdt });
  assert.deepEqual(parseReownTokenAddress(realUsdt, 8453),
    { chainId: 8453, address: realUsdt });
  for (const bad of [null, "", "eip155:0:" + realUsdt, `eip155:8453:${realUsdt}`,
    "eip155:1:0x1234", realUsdt.slice(2)]) {
    assert.equal(parseReownTokenAddress(bad, 1), null, String(bad));
  }
  assert.equal(parseReownTokenAddress(realUsdt), null); // bare needs chain
});

test("merge keeps distinct contracts with same symbol/name separate", () => {
  const merged = mergeReownSwapCoins(catalog, [
    reown(`eip155:1:${fakeUsdt}`),
    reown(realUsdt),
    reown(baseUsdt, 8453, "BASE", "Base"),
    reown(realUsdt), // exact duplicate dropped
    { ...reown(fakeUsdt), decimals: 99 }, // invalid decimals dropped
  ]);
  assert.equal(merged.length, 4); // catalog + fake + real + base
  const reownCoins = merged.filter((c) => c.tokenSource === "reown");
  assert.equal(reownCoins.length, 3);
  assert.ok(reownCoins.every((c) => /^0x[0-9a-fA-F]{40}$/.test(c.tokenAddress)));
  assert.equal(hasSymbolCollision(reownCoins[0], merged), true);
});

test("same contract on different chains is a different asset", () => {
  assert.notEqual(tokenIdentityKey(1, realUsdt), tokenIdentityKey(8453, realUsdt));
  const eth = { symbol: "USDT", network: "ETH", chainId: 1, tokenAddress: realUsdt, tokenSource: "reown" };
  const base = { symbol: "USDT", network: "BASE", chainId: 8453, tokenAddress: baseUsdt, tokenSource: "reown" };
  assert.equal(isSameCoinIdentity(eth, base), false); // pair leg allowed
  assert.equal(isSameCoinIdentity(eth, { ...eth }), true);
});

test("search matches contract, chain and source, not just symbol", () => {
  const coin = mergeReownSwapCoins([], [reown(fakeUsdt)])[0];
  assert.equal(coinSearchMatches(coin, fakeUsdt.slice(0, 10)), true);
  assert.equal(coinSearchMatches(coin, "eip155:1"), true);
  assert.equal(coinSearchMatches(coin, "reown"), true);
  assert.equal(coinSearchMatches(coin, "ethereum"), true);
  assert.equal(coinSearchMatches(coin, "bitcoin"), false);
});

test("Reown-listed and A8 pairs are never symbol-quoted", () => {
  const eth = { symbol: "ETH", network: "ETH", provider: "simpleswap" };
  const usdt = catalog[0];
  assert.equal(swapQuoteEligibility(eth, usdt).quotable, true);
  const fake = mergeReownSwapCoins([], [reown(fakeUsdt)])[0];
  const blocked = swapQuoteEligibility(eth, fake);
  assert.equal(blocked.quotable, false);
  assert.match(blocked.reason, /no verified provider route/);
  assert.match(swapQuoteEligibility(eth, { symbol: "A8", tokenSource: "reown" }).reason,
    /No provider liquidity for A8/);
  assert.match(swapQuoteEligibility({ symbol: "A8" }, eth).reason, /Trade tab A8\/ETH/);
});

test("panel wires identity search, contract balance and gated quotes", async () => {
  const panel = await readFile(
    new URL("../src/components/LetsExchangePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /mergeReownSwapCoins/);
  assert.match(panel, /coinSearchMatches\(c, qq\)/);
  assert.match(panel, /isSameCoinIdentity\(c, exclude\)/);
  assert.match(panel, /Reown list · unverified/);
  assert.match(panel, /same symbol as another token — check contract/);
  assert.match(panel, /fetchErc20BalanceRaw\(effectiveAddress, fromCoin\.tokenAddress, sourceChainId\)/);
  assert.match(panel, /swapQuoteEligibility\(fromCoin, toCoin\)/);
  assert.match(panel, /Provider swap execution is gated OFF/);
  assert.doesNotMatch(panel, /exclude=\{toCoin\?\.symbol\}/);
  const appkit = await readFile(
    new URL("../src/lib/reown-appkit.ts", import.meta.url), "utf8");
  assert.match(appkit, /swaps:\s*false/);
  assert.match(appkit, /eip155:\$\{token\.chainId\}:\$\{token\.address\.toLowerCase\(\)\}/);
});
