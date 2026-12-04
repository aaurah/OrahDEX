import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("recovery update compares observed status and execution proof", () => {
  const source = readFileSync(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  const guard = source.split("const [restored] = await db.update(ordersTable)")[1].split(".returning(")[0];
  assert.ok(guard.includes("eq(ordersTable.status, existing.status)"));
  for (const field of ["txid","signedTx","matchedOrderId"]) assert.ok(guard.includes("ordersTable."+field+"} IS NOT DISTINCT FROM"));
});
