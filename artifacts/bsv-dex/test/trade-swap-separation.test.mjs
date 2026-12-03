import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("desktop Trade is order-book only and does not mount swap execution", async () => {
  const [spot, form, readiness] = await Promise.all([
    read("../src/pages/Spot.tsx"),
    read("../src/components/trading/OrderForm.tsx"),
    read("../src/components/trading/TradingRouteReadiness.tsx"),
  ]);

  assert.doesNotMatch(spot, /LetsExchangePanel|CrossChainSwapPanel|PriceCompareBar|externalSwapMode/);
  assert.doesNotMatch(spot, /href=\{`?\/(?:swap|exchange)\//);
  assert.doesNotMatch(form, /useExternalSwap|ExternalSwapStatus|useQuote|Sovereign Routing API|AMM → BSV Settlement/);
  assert.doesNotMatch(form, /href=["']\/swap/);
  assert.match(form, /subjectType: "order"/);
  assert.match(form, /No matching sellers found\. Place a limit order/);
  assert.doesNotMatch(readiness, /providerSwap|Provider swap|AMM|External venue depth/);
});

test("mobile Trade does not embed swaps or apply provider swap limits", async () => {
  const mobile = await read("../src/pages/mobile/MobileTrade.tsx");

  assert.doesNotMatch(mobile, /CrossChainSwapPanel|usePairPrices|useLetsExchangePairs|letsexchange\/estimate/);
  assert.doesNotMatch(mobile, /href=["']\/swap|OrahBridge|Bridge to swap|swap recommended|Use Swap|leMinData|aboveLeMax/);
  assert.match(mobile, /No sellers at this price in the order book/);
  assert.match(mobile, /walletOrderbookFailureMessage/);
  assert.match(mobile, /walletOrderbookViewOnly/);
});

test("order prechecks do not model AMM liquidity, while standalone Swap remains available", async () => {
  const [tradeEngine, orderRoutes, standaloneSwap] = await Promise.all([
    read("../src/lib/tradeEngine.ts"),
    read("../../api-server/src/routes/orders.ts"),
    read("../src/pages/Swap.tsx"),
  ]);
  const precheck = orderRoutes.slice(
    orderRoutes.indexOf('router.post("/orders/precheck"'),
    orderRoutes.indexOf("// ── POST /metrics/trades"),
  );

  assert.doesNotMatch(tradeEngine, /orders\/precheck|poolTvlUsd|priceImpactPct|routeCache/);
  assert.doesNotMatch(precheck, /poolTvlUsd|priceImpactPct|minReceived|getCachedQuote|AMM/);
  assert.match(precheck, /LOW_LIQUIDITY/);
  assert.match(standaloneSwap, /export function Swap\(\)/);
});
