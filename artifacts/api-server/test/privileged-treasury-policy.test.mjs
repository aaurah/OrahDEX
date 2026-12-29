import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  isPrivilegedLedgerRoute,
  privilegedLedgerDecision,
} from "../src/lib/privilegedLedgerPolicy.mjs";
import { requiredAdminPermission } from "../src/middleware/adminPolicy.mjs";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("treasury transfer routes are classified privileged", () => {
  for (const [method, path] of [
    ["POST", "/admin/bsv-wallet/send"],
    ["POST", "/api/admin/rescue-evm-wallet"],
    ["POST", "/admin/retry-pending-withdrawals"],
    ["POST", "/admin/bot-profit/withdraw"],
    ["POST", "/api/admin/withdrawals/abc-123/retry"],
  ]) assert.equal(isPrivilegedLedgerRoute(method, path), true, `${method} ${path}`);
  for (const [method, path] of [
    ["GET", "/admin/bsv-wallet"],
    ["GET", "/admin/bot-profit"],
    ["POST", "/admin/withdrawals/abc-123/status"],
    ["POST", "/withdrawals"],
  ]) assert.equal(isPrivilegedLedgerRoute(method, path), false, `${method} ${path}`);
});

test("treasury routes stay owner-only", () => {
  for (const path of [
    "/bsv-wallet/send", "/rescue-evm-wallet",
    "/retry-pending-withdrawals", "/bot-profit/withdraw",
    "/seeded-pool/reclaim",
  ]) assert.equal(requiredAdminPermission("POST", path), "owner:manage", path);
});

test("policy refuses treasury movement by default and under kill switch", () => {
  const body = {
    confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION",
    reason: "incident 7 treasury reconciliation",
  };
  assert.equal(privilegedLedgerDecision({ body, principal: "owner" }, {}).allowed, false);
  assert.equal(
    privilegedLedgerDecision({ body, principal: "owner" },
      { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: "true", TRADING_KILL_SWITCH: "yes" }).code,
    "SPOT_KILL_SWITCH_ACTIVE",
  );
  assert.equal(
    privilegedLedgerDecision({ body: {}, principal: "owner" },
      { PRIVILEGED_LEDGER_MUTATIONS_ENABLED: "true" }).allowed,
    false,
  );
});

test("every treasury handler gates before broadcast and audits before broadcast", async () => {
  const admin = await read("../src/routes/admin.ts");
  const withdrawals = await read("../src/routes/withdrawals.ts");

  const handlers = [
    [admin, 'router.post("/bot-profit/withdraw", requireAdminToken'],
    [admin, 'router.post("/bsv-wallet/send", requireAdminToken'],
    [admin, 'router.post("/rescue-evm-wallet", requireAdminToken'],
    [admin, 'router.post("/retry-pending-withdrawals", requireAdminToken'],
    [withdrawals, 'router.post("/admin/withdrawals/:id/retry", requireAdminToken'],
  ];
  for (const [source, marker] of handlers) {
    const at = source.indexOf(marker);
    assert.ok(at >= 0, marker);
    const slice = source.slice(at, at + 500);
    assert.match(slice, /requirePrivilegedLedgerPolicy\(req, res\)/, marker);
    assert.match(slice, /if \(!policy\) return;/, marker);
  }

  // Audit authorisation is recorded before each irreversible broadcast.
  const pairs = [
    ["POST /admin/bot-profit/withdraw", "buildAndBroadcastBsvTx(address, satoshis"],
    ["POST /admin/bsv-wallet/send", "buildAndBroadcastBsvTx(toAddress, satoshis"],
    ["POST /admin/rescue-evm-wallet", "walletClient.sendTransaction({"],
    ["POST /admin/retry-pending-withdrawals", "executeClaimedWithdrawal(pool as any,"],
  ];
  for (const [route, broadcast] of pairs) {
    const auditAt = admin.indexOf(`route: "${route}"`);
    const broadcastAt = admin.indexOf(broadcast, auditAt);
    assert.ok(auditAt >= 0 && broadcastAt > auditAt, route);
    assert.match(admin.slice(Math.max(0, auditAt - 200), auditAt),
      /insertPrivilegedTreasuryAudit/, route);
  }
  const retryAuditAt = withdrawals.indexOf('route: "POST /admin/withdrawals/:id/retry"');
  const retryBroadcastAt = withdrawals.indexOf("executeClaimedWithdrawal(pool as any,", retryAuditAt);
  assert.ok(retryAuditAt >= 0 && retryBroadcastAt > retryAuditAt);
});

test("seeded reclaim actually moves balances and audits per asset", async () => {
  const admin = await read("../src/routes/admin.ts");
  const at = admin.indexOf('router.post("/seeded-pool/reclaim"');
  assert.ok(at >= 0);
  const handler = admin.slice(at, at + 4500);
  // Reclaims min(seeded, available), never below zero, residual stays.
  assert.match(handler, /LEAST\(COALESCE\(seeded, 0\), GREATEST\(available, 0\)\)/);
  assert.match(handler, /available\s+= ub\.available - t\.reclaim/);
  assert.match(handler, /seeded\s+= COALESCE\(ub\.seeded, 0\) - t\.reclaim/);
  assert.match(handler, /WHERE COALESCE\(seeded, 0\) > 0/);
  // The old no-op (updated_at only) is gone from this handler.
  assert.doesNotMatch(handler, /SET updated_at\s+= now\(\)\s*\n\s+WHERE/);
  // Per-asset audit with the real reclaimed total, same transaction.
  assert.match(handler, /amount: entry\.totalReclaimed/);
  assert.match(handler, /await client\.query\("COMMIT"\)/);
  // Seeded-pool reads report seeded, not total available.
  assert.match(admin, /SUM\(COALESCE\(seeded, 0\)\) AS total_available/);
});
