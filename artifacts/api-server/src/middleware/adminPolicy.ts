export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export type AdminRole = "owner" | "admin" | "developer" | "moderator" | "analyst" | "viewer";

export interface AdminSessionClaims {
  principal: string;
  role: AdminRole;
  permissions: string[];
}

export const ADMIN_RECORD_PERMISSIONS = ["users", "pairs", "orders", "api", "contracts", "reports"] as const;

const ROLE_CAPABILITIES: Record<Exclude<AdminRole, "owner">, readonly string[]> = {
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
  /^\/db-sync(?:\/|$)/,
  /^\/arb-bot\/(?:toggle|reset-stats)(?:\/|$)/,
  /^\/le-sync(?:\/|$)/,
];

export function isAdminSessionUnexpired(expiresAt: unknown, now = Date.now()): expiresAt is number {
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now;
}

export function isAdminRole(value: unknown): value is AdminRole {
  return value === "owner" || value === "admin" || value === "developer" ||
    value === "moderator" || value === "analyst" || value === "viewer";
}

export function isAdminSessionClaims(value: unknown): value is AdminSessionClaims {
  if (!value || typeof value !== "object") return false;
  const claims = value as Partial<AdminSessionClaims>;
  return typeof claims.principal === "string" && claims.principal.length > 0 &&
    isAdminRole(claims.role) && Array.isArray(claims.permissions) &&
    claims.permissions.every((permission) => typeof permission === "string");
}

export function permissionsForAdminRecord(role: unknown, selected: unknown): string[] {
  if (role === "owner" || role === "superadmin" || !Array.isArray(selected)) return [];
  const capabilities = ROLE_CAPABILITIES[isAdminRole(role) && role !== "owner" ? role : "viewer"];
  const allowed = new Set<string>(capabilities);
  const picked = new Set(selected.filter((permission): permission is string =>
    typeof permission === "string" && ADMIN_RECORD_PERMISSIONS.includes(permission as typeof ADMIN_RECORD_PERMISSIONS[number])
  ));
  return [...picked].filter((permission) => allowed.has(permission));
}

export function requiredAdminPermission(method: string, path: string): string {
  const normalizedPath = path.toLowerCase().replace(/\/+$/, "") || "/";
  const upperMethod = method.toUpperCase();

  if (OWNER_ONLY_PATHS.some((pattern) => pattern.test(normalizedPath))) return "owner:manage";
  if (normalizedPath === "/auth/logout" || normalizedPath === "/auth/session") return "admin:read";

  if (normalizedPath.startsWith("/users") || normalizedPath.startsWith("/wallet-detail")) return "users";
  if (normalizedPath.startsWith("/pairs") || normalizedPath.startsWith("/markets")) return "pairs";
  if (normalizedPath.startsWith("/orders") || normalizedPath.startsWith("/bsv-intents")) return "orders";
  if (normalizedPath.startsWith("/contracts") || normalizedPath.startsWith("/chains")) return "contracts";
  if (
    normalizedPath.startsWith("/api-keys") ||
    normalizedPath.startsWith("/api-config") ||
    normalizedPath.startsWith("/routing-profiles")
  ) return "api";
  if (
    normalizedPath.includes("history") ||
    normalizedPath.startsWith("/ledger-audit") ||
    normalizedPath.startsWith("/ledger-stats") ||
    normalizedPath.startsWith("/profits") ||
    normalizedPath.startsWith("/le-income") ||
    normalizedPath.startsWith("/mint-burn-log")
  ) return "reports";

  return ["GET", "HEAD", "OPTIONS"].includes(upperMethod) ? "admin:read" : "owner:manage";
}

export function canAdminSessionAccess(
  claims: AdminSessionClaims,
  requiredPermission: string,
): boolean {
  if (claims.role === "owner") return true;
  if (requiredPermission === "admin:read") return true;
  if (requiredPermission === "owner:manage") return false;
  return claims.permissions.includes(requiredPermission);
}
