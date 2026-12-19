import test from "node:test";
import assert from "node:assert/strict";
import { buildOperatorGates } from "../src/lib/operatorGates.mjs";
import {
  requiredAdminPermission,
  canAdminSessionAccess,
} from "../src/middleware/adminPolicy.mjs";

test("operator-gates route is owner-only for every non-owner role", () => {
  assert.equal(requiredAdminPermission("GET", "/operator-gates"), "owner:manage");
  for (const role of ["admin", "developer", "moderator", "analyst", "viewer"]) {
    const claims = { principal: "x", role, permissions: ["users", "pairs", "orders", "api", "contracts", "reports"] };
    assert.equal(canAdminSessionAccess(claims, "owner:manage"), false, role);
  }
  assert.equal(
    canAdminSessionAccess({ principal: "o", role: "owner", permissions: [] }, "owner:manage"),
    true,
  );
});

test("gates never report fake green without operator evidence", () => {
  const payload = buildOperatorGates({});
  assert.equal(payload.verdict, "not-safe-for-real-user-funds");
  const byId = Object.fromEntries(payload.gates.map((g) => [g.id, g]));
  assert.equal(byId["production-verifier"].status, "unevidenced");
  assert.equal(byId["c1-rotation-purge"].status, "unevidenced");
  assert.equal(byId["envelope-sweep"].status, "unevidenced");
  assert.equal(byId["quarantine-baselines"].status, "unevidenced");
  assert.equal(byId["reserved-bot-inventory"].status, "inventory-required");
  assert.ok(payload.moneyPaths.every((m) => ["paused", "hard-disabled", "off"].includes(m.state)));
});

test("duplicate groups flip quarantine gate to action-required", () => {
  const payload = buildOperatorGates({
    duplicateBsvAddressGroups: 2,
    duplicateEvmDepositAddressGroups: 0,
    caseVariantBalanceGroups: 1,
    reservedRows: { BOT_LIQUIDITY_ENGINE: 3 },
  });
  const gate = payload.gates.find((g) => g.id === "quarantine-baselines");
  assert.equal(gate.status, "action-required");
  assert.match(gate.detail, /3 duplicate group/);
  const reserved = payload.gates.find((g) => g.id === "reserved-bot-inventory");
  assert.equal(reserved.reserved[0].rows, 3);
  assert.equal(reserved.reserved[1].rows, null);
});

test("payload carries no secret-shaped fields", () => {
  const text = JSON.stringify(buildOperatorGates({ userBalanceRows: 5 }));
  assert.doesNotMatch(text, /"[^"]*(secret|privateKey|encrypted_key|password)[^"]*"\s*:/i);
});
