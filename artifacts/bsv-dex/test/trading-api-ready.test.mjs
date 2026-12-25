import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
const source = await readFile(new URL("../src/lib/tradingApiReady.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
function load(fetch) {
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, AbortController, setTimeout, clearTimeout, fetch,
    require: () => ({ API_BASE: "/api" }),
  });
  return exports.assertTradingApiReady;
}
test("new wallet escrow requests require a real uncached API ping", async () => {
  const check = load(async (url, options) => {
    assert.equal(url, "/api/ping");
    assert.equal(options.cache, "no-store");
    return { status: 204 };
  });
  await check();
});
test("API startup responses, failures and outages block new escrow requests", async () => {
  for (const status of [200, 401, 503]) {
    await assert.rejects(load(async () => ({ status })), /No new escrow transaction was requested/);
  }
  await assert.rejects(load(async () => { throw Error("offline"); }), /recovering/);
});

test("pending settlement UI retains the proof link without offering another transaction", async () => {
  const source = await readFile(new URL("../src/components/SettlementPendingNotice.tsx", import.meta.url), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  const element = (type, props) => ({ type, props });
  vm.runInNewContext(output, { exports, require: () => ({ jsx: element, jsxs: element }) });
  const order = { status: "processing", fundingRef: "evm-order:1:proof", txid: `0x${"a".repeat(64)}` };
  assert.equal(exports.isPendingEvmOrder(order), true);
  const rendered = JSON.stringify(exports.SettlementPendingNotice({ order }));
  assert.match(rendered, /Do not resend/);
  assert.match(rendered, /etherscan.io\/tx/);
  assert.doesNotMatch(rendered, /"button"/);
  assert.equal(exports.SettlementPendingNotice({ order: { ...order, status: "open" } }), null);
});

test("desktop trade, mobile trade and portfolio show processing orders and prevent duplicate cancel actions", async () => {
  for (const path of ["pages/Spot.tsx", "pages/mobile/MobileTrade.tsx", "pages/mobile/MobilePortfolio.tsx"]) {
    const source = await readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
    assert.match(source, /isPendingEvmOrder\(o\)/);
    assert.match(source, /<SettlementPendingNotice order=\{o\}/);
    assert.match(source, /disabled=\{[^}\n]*isPendingEvmOrder\(o\)/);
  }
  const escrow = await readFile(new URL("../src/lib/escrow.ts", import.meta.url), "utf8");
  const funding = escrow.slice(escrow.indexOf("onSubmitted?: (transaction:"));
  assert.ok(funding.indexOf("await assertTradingApiReady()") < funding.indexOf("const baseAsset"));
  assert.match(escrow, /await assertTradingApiReady\(\);\s*await params\.beforeLock\?\.\(\);\s*if \(approvalRequired && approveData && !params\.isOrahWallet\)/);
});
