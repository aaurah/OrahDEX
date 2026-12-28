import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { simpleSwapTicker, venueTicker, venueNetwork, PROVIDER_SWAP_VENUES, PROVIDER_SWAP_QUOTE_ONLY, VERIFIED_EVM_TOKENS, PROVIDER_SWAP_BATCH1_PAIRS, validateProviderSwapEnvelope, validateProviderSwapRequest, providerAssetIdentity, providerAssetIdentityString } from "../src/lib/providerSwapExecution.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("SimpleSwap exact ticker = network binding; wrong network rejected", () => {
  assert.deepEqual([...PROVIDER_SWAP_VENUES], ["simpleswap", "changenow", "changelly"]);
  assert.equal(simpleSwapTicker("ETH", "ETH"), "eth");
  assert.equal(simpleSwapTicker("USDT", "ERC20"), "usdterc20");
  assert.equal(simpleSwapTicker("USDT", "TRC20"), null);
  assert.equal(simpleSwapTicker("ETH", "ERC20"), null);
  assert.equal(simpleSwapTicker("A8", "ETH"), null);
});

test("LetsExchange closed: no stale quote/catalog, generic routes only", () => {
  const routes = read("../src/routes/letsexchange.ts");
  assert.match(routes, /PROVIDER_VENUE_CLOSED/);
  assert.match(routes, /\/provider-swap\/exchange/);
  assert.match(routes, /\/provider-swap\/intent-status/);
  assert.doesNotMatch(routes, /best_venue:\s*"cached"|serving cached DB rate|builtInCoinsAsFallback\(\)/);
  const meta = read("../src/lib/metaRouter.ts");
  assert.match(meta, /LetsExchange ceased operations/);
  assert.match(meta, /quoteSimpleSwap\(\s*fromU, toU, amount, networkFrom, networkTo/);
  const ss = read("../src/lib/simpleswap.ts");
  assert.match(ss, /user_refund_address:\s*args\.refundAddress/);
});

test("all venues: execution vs quote-only truthful", () => {
  assert.equal(venueNetwork("changenow", "USDT", "ERC20"), "eth");
  assert.equal(venueTicker("changelly", "USDT", "ERC20"), "usdt20");
  assert.equal(venueTicker("stealthex", "ETH", "ETH"), null);
  for (const v of ["stealthex", "swapzone", "lifi", "openocean", "letsexchange"])
    assert.ok(PROVIDER_SWAP_QUOTE_ONLY[v], v);
  const meta = read("../src/lib/metaRouter.ts");
  for (const v of ["simpleswap", "changenow", "stealthex", "changelly", "swapzone", "openocean"])
    assert.ok(meta.includes('queryVenue("' + v + '"'), v);
});

test("EVM batch1: verified registry, explicit route allowlist, A8 orderbook only", () => {
  assert.deepEqual([...PROVIDER_SWAP_BATCH1_PAIRS], ["ETH/USDT", "ETH/USDC", "ETH/DAI", "WBTC/ETH"]);
  for (const t of VERIFIED_EVM_TOKENS) {
    assert.equal(t.chainId, 1);
    if (t.symbol !== "ETH") assert.match(t.address, /^0x[0-9a-fA-F]{40}$/, t.symbol);
  }
  assert.ok(!VERIFIED_EVM_TOKENS.some((t) => t.symbol === "A8"));
  const owner = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const mk = (coinFrom, networkFrom, coinTo, networkTo) => validateProviderSwapRequest({
    venue: "simpleswap", coinFrom, networkFrom, coinTo, networkTo, amount: 0.01,
    recipient: owner, refundAddress: owner, ownerWallet: owner,
    idempotencyKey: "batch1-key-1234567890", minReceived: 1,
  }).value;
  const env = { PROVIDER_SWAP_WALLET_ALLOWLIST: owner, PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>DAI/ERC20,simpleswap:WBTC/ERC20>ETH/ETH" };
  const NOW = 1_800_000_000_000;
  const val = (a, na) => ({ assetIdentity: providerAssetIdentityString("simpleswap", a, na),
    priceId: providerAssetIdentity("simpleswap", a, na).priceId, priceUsd: 2000,
    observedAt: NOW, source: "coingecko:test", nominal: false });
  for (const [a, na, b, nb] of [["ETH","ETH","DAI","ERC20"],["WBTC","ERC20","ETH","ETH"]]) {
    assert.equal(validateProviderSwapEnvelope({ value: mk(a, na, b, nb), valuation: val(a, na), env, now: NOW }).ok, true, `${a}/${b}`);
  }
  assert.equal(validateProviderSwapEnvelope(
    { value: mk("ETH", "ETH", "LINK", "ERC20"), valuation: val("ETH", "ETH"), env, now: NOW }).code,
    "PROVIDER_SWAP_PAIR_NOT_ALLOWLISTED");
});
