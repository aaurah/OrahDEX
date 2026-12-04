import test from "node:test";
import assert from "node:assert/strict";
import { toAtomicAmount } from "../src/lib/exactTokenAmount.ts";
test("exact 18 decimal amounts", () => {
  assert.equal(toAtomicAmount("1.000000000000000001",18),"1000000000000000001");
  assert.equal(toAtomicAmount("9007199254740993",0),"9007199254740993");
});
test("reject invalid or rounded amounts", () => {
  for (const amount of ["0","-1","1e3","1.0000001","1abc","Infinity"]) assert.throws(() => toAtomicAmount(amount,6));
});
