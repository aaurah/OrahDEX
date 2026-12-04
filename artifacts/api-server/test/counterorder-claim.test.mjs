import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("counter-order claim checks expiry and observed remaining quantity", () => {
  const source = readFileSync(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  const claim = source.split("const [claimedMatch] =")[1].split(".returning(")[0];
  assert.ok(claim.includes('eq(ordersTable.status, "open")'));
  assert.ok(claim.includes("ordersTable.expiry"));
  assert.ok(claim.includes("eq(ordersTable.remainingQuantity, match.remainingQuantity)"));
});
