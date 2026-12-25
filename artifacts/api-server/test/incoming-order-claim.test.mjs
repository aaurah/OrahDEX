import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("incoming order is inserted already claimed", () => {
  const source = readFileSync(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  const orderStart = source.indexOf("const newOrder = {");
  const insertStart = source.indexOf("try {", orderStart);
  assert.ok(orderStart >= 0 && insertStart > orderStart, "new order is built before its durable insert");
  const insert = source.slice(orderStart, insertStart);
  assert.match(insert, /status:\s*"pending"/);
  assert.doesNotMatch(insert, /status:\s*"open"/);
});
