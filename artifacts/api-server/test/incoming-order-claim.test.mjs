import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("incoming order is inserted already claimed", () => {
  const source = readFileSync(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  const insert = source.split("const newOrder = {")[1].split("await db.insert(ordersTable).values(newOrder)")[0];
  assert.match(insert, /status:\s*"pending"/);
  assert.doesNotMatch(insert, /status:\s*"open"/);
});
