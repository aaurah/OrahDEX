import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/lib/orderAmountDisplay.ts", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText, { exports });
const display = exports;

test("order quantities display exact decimal digits without fixed-place truncation", () => {
  assert.equal(display.formatExactOrderAmount("0.000000012345678901"), "0.000000012345678901");
  assert.equal(display.formatExactOrderAmount("0012.340000"), "12.34");
  assert.equal(display.formatExactOrderAmount("5"), "5");
});

test("remainder arithmetic preserves precision and clamps overfills to zero", () => {
  assert.equal(display.subtractExactOrderAmounts("1.000000000000000001", "0.1"), "0.900000000000000001");
  assert.equal(display.subtractExactOrderAmounts("0.1", "0.2"), "0");
  assert.equal(display.subtractExactOrderAmounts("1e-8", "0"), null);
});

test("positive amount detection does not rely on floating-point rounding", () => {
  assert.equal(display.isPositiveOrderAmount("0.000000000000000001"), true);
  assert.equal(display.isPositiveOrderAmount("0.000000000000000000"), false);
});
