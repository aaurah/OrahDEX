import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { db } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { like, eq, or, desc } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import {
  ADMIN_SESSION_TTL_MS,
  canAdminSessionAccess,
  isAdminSessionClaims,
  isAdminSessionUnexpired,
  requiredAdminPermission,
  type AdminSessionClaims,
} from "./adminPolicy.mjs";

const TOKEN_PREFIX = "admin_session_hash:";
const LEGACY_TOKEN_PREFIX = "admin_session:";
const TOKEN_TTL_MS = ADMIN_SESSION_TTL_MS;
const ADMIN_SESSION_VERSION = 2;
const MAX_ADMIN_SESSIONS = 1_000;

const adminTokens = new Set<string>();
const adminTokenExpirations = new Map<string, number>();
const verifiedAdminRequests = new WeakSet<Request>();

function hasTokenExpired(token: string): boolean {
  const expiresAt = adminTokenExpirations.get(token);
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return true;
  return Date.now() > expiresAt;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function purgeExpiredToken(token: string): void {
  adminTokens.delete(token);
  adminTokenExpirations.delete(token);
  void db
    .delete(platformSettingsTable)
    .where(eq(platformSettingsTable.key, `${TOKEN_PREFIX}${token}`))
    .catch((err: unknown) => {
      logger.warn({ err }, "adminAuth: failed to purge expired admin token from DB");
    });
}

export async function hydrateAdminTokens(): Promise<void> {
  try {
    const rows = await db
      .select()
      .from(platformSettingsTable)
      .where(or(
        like(platformSettingsTable.key, `${TOKEN_PREFIX}%`),
        like(platformSettingsTable.key, `${LEGACY_TOKEN_PREFIX}%`),
      ))
      .orderBy(desc(platformSettingsTable.updatedAt));
    const now = Date.now();
    let expired = 0;
    let overLimit = 0;
    for (const row of rows) {
      try {
        if (row.key.startsWith(LEGACY_TOKEN_PREFIX)) {
          await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, row.key));
          expired++;
          continue;
        }
        const parsed = JSON.parse(row.value) as {
          tokenHash?: string;
          expiresAt?: unknown;
          session?: unknown;
          sessionVersion?: unknown;
        };
        const tokenHash = parsed.tokenHash;
        const expiresAt = parsed.expiresAt;
        if (parsed.sessionVersion !== ADMIN_SESSION_VERSION ||
            typeof tokenHash !== "string" || !/^[a-f0-9]{64}$/i.test(tokenHash)) {
          await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, row.key));
          expired++;
          continue;
        }
        if (!isAdminSessionUnexpired(expiresAt, now) || !isAdminSessionClaims(parsed.session)) {
          await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, row.key));
          expired++;
        } else if (adminTokens.size >= MAX_ADMIN_SESSIONS) {
          // Keep the newest sessions and revoke overflow rows deterministically.
          await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, row.key));
          overLimit++;
        } else {
          adminTokens.add(tokenHash);
          if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
            adminTokenExpirations.set(tokenHash, expiresAt);
          }
        }
      } catch (parseErr: any) {
        // AUTH-07: malformed persisted sessions are deleted, not skipped, so
        // hydration and per-request verification cannot disagree about them.
        logger.warn({ key: row.key, err: parseErr?.message }, "adminAuth: malformed admin session row — deleting");
        await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, row.key))
          .catch((err: unknown) => {
            logger.warn({ err, key: row.key }, "adminAuth: failed to delete malformed admin session row");
          });
        expired++;
      }
    }
    logger.info({ sessions: adminTokens.size, expired, overLimit }, "adminAuth: hydrated admin sessions from DB");
  } catch (err: any) {
    logger.warn({ err: err?.message }, "adminAuth: could not hydrate tokens from DB");
  }
}

export async function generateAdminToken(session: AdminSessionClaims): Promise<string> {
  if (!isAdminSessionClaims(session)) {
    throw new Error("A valid administrator identity and role are required.");
  }
  const now = Date.now();
  for (const [hash, expiresAt] of adminTokenExpirations) {
    if (expiresAt <= now) {
      adminTokens.delete(hash);
      adminTokenExpirations.delete(hash);
    }
  }
  if (adminTokens.size >= MAX_ADMIN_SESSIONS) {
    throw new Error("Maximum number of active admin sessions reached.");
  }

  const token = randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  const expiresAt = now + TOKEN_TTL_MS;
  const key = `${TOKEN_PREFIX}${tokenHash}`;
  const value = JSON.stringify({
    tokenHash,
    createdAt: now,
    expiresAt,
    session,
    sessionVersion: ADMIN_SESSION_VERSION,
  });
  try {
    await db
      .insert(platformSettingsTable)
      .values({ key, value })
      .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
  } catch (err: any) {
    logger.warn({ err: err?.message }, "adminAuth: could not persist token to DB");
    throw new Error("Unable to persist the admin session. Please retry.");
  }
  adminTokens.add(tokenHash);
  adminTokenExpirations.set(tokenHash, expiresAt);
  return token;
}

export async function revokeAdminToken(token: string): Promise<void> {
  const tokenHash = hashToken(token);
  adminTokens.delete(tokenHash);
  adminTokenExpirations.delete(tokenHash);
  // AUTH-06: the DB row is authoritative across instances, so a failed
  // persistent deletion must surface — never report a complete logout while
  // the session may still validate elsewhere.
  try {
    await db
      .delete(platformSettingsTable)
      .where(eq(platformSettingsTable.key, `${TOKEN_PREFIX}${tokenHash}`));
  } catch (err) {
    logger.warn({ err }, "adminAuth: failed to revoke admin session in DB");
    throw new Error("Admin session revocation could not be confirmed. Please retry logout.");
  }
}

export async function revokeAllAdminTokens(): Promise<void> {
  await db
    .delete(platformSettingsTable)
    .where(or(
      like(platformSettingsTable.key, `${TOKEN_PREFIX}%`),
      like(platformSettingsTable.key, `${LEGACY_TOKEN_PREFIX}%`),
    ));
  adminTokens.clear();
  adminTokenExpirations.clear();
}

export async function revokeAdminSessionsForPrincipal(principal: string): Promise<void> {
  const rows = await db
    .select({ key: platformSettingsTable.key, value: platformSettingsTable.value })
    .from(platformSettingsTable)
    .where(like(platformSettingsTable.key, `${TOKEN_PREFIX}%`));
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as { tokenHash?: unknown; session?: unknown };
      if (!isAdminSessionClaims(parsed.session) || parsed.session.principal !== principal) continue;
      await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, row.key));
      if (typeof parsed.tokenHash === "string") {
        adminTokens.delete(parsed.tokenHash);
        adminTokenExpirations.delete(parsed.tokenHash);
      }
    } catch (err) {
      logger.warn({ err, key: row.key }, "adminAuth: failed to revoke sessions for administrator");
      throw err;
    }
  }
}

type PersistedTokenStatus = "valid" | "missing" | "invalid" | "unavailable";

async function verifyPersistedAdminToken(
  tokenHash: string,
): Promise<{ status: PersistedTokenStatus; session?: AdminSessionClaims }> {
  const key = `${TOKEN_PREFIX}${tokenHash}`;
  try {
    const rows = await db
      .select({ value: platformSettingsTable.value })
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, key))
      .limit(1);
    const row = rows[0];
    if (!row) return { status: "missing" };

    let parsed: {
      tokenHash?: unknown;
      expiresAt?: unknown;
      session?: unknown;
      sessionVersion?: unknown;
    };
    try {
      parsed = JSON.parse(row.value) as {
        tokenHash?: unknown;
        expiresAt?: unknown;
        session?: unknown;
        sessionVersion?: unknown;
      };
    } catch {
      await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, key));
      return { status: "invalid" };
    }

    const expiresAt = parsed.expiresAt;
    if (parsed.sessionVersion !== ADMIN_SESSION_VERSION ||
        parsed.tokenHash !== tokenHash || !isAdminSessionUnexpired(expiresAt) ||
        !isAdminSessionClaims(parsed.session)) {
      await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, key));
      adminTokens.delete(tokenHash);
      adminTokenExpirations.delete(tokenHash);
      return { status: "invalid" };
    }

    // The database row is authoritative so sessions can be created and revoked
    // consistently across API instances, not only in the process-local cache.
    adminTokens.add(tokenHash);
    adminTokenExpirations.set(tokenHash, expiresAt);
    return { status: "valid", session: parsed.session };
  } catch (err) {
    logger.warn({ err }, "adminAuth: persisted session verification failed");
    return { status: "unavailable" };
  }
}

function hasMatchingAdminToken(token: string): boolean {
  const incoming = Buffer.from(hashToken(token));
  // Dummy buffer used when lengths differ so timingSafeEqual always runs
  // (prevents early short-circuit that leaks token-length timing info).
  const dummy = Buffer.alloc(incoming.length);
  let found = false;
  for (const candidate of adminTokens) {
    const expected = Buffer.from(candidate);
    if (incoming.length === expected.length) {
      if (timingSafeEqual(incoming, expected)) found = true;
    } else {
      timingSafeEqual(incoming, dummy); // constant-time no-op
    }
  }
  return found;
}

function adminRelativePath(req: Request): string {
  const base = req.baseUrl || "";
  const path = req.path || "/";
  if (base.toLowerCase().endsWith("/admin")) return path;
  return path.replace(/^\/admin(?=\/|$)/i, "") || "/";
}

export async function requireAdminToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (verifiedAdminRequests.has(req)) {
    // Token already verified for this request, but mount stripping can make
    // the same request classify differently at a later layer (e.g. an
    // /admin gate seeing "/support/settings" vs a nested router seeing
    // "/settings"). Re-check the role policy for the path as classified
    // here instead of inheriting the earlier layer's decision blindly.
    const session = req.adminSession;
    const requiredPermission = requiredAdminPermission(req.method, adminRelativePath(req));
    if (!session || !canAdminSessionAccess(session, requiredPermission)) {
      res.status(403).json({ error: "Your administrator role does not allow this action." });
      return;
    }
    next();
    return;
  }

  // Admin credentials are cookie-only; never accept a bearer token readable by page scripts.
  const cookieToken  = (req.cookies as Record<string, string> | undefined)?.admin_session ?? "";
  const token        = cookieToken;

  if (!token) {
    res.status(401).json({ error: "Admin authentication required." });
    return;
  }
  const tokenHash = hashToken(token);
  if (hasMatchingAdminToken(token) && hasTokenExpired(tokenHash)) {
    purgeExpiredToken(tokenHash);
    res.status(401).json({ error: "Admin session expired. Please log in again." });
    return;
  }
  const persisted = await verifyPersistedAdminToken(tokenHash);
  if (persisted.status === "unavailable") {
    res.status(503).json({ error: "Admin session verification is temporarily unavailable." });
    return;
  }
  if (persisted.status !== "valid" || !persisted.session) {
    res.status(401).json({ error: "Admin session expired or revoked. Please log in again." });
    return;
  }
  const requiredPermission = requiredAdminPermission(req.method, adminRelativePath(req));
  if (!canAdminSessionAccess(persisted.session, requiredPermission)) {
    res.status(403).json({ error: "Your administrator role does not allow this action." });
    return;
  }
  req.adminSession = persisted.session;
  verifiedAdminRequests.add(req);
  next();
}

/** Resolve a valid admin session from a raw session token, including role checks by caller. */
export async function getAdminSessionFromToken(token: unknown): Promise<AdminSessionClaims | null> {
  if (typeof token !== "string" || token.length === 0) return null;
  const tokenHash = hashToken(token);
  if (hasMatchingAdminToken(token) && hasTokenExpired(tokenHash)) {
    purgeExpiredToken(tokenHash);
    return null;
  }
  const persisted = await verifyPersistedAdminToken(tokenHash);
  return persisted.status === "valid" ? persisted.session ?? null : null;
}

export async function isValidAdminToken(token: unknown): Promise<boolean> {
  if (typeof token !== "string" || token.length === 0) return false;
  const tokenHash = hashToken(token);
  if (hasMatchingAdminToken(token) && hasTokenExpired(tokenHash)) {
    purgeExpiredToken(tokenHash);
    return false;
  }
  return (await verifyPersistedAdminToken(tokenHash)).status === "valid";
}

/**
 * Shared cookie options for the admin_session HttpOnly cookie.
 * Export allows admin.ts to set the cookie with consistent options.
 */
export const ADMIN_COOKIE_NAME = "admin_session";
export const ADMIN_COOKIE_TTL_MS = TOKEN_TTL_MS;

declare global {
  namespace Express {
    interface Request {
      adminSession?: AdminSessionClaims;
    }
  }
}
