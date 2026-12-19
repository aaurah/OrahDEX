export type AdminRole = "owner" | "admin" | "developer" | "moderator" | "analyst" | "viewer";

export interface AdminSessionClaims {
  principal: string;
  role: AdminRole;
  permissions: string[];
}

export const ADMIN_SESSION_TTL_MS: number;
export const ADMIN_RECORD_PERMISSIONS: readonly ["users", "pairs", "orders", "api", "contracts", "reports"];
export function isPublicAdminAuthRoute(method: string, path: string): boolean;
export function adminCookieSecure(env?: Record<string, string | undefined>): boolean;
export function isAdminSessionUnexpired(expiresAt: unknown, now?: number): expiresAt is number;
export function isAdminRole(value: unknown): value is AdminRole;
export function isAdminSessionClaims(value: unknown): value is AdminSessionClaims;
export function permissionsForAdminRecord(role: unknown, selected: unknown): string[];
export function requiredAdminPermission(method: string, path: string): string;
export function canAdminSessionAccess(claims: AdminSessionClaims, requiredPermission: string): boolean;
