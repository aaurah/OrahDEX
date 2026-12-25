import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const marketEligibility = await readFile(
  new URL("../src/lib/ethereumOrderbookMarkets.ts", import.meta.url),
  "utf8",
);
const ordersRoute = await readFile(
  new URL("../src/routes/orders.ts", import.meta.url),
  "utf8",
);
const orderForm = await readFile(
  new URL("../../bsv-dex/src/components/trading/OrderForm.tsx", import.meta.url),
  "utf8",
);
const mobileTrade = await readFile(
  new URL("../../bsv-dex/src/pages/mobile/MobileTrade.tsx", import.meta.url),
  "utf8",
);
const spotPage = await readFile(
  new URL("../../bsv-dex/src/pages/Spot.tsx", import.meta.url),
  "utf8",
);

test("Ethereum orderbook allowlist requires an active, enabled, priced supported market", () => {
  assert.match(marketEligibility, /inArray\(marketsTable\.symbol, ethereumPairSymbols\)/);
  assert.match(marketEligibility, /ELIGIBLE_MARKET_TYPES = \["spot", "simpleswap", "letsexchange"\]/);
  // Single shared allowlist: eligibility and priced-pair gates cannot drift.
  assert.match(marketEligibility, /import \{ WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST \} from "\.\/spotTradingFlags\.mjs"/);
  assert.doesNotMatch(marketEligibility, /WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST = new Set/);
  assert.match(marketEligibility, /row\.type === "spot" \|\| WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST\.has/);
  assert.match(marketEligibility, /eq\(marketsTable\.status, "active"\)/);
  assert.match(marketEligibility, /eq\(marketsTable\.enabled, true\)/);
  assert.match(marketEligibility, /gt\(marketsTable\.lastPrice, "0"\)/);
  assert.match(marketEligibility, /supportsEthereumOrderbookPair\(row\.baseAsset, row\.quoteAsset\)/);
});

test("config publishes the allowlist and order submission checks the pair again", () => {
  assert.match(ordersRoute, /supportedPairs: config\.available \? supportedPairs : \[\]/);
  assert.match(ordersRoute, /await isActiveEthereumOrderbookPair\(symbol\)/);
  assert.match(ordersRoute, /ORDERBOOK_PAIR_NOT_ENABLED/);
});

test("desktop and mobile order forms respect the server's supported-pair list", () => {
  for (const client of [orderForm, mobileTrade]) {
    assert.match(client, /isVerifiedPairSupported\([^;]*`\$\{base\}\/\$\{quote\}`/);
  }
  assert.match(spotPage, /isVerifiedPairSupported\(evmOrderbookConfigQuery\.data\.supportedPairs, `\$\{base\}\/\$\{quote\}`\)/);
  assert.doesNotMatch(orderForm, /!Array\.isArray\(evmOrderbookConfigQuery\.data\.supportedPairs\)/);
  assert.doesNotMatch(mobileTrade, /!Array\.isArray\(evmOrderbookConfig\?\.supportedPairs\)/);
  assert.match(orderForm, /escrow locks funds until it fills or you cancel it/);
  assert.match(mobileTrade, /Without a matching customer order, yours may remain open/);
});

test("A8/ETH Trade stays on the verified orderbook path on desktop and mobile", () => {
  assert.match(spotPage, /walletEscrowPairAvailable/);
  assert.match(spotPage, /Trade uses only actual customer orders on verified settlement routes/);
  assert.doesNotMatch(spotPage, /LetsExchangePanel|CrossChainSwapPanel|PriceCompareBar|externalSwapMode/);
  assert.match(mobileTrade, /isVerifiedPairSupported\(evmOrderbookConfig\?\.supportedPairs, `\$\{base\}\/\$\{quote\}`\)/);
  assert.doesNotMatch(mobileTrade, /CrossChainSwapPanel|useLetsExchangePairs|href=["']\/swap/);
});
