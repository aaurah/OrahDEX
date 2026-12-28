import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { simpleSwapTicker, PROVIDER_SWAP_VENUES } from "../src/lib/providerSwapExecution.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("SimpleSwap exact ticker = network binding; wrong network rejected", () => {
  assert.deepEqual([...PROVIDER_SWAP_VENUES], ["simpleswap"]);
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

test("LI.FI quote requires sender instead of misleading 404", () => {
  const lifi = read("../src/routes/lifi.ts");
  assert.match(lifi, /LIFI_FROM_ADDRESS_REQUIRED/);
});
