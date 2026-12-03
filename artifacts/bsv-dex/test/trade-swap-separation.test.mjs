import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [spot, mobileTrade, orderForm] = await Promise.all([
  read("../src/pages/Spot.tsx"),
  read("../src/pages/mobile/MobileTrade.tsx"),
  read("../src/components/trading/OrderForm.tsx"),
]);

test("Trade only exposes order-book trading; swap execution remains separate", () => {
  assert.doesNotMatch(spot, /LetsExchangePanel|CrossChainSwapPanel|PriceCompareBar|externalSwapMode|setTradeMode\(["']swap["']\)|provider quote comparison/);
  assert.doesNotMatch(mobileTrade, /CrossChainSwapPanel|\/api\/letsexchange\/estimate|useLetsExchangePairs|usePairPrices|OrahBridge|Bridge to swap|href=["'][^"']*\/swap/);
  assert.doesNotMatch(orderForm, /useExternalSwap|ExternalSwapStatus|externalSwapMode|useQuote\(|AMM → BSV Settlement|href=["'][^"']*\/swap/);
  assert.match(mobileTrade, /No order-book fill was made|No sellers at this price in the order book/);
});
