import test from "node:test";
import assert from "node:assert/strict";
import { formatPercent, formatPrice, formatVolume } from "../src/lib/utils.ts";

test("market formatters safely handle Kraken string values", () => {
  assert.equal(formatPercent("1.25"), "+1.25%");
  assert.equal(formatPrice("123.45"), "123.45");
  assert.equal(formatVolume("1250"), "1.25K");
});

test("market formatters show a dash for invalid provider values", () => {
  assert.equal(formatPercent("not-a-number"), "—");
  assert.equal(formatPrice(""), "—");
  assert.equal(formatVolume("missing"), "—");
});
