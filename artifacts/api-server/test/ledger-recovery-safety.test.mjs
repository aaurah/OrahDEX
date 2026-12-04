import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("legacy aggregate recovery cannot unlock live reservations", () => {
  const source = readFileSync(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  const route = source.split('router.post("/orders/recover-locked",')[1].split("// ── POST /orders/precheck")[0];
  assert.match(route, /LEDGER_RECOVERY_REQUIRES_RECONCILIATION/);
  assert.doesNotMatch(route, /unlockFunds\(/);
});
