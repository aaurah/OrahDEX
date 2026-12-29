import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  canAdminSessionAccess,
  isPublicAdminAuthRoute,
  requiredAdminPermission,
} from "../src/middleware/adminPolicy.mjs";

// CodeQL authorization-High tranche (AUTH-01..04): every privileged route
// must classify through the central policy, lesser roles must be denied on
// owner surfaces, and path-shape tricks must fail closed.

const claims = (role, permissions) => ({ principal: `wallet:${role}`, role, permissions });
const owner = claims("owner", ["*"]);
const adminAll = claims("admin", ["users", "pairs", "orders", "api", "contracts", "reports"]);
const developer = claims("developer", ["api", "contracts", "reports"]);
const moderator = claims("moderator", ["users", "orders", "reports"]);
const analyst = claims("analyst", ["pairs", "orders", "reports"]);
const viewer = claims("viewer", []);
const nonOwners = [adminAll, developer, moderator, analyst, viewer];

function allowed(session, method, path) {
  return canAdminSessionAccess(session, requiredAdminPermission(method, path));
}

test("public admin auth allowlist is exact", () => {
  for (const path of ["/auth", "/auth/totp", "/auth/wallet-challenge", "/auth/wallet"]) {
    assert.equal(isPublicAdminAuthRoute("POST", path), true, path);
    assert.equal(isPublicAdminAuthRoute("GET", path), false, path);
    assert.equal(isPublicAdminAuthRoute("POST", `${path}/extra`), false, path);
  }
  // Case/trailing-slash variants classify the same way Express routes them.
  assert.equal(isPublicAdminAuthRoute("POST", "/AUTH/WALLET/"), true);
  for (const path of ["/auth/logout", "/auth/session", "/auth/revoke-all", "/auth/totp/enable", "/users", "/"]) {
    assert.equal(isPublicAdminAuthRoute("POST", path), false, path);
  }
});

test("sibling /admin surfaces are owner-only for every lesser role", () => {
  const ownerSurfaces = [
    ["GET", "/diagnostics"], ["GET", "/diagnostics/rpc"], ["GET", "/alerts"],
    ["POST", "/alerts/x/resolve"], ["POST", "/repair/stuck-orders"],
    ["POST", "/repair/cancel-ghost-orders"], ["POST", "/repair/sync-le-swaps"],
    ["POST", "/repair/rebuild-price"], ["POST", "/repair/reset-service"],
    ["POST", "/repair/reset-all-services"], ["POST", "/exchange-repair/reset-circuit"],
    ["GET", "/cex-accounts"], ["POST", "/cex-accounts"], ["PUT", "/cex-accounts/x"],
    ["DELETE", "/cex-accounts/x"], ["POST", "/cex-accounts/x/test"],
    ["GET", "/aws/status"], ["GET", "/aws/s3/list"], ["POST", "/aws/s3/upload"],
    ["GET", "/aws/s3/download"], ["DELETE", "/aws/s3/delete"],
    ["GET", "/aws/s3/presign/get"], ["POST", "/aws/s3/presign/put"],
    ["POST", "/aws/ses/send"],
    ["GET", "/stripe-orders"], ["POST", "/stripe-orders/x/refund"],
    ["POST", "/stripe-orders/x/cancel"], ["DELETE", "/stripe-orders/x"],
    ["POST", "/stripe-orders/x/fulfill"], ["POST", "/stripe-orders/bulk-delete"],
    ["GET", "/support/settings"], ["POST", "/support/settings"],
    ["GET", "/support/chats"], ["POST", "/support/notifications/test"],
    ["GET", "/withdrawals"], ["POST", "/withdrawals/x/retry"],
    ["PATCH", "/withdrawals/x/status"], ["GET", "/hot-wallet-status"],
    ["POST", "/balance-adjust"], ["POST", "/treasury/sweep"],
    ["GET", "/provider-swap/preflight"],
  ];
  for (const [method, path] of ownerSurfaces) {
    assert.equal(requiredAdminPermission(method, path), "owner:manage", `${method} ${path}`);
    for (const session of nonOwners) {
      assert.equal(allowed(session, method, path), false, `${session.role} ${method} ${path}`);
    }
    assert.equal(allowed(owner, method, path), true, `owner ${method} ${path}`);
  }
});

test("prefix lookalikes do not inherit a lesser permission", () => {
  const lookalikes = [
    "/users-export", "/users2", "/wallet-detail-admin", "/pairs-secret",
    "/markets-admin", "/orders-admin", "/bsv-intents-admin", "/contracts-admin",
    "/api-keys2", "/routing-profiles-admin", "/ledger-audit2", "/profits2",
    "/le-income2", "/mint-burn-log2", "/x-history/delete", "/reports/history/delete",
  ];
  for (const path of lookalikes) {
    for (const method of ["GET", "POST", "DELETE"]) {
      assert.equal(requiredAdminPermission(method, path), "owner:manage", `${method} ${path}`);
    }
  }
  // Genuine segment routes keep their classification.
  assert.equal(requiredAdminPermission("GET", "/users"), "users");
  assert.equal(requiredAdminPermission("PATCH", "/users/x/status"), "users:write");
  assert.equal(requiredAdminPermission("GET", "/wallet-detail/0xabc"), "users");
  assert.equal(requiredAdminPermission("GET", "/finance-history"), "reports");
  assert.equal(requiredAdminPermission("GET", "/mint-burn-log"), "reports");
  assert.equal(requiredAdminPermission("GET", "/api-keys"), "api");
  assert.equal(requiredAdminPermission("POST", "/api-keys"), "api:admin");
  assert.equal(requiredAdminPermission("DELETE", "/api-keys/x"), "api:admin");
});

test("ambiguous path shapes fail closed to owner", () => {
  const shapes = [
    "/users/../admins", "/users/./x", "//users", "/users//x",
    "/users%2f..%2fadmins", "/users%5c..%5cadmins", "/users\\..\\admins",
    "/orders/../treasury", "/pairs/%2e%2e/admins",
  ];
  for (const path of shapes) {
    assert.equal(requiredAdminPermission("POST", path), "owner:manage", path);
    assert.equal(allowed(viewer, "POST", path), false, path);
    assert.equal(allowed(adminAll, "POST", path), false, path);
  }
});

test("role matrix: writes stay bounded per role", () => {
  // Moderator: users/orders write only.
  assert.equal(allowed(moderator, "PATCH", "/users/x"), true);
  assert.equal(allowed(moderator, "DELETE", "/orders/x"), true);
  assert.equal(allowed(moderator, "PATCH", "/pairs/x/fees"), false);
  assert.equal(allowed(moderator, "POST", "/api-keys"), false);
  // Analyst: read-only even with the permission listed.
  assert.equal(allowed(analyst, "GET", "/pairs"), true);
  assert.equal(allowed(analyst, "PATCH", "/pairs/x/fees"), false);
  assert.equal(allowed(analyst, "DELETE", "/orders/x"), false);
  // Developer: api write is api:admin, which a developer never satisfies.
  assert.equal(allowed(developer, "GET", "/api-keys"), true);
  assert.equal(allowed(developer, "POST", "/api-keys"), false);
  assert.equal(allowed(developer, "PUT", "/api-config"), false);
  assert.equal(allowed(developer, "GET", "/contracts"), true);
  assert.equal(allowed(developer, "POST", "/contracts/deploy"), false);
  // Admin with every record permission still cannot reach owner surfaces.
  assert.equal(allowed(adminAll, "POST", "/api-keys"), true);
  assert.equal(allowed(adminAll, "POST", "/ledger-adjust"), false);
  assert.equal(allowed(adminAll, "DELETE", "/ledger-wipe-all"), false);
  assert.equal(allowed(adminAll, "POST", "/admins"), false);
  assert.equal(allowed(adminAll, "PUT", "/wallet-whitelist"), false);
  // Viewer: session/logout only.
  assert.equal(allowed(viewer, "GET", "/auth/session"), true);
  assert.equal(allowed(viewer, "POST", "/auth/logout"), true);
  assert.equal(allowed(viewer, "GET", "/users"), false);
  assert.equal(allowed(viewer, "GET", "/stats"), false);
});

test("malformed claims fail closed", () => {
  const malformed = [
    null, undefined, {}, "owner",
    { role: "owner", permissions: ["*"] },
    { principal: "", role: "owner", permissions: ["*"] },
    { principal: "x", role: "superadmin", permissions: ["*"] },
    { principal: "x", role: "admin", permissions: "users" },
    { principal: "x", role: "admin", permissions: ["users", "owner:manage"] },
    { principal: "x", role: "viewer", permissions: ["*"] },
  ];
  for (const session of malformed) {
    assert.equal(canAdminSessionAccess(session, "admin:read"), false, JSON.stringify(session));
    assert.equal(canAdminSessionAccess(session, "owner:manage"), false, JSON.stringify(session));
  }
  assert.equal(canAdminSessionAccess(owner, ""), false);
  assert.equal(canAdminSessionAccess(owner, undefined), false);
});

test("every mounted admin route classifies and denies viewer", async () => {
  const files = [
    "../src/routes/admin.ts",
    "../src/routes/adminDiagnostics.ts",
    "../src/routes/cex.ts",
    "../src/routes/aws.ts",
  ];
  let routeCount = 0;
  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    const pattern = /router\.(get|post|put|patch|delete)\((?:"([^"]+)"|\[([^\]]+)\])/g;
    for (const match of source.matchAll(pattern)) {
      const paths = match[2] ? [match[2]] : [...match[3].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
      for (const routePath of paths) {
        routeCount += 1;
        const concrete = routePath.replace(/:[A-Za-z]+/g, "x");
        const required = requiredAdminPermission(match[1], concrete);
        assert.equal(typeof required, "string", `${file} ${match[1]} ${routePath}`);
        assert.ok(required.length > 0, `${file} ${match[1]} ${routePath}`);
        if (isPublicAdminAuthRoute(match[1], concrete)) continue;
        if (required === "admin:read") continue;
        assert.equal(
          canAdminSessionAccess(viewer, required),
          false,
          `viewer must be denied ${match[1].toUpperCase()} ${routePath} (${required})`,
        );
        assert.equal(
          canAdminSessionAccess(owner, required),
          true,
          `owner must pass ${match[1].toUpperCase()} ${routePath} (${required})`,
        );
      }
    }
  }
  assert.ok(routeCount >= 140, `expected full admin route inventory, saw ${routeCount}`);
});

test("adminAuth re-checks policy on already-verified requests", async () => {
  const source = await readFile(new URL("../src/middleware/adminAuth.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /verifiedAdminRequests\.has\(req\)[\s\S]*requiredAdminPermission\(req\.method, adminRelativePath\(req\)\)[\s\S]*canAdminSessionAccess\(session, requiredPermission\)/,
  );
});
