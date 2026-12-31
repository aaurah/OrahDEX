import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

function load(source) {
  const api = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: api });
  return api;
}
const chart = await readFile(new URL("../src/components/trading/Chart.tsx", import.meta.url), "utf8");
const start = chart.indexOf("function priceFormat(");
const chartApi = load(chart.slice(start, chart.indexOf("/* ═", start)) + "\nexport { priceFormat, fmtPrice };");
const utils = await readFile(new URL("../src/lib/utils.ts", import.meta.url), "utf8");
const utilsApi = load(utils.slice(utils.indexOf("export function formatPrice("), utils.indexOf("export function formatVolume(")));

test("tiny ETH quotes remain nonzero in chart ticks, OHLC labels and market headings", () => {
  for (const price of [4.285375e-9, 4.29e-12, 1e-7]) {
    const format = chartApi.priceFormat(price);
    assert.ok(format.precision > 8);
    assert.equal(format.minMove, 10 ** -format.precision);
    assert.ok(Number(price.toFixed(format.precision)) > 0);
    assert.ok(Number(chartApi.fmtPrice(price, price)) > 0);
    assert.ok(Number(utilsApi.formatPrice(price)) > 0);
    assert.ok(Math.abs(Number(utilsApi.formatPrice(price)) - price) / price < 0.001);
  }
});
test("usual market prices retain their existing display precision", () => {
  assert.equal(utilsApi.formatPrice(14000.12), "14,000.12");
  assert.equal(utilsApi.formatPrice(0.00006), "0.00006000");
  assert.equal(chartApi.priceFormat(14).precision, 2);
  assert.equal(utilsApi.formatPrice(0), "0.00");
});
test("explicit customer precision remains respected", () => {
  assert.equal(utilsApi.formatPrice(1.23456789, 4), "1.2346");
});
test("extremely tiny nonzero price/percent never render as zero", () => {
  const utils2 = load(utils.slice(utils.indexOf("export function formatPrice("), utils.indexOf("export function shortenAddress(")));
  assert.ok(Number(utils2.formatPrice(1e-18)) > 0);
  assert.ok(Number(utils2.formatPrice(1e-21)) > 0);
  assert.notEqual(utils2.formatPercent(0.001), "+0.00%");
  assert.notEqual(utils2.formatPercent(-0.001), "-0.00%");
  assert.equal(utils2.formatPercent(0), "0.00%");
  assert.equal(utils2.formatPercent(1.234), "+1.23%");
});
