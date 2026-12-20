export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export const ADMIN_RECORD_PERMISSIONS = ["users", "pairs", "orders", "api", "contracts", "reports"];

const PUBLIC_ADMIN_AUTH_ROUTES = new Set([
  "POST /auth",
  "POST /auth/totp",
  "POST /auth/wallet-challenge",
  "POST /auth/wallet",
]);

export function isPublicAdminAuthRoute(method, path) {
  const normalizedMethod = String(method ?? "").toUpperCase();
  const normalizedPath = String(path ?? "/").toLowerCase().replace(/\/+$/, "") || "/";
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

export function requiredAdminPermission(method, path) {
  const normalizedPath = path.toLowerCase().replace(/\/+$/, "") || "/";
  const upperMethod = method.toUpperCase();
  const safeMethod = ["GET", "HEAD", "OPTIONS"].includes(upperMethod);

  if (OWNER_ONLY_PATHS.some((pattern) => pattern.test(normalizedPath))) return "owner:manage";
  // Minting private API keys and rewriting routing profiles are privileged:
  // a developer "api" grant must not be able to do either. Writes require
  // owner, or an admin holding the api permission.
  if (normalizedPath === "/api-config" || normalizedPath.startsWith("/api-config/")) return "api:admin";
  if (!safeMethod && (normalizedPath.startsWith("/api-keys") || normalizedPath.startsWith("/routing-profiles"))) {
    return "api:admin";
  }
  if (normalizedPath === "/auth/logout" || normalizedPath === "/auth/session") return "admin:read";

  let permission = null;
  if (normalizedPath.startsWith("/users") || normalizedPath.startsWith("/wallet-detail")) permission = "users";
  else if (normalizedPath.startsWith("/pairs") || normalizedPath.startsWith("/markets")) permission = "pairs";
  else if (normalizedPath.startsWith("/orders") || normalizedPath.startsWith("/bsv-intents")) permission = "orders";
  else if (normalizedPath.startsWith("/contracts") || normalizedPath.startsWith("/chains")) permission = "contracts";
  else if (
    normalizedPath.startsWith("/api-keys") ||
    normalizedPath.startsWith("/api-config") ||
    normalizedPath.startsWith("/routing-profiles")
  ) permission = "api";
  else if (
    normalizedPath.includes("history") ||
    normalizedPath.startsWith("/ledger-audit") ||
    normalizedPath.startsWith("/ledger-stats") ||
    normalizedPath.startsWith("/profits") ||
    normalizedPath.startsWith("/le-income") ||
    normalizedPath.startsWith("/mint-burn-log")
  ) permission = "reports";

  if (!permission) return "owner:manage";
  return safeMethod ? permission : `${permission}:write`;
}

export function canAdminSessionAccess(claims, requiredPermission) {
  if (claims.role === "owner") return true;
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
