import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
async function loadMath() {
  const exports = {};
  const source = await read("../src/lib/orderAmountMath.ts");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: () => ({}) });
  return exports;
}

test("tap mapping is direct take-liquidity: ask buys, bid sells", async () => {
  const { orderbookTapSide } = await loadMath();
  assert.equal(orderbookTapSide("ask"), "buy");
  assert.equal(orderbookTapSide("bid"), "sell");
});

test("cumulative amount sums exactly through the tapped level, no float dust", async () => {
  const { cumulativeOrderQuantity } = await loadMath();
  const levels = ["375.000209413801013196", "0.000000000001013196", "10"];
  assert.equal(cumulativeOrderQuantity(levels, 0), "375.000209413801013196");
  assert.equal(cumulativeOrderQuantity(levels, 1), "375.000209413802026392");
  assert.equal(cumulativeOrderQuantity(levels, 2), "385.000209413802026392");
  assert.throws(() => cumulativeOrderQuantity(levels, 3));
  assert.throws(() => cumulativeOrderQuantity(levels, -1));
});

test("mobile rows open the opposite sheet prefilled, limit, no auto sign/order", async () => {
  const mobile = await read("../src/pages/mobile/MobileTrade.tsx");
  assert.match(mobile, /aria-label=\{bid \? "Tap bid to sell"/);
  assert.match(mobile, /aria-label=\{ask \? "Tap ask to buy"/);
  assert.match(mobile, /const tapSide = orderbookTapSide\("bid"\)/);
  assert.match(mobile, /const tapSide = orderbookTapSide\("ask"\)/);
  assert.match(mobile, /normalizeOrderPrice\(bPText, tapSide\)/);
  assert.match(mobile, /normalizeOrderPrice\(aPText, tapSide\)/);
  assert.match(mobile, /setAmount\(walletOrderbookAvailable \? bidCumText/);
  assert.match(mobile, /setAmount\(walletOrderbookAvailable \? askCumText/);
  // Both handlers force limit and only reveal the sheet — submit stays explicit.
  const handlers = mobile.match(/const tapSide = orderbookTapSide\("(?:bid|ask)"\);[\s\S]*?revealOrderForm\(\);/g);
  assert.equal(handlers.length, 2);
  for (const handler of handlers) {
    assert.match(handler, /setOrderType\("limit"\)/);
    assert.doesNotMatch(handler, /handleSubmit|sign|sendTransaction|placeOrder/);
  }
  assert.match(mobile, /disabled=\{!bid\}/);
  assert.match(mobile, /disabled=\{!ask\}/);
});

test("desktop orderbook mapping unchanged: ask buys, bid sells", async () => {
  const desktop = await read("../src/components/trading/OrderBook.tsx");
  assert.match(desktop, /side: "buy"/);
  assert.match(desktop, /side: "sell"/);
});
