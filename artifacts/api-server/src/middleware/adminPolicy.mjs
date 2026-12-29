export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export const ADMIN_RECORD_PERMISSIONS = ["users", "pairs", "orders", "api", "contracts", "reports"];

const PUBLIC_ADMIN_AUTH_ROUTES = new Set([
  "POST /auth",
  "POST /auth/totp",
  "POST /auth/wallet-challenge",
  "POST /auth/wallet",
]);

// Manual trailing-slash strip: a /\/+$/ regex over a user-controlled path
// is polynomial on long slash runs (CodeQL js/polynomial-redos).
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

export function isPublicAdminAuthRoute(method, path) {
  const normalizedMethod = String(method ?? "").toUpperCase();
  const normalizedPath = stripTrailingSlashes(String(path ?? "/").toLowerCase()) || "/";
  return PUBLIC_ADMIN_AUTH_ROUTES.has(`${normalizedMethod} ${normalizedPath}`);
}

export function adminCookieSecure(env = process.env) {
  const localDevelopment = env.NODE_ENV === "development" &&
    env.REPLIT_DEPLOYMENT !== "1" && env.REPLIT_DEPLOYMENT !== "true";
  return env.NODE_ENV !== "test" && !localDevelopment;
}

const ROLE_CAPABILITIES = {
  admin: ADMIN_RECORD_PERMISSIONS,
  developer: ["api", "contracts", "reports"],
  moderator: ["users", "orders", "reports"],
  analyst: ["pairs", "orders", "reports"],
  viewer: [],
};

const OWNER_ONLY_PATHS = [
  /^\/admins(?:\/|$)/,
  /^\/wallet-whitelist(?:\/|$)/,
  /^\/auth\/(?:totp(?:-uri)?(?:\/|$)|revoke-all$)/,
  /^\/security-vault(?:\/|$)/,
  /^\/bsv-wallet(?:\/|$)/,
  /^\/treasury(?:\/|$)/,
  /^\/ledger-(?:adjust|wipe-all)(?:\/|$)/,
  /^\/mint-burn(?:\/|$)/,
  /^\/rescue-evm-wallet(?:\/|$)/,
  /^\/retry-pending-withdrawals(?:\/|$)/,
  /^\/seeded-pool\/reclaim(?:\/|$)/,
  /^\/bot-profit\/withdraw(?:\/|$)/,
  /^\/db-sync(?:\/|$)/,
  /^\/arb-bot\/(?:toggle|reset-stats)(?:\/|$)/,
  /^\/le-sync(?:\/|$)/,
  /^\/contracts\/(?:deploy|registry)(?:\/|$)/,
  /^\/chains(?:\/|$)/,
  /^\/bsv-intents\/[^/]+\/force-expire$/,
  // Sibling routers mounted under /admin (adminDiagnostics, cex, aws) and
  // /admin/* handlers in otherwise-public routers (stripe, support,
  // treasury, withdrawals). These were previously owner-only only via the
  // unknown-path default; pin them explicitly so a future prefix rule can
  // never silently widen them to a lesser role.
  /^\/(?:diagnostics|alerts|repair|exchange-repair)(?:\/|$)/,
  /^\/(?:cex-accounts|aws|stripe-orders|support)(?:\/|$)/,
  /^\/(?:withdrawals|hot-wallet-status|balance-adjust|provider-swap)(?:\/|$)/,
];

export function isAdminSessionUnexpired(expiresAt, now = Date.now()) {
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now;
}

export function isAdminRole(value) {
  return value === "owner" || value === "admin" || value === "developer" ||
    value === "moderator" || value === "analyst" || value === "viewer";
}

export function isAdminSessionClaims(value) {
  if (!value || typeof value !== "object") return false;
  return typeof value.principal === "string" && value.principal.length > 0 &&
    isAdminRole(value.role) && Array.isArray(value.permissions) &&
    value.permissions.every((permission) => typeof permission === "string");
}

export function permissionsForAdminRecord(role, selected) {
  if (role === "owner" || role === "superadmin" || !Array.isArray(selected)) return [];
  const capabilities = ROLE_CAPABILITIES[isAdminRole(role) && role !== "owner" ? role : "viewer"];
  const allowed = new Set(capabilities);
  const picked = new Set(selected.filter((permission) =>
    typeof permission === "string" && ADMIN_RECORD_PERMISSIONS.includes(permission)
  ));
  return [...picked].filter((permission) => allowed.has(permission));
}

// Segment-boundary prefix match: "/users" covers "/users" and "/users/123"
// but never "/users-export" or "/users2". A bare startsWith() let a future
// sibling route inherit a lesser role's permission by name alone.
function underSegment(normalizedPath, segment) {
  return normalizedPath === segment || normalizedPath.startsWith(`${segment}/`);
}

export function requiredAdminPermission(method, path) {
  const normalizedPath = stripTrailingSlashes(String(path ?? "/").toLowerCase()) || "/";
  const upperMethod = String(method ?? "").toUpperCase();
  const safeMethod = ["GET", "HEAD", "OPTIONS"].includes(upperMethod);

  // Ambiguous path shapes (dot segments, empty segments, backslashes,
  // encoded separators) can be normalized differently by proxies, Express
  // routing and this policy. Fail closed to owner instead of classifying
  // them by a prefix the handler may not actually match.
  if (
    normalizedPath.includes("\\") ||
    normalizedPath.includes("//") ||
    normalizedPath.includes("%2f") ||
    normalizedPath.includes("%5c") ||
    normalizedPath.includes("%2e") ||
    normalizedPath.split("/").some((segment) => segment === "." || segment === "..")
  ) return "owner:manage";

  if (OWNER_ONLY_PATHS.some((pattern) => pattern.test(normalizedPath))) return "owner:manage";
  // Minting private API keys and rewriting routing profiles are privileged:
  // a developer "api" grant must not be able to do either. Writes require
  // owner, or an admin holding the api permission.
  if (underSegment(normalizedPath, "/api-config")) return "api:admin";
  if (!safeMethod && (underSegment(normalizedPath, "/api-keys") || underSegment(normalizedPath, "/routing-profiles"))) {
    return "api:admin";
  }
  if (normalizedPath === "/auth/logout" || normalizedPath === "/auth/session") return "admin:read";

  let permission = null;
  if (underSegment(normalizedPath, "/users") || underSegment(normalizedPath, "/wallet-detail")) permission = "users";
  else if (underSegment(normalizedPath, "/pairs") || underSegment(normalizedPath, "/markets")) permission = "pairs";
  else if (underSegment(normalizedPath, "/orders") || underSegment(normalizedPath, "/bsv-intents")) permission = "orders";
  else if (underSegment(normalizedPath, "/contracts") || underSegment(normalizedPath, "/chains")) permission = "contracts";
  else if (
    underSegment(normalizedPath, "/api-keys") ||
    underSegment(normalizedPath, "/api-config") ||
    underSegment(normalizedPath, "/routing-profiles")
  ) permission = "api";
  else if (
    // Exact known history report routes only: "/finance-history" is a
    // report, "/x-history/delete" must not inherit reports access by name.
    underSegment(normalizedPath, "/finance-history") ||
    underSegment(normalizedPath, "/history") ||
    underSegment(normalizedPath, "/ledger-audit") ||
    underSegment(normalizedPath, "/ledger-stats") ||
    underSegment(normalizedPath, "/profits") ||
    underSegment(normalizedPath, "/le-income") ||
    underSegment(normalizedPath, "/mint-burn-log")
  ) permission = "reports";

  if (!permission) return "owner:manage";
  return safeMethod ? permission : `${permission}:write`;
}

export function canAdminSessionAccess(claims, requiredPermission) {
  // Fail closed on malformed claims: an unknown role or a permission list
  // containing anything outside the supported set must never satisfy a
  // check by substring/array coincidence.
  if (!isAdminSessionClaims(claims)) return false;
  if (typeof requiredPermission !== "string" || requiredPermission.length === 0) return false;
  // Owner sessions carry permissions ["*"] by construction; every other
  // role's permissions are bounded to the supported record set at issuance,
  // so anything outside it is a malformed/forged claim and fails closed.
  if (claims.role === "owner") return true;
  if (!claims.permissions.every((permission) => ADMIN_RECORD_PERMISSIONS.includes(permission))) return false;
  if (requiredPermission === "admin:read") return true;
  if (requiredPermission === "owner:manage") return false;
  if (requiredPermission === "api:admin") {
    return claims.role === "admin" && claims.permissions.includes("api");
  }
  if (requiredPermission.endsWith(":write")) {
    const basePermission = requiredPermission.slice(0, -":write".length);
    if (claims.role === "admin") return claims.permissions.includes(basePermission);
    if (claims.role === "moderator") return ["users", "orders"].includes(basePermission) && claims.permissions.includes(basePermission);
    if (claims.role === "developer") return basePermission === "api" && claims.permissions.includes(basePermission);
    return false;
  }
  return claims.permissions.includes(requiredPermission);
}
