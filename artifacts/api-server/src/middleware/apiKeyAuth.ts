import type { Request, Response, NextFunction } from "express";
import { db, pool } from "@workspace/db";
import { apiKeyHash } from "../lib/apiKeyHash.js";
import { platformSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import { timingSafeEqual } from "node:crypto";
import {
  canStoredApiKeyAccess,
  nextMinuteWindow,
  readPresentedApiKey,
} from "./apiKeyPolicy.mjs";
import {
  authenticatePersonalApiKey,
  PersonalApiKeyRateLimitError,
  sameWalletAddress,
  type PersonalApiKeyPermission,
} from "../lib/personalApiKeys.js";

export const API_KEYS_DB_KEY = "admin_api_keys_list";

const ADVISORY_LOCK_KEY = 0x4f524148_4150494b;

export interface StoredApiKey {
  id: string;
  name: string;
  type: "public" | "private";
  rateLimit: number;
  status: "active" | "revoked";
  createdAt: string;
  keyHash?: string;
  keyPreview?: string;
  calls24h?: number;
  lastUsedAt?: string | null;
  rateWindowStart?: number;
  rateWindowCount?: number;
}

interface ParsedStoredApiKeys {
  valid: StoredApiKey[];
  /** Every stored entry with any legacy plaintext `key` removed. Invalid
   * entries are preserved verbatim (minus plaintext) so a strip can never
   * silently delete records it does not understand. */
  cleaned: unknown[];
  legacyPlaintextCount: number;
}

function parseStoredApiKeys(raw: string): ParsedStoredApiKeys | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.error("apiKeyAuth: stored API key data is malformed; ignoring it");
    return null;
  }
  if (!Array.isArray(parsed)) {
    logger.error("apiKeyAuth: stored API key data is not a list; ignoring it");
    return null;
  }
  const valid: StoredApiKey[] = [];
  const cleaned: unknown[] = [];
  let legacyPlaintextCount = 0;
  for (const item of parsed) {
    if (!item || typeof item !== "object") {
      logger.warn("apiKeyAuth: skipping malformed API key entry");
      cleaned.push(item);
      continue;
    }
    // Count/strip legacy plaintext BEFORE validation: a legacy row with a
    // malformed hash must not keep its plaintext at rest forever.
    const { key: legacyPlaintext, ...rest } = item as StoredApiKey & { key?: unknown };
    if (typeof legacyPlaintext === "string" && legacyPlaintext) {
      legacyPlaintextCount++;
      if (!rest.keyPreview) rest.keyPreview = legacyPlaintext.slice(0, 8) + "\u2026";
    }
    cleaned.push(rest);
    const key = rest as Partial<StoredApiKey>;
    if (typeof key.id !== "string" || !key.id ||
        typeof key.name !== "string" ||
        (key.type !== "public" && key.type !== "private") ||
        !Number.isSafeInteger(key.rateLimit) || (key.rateLimit ?? 0) < 1 || (key.rateLimit ?? 0) > 10_000 ||
        (key.status !== "active" && key.status !== "revoked") ||
        typeof key.keyHash !== "string" || !/^[a-f0-9]{64}$/i.test(key.keyHash)) {
      logger.warn({ id: key.id }, "apiKeyAuth: skipping invalid API key entry");
      continue;
    }
    if (key.rateWindowStart !== undefined && (!Number.isSafeInteger(key.rateWindowStart) || key.rateWindowStart < 0)) {
      logger.warn({ id: key.id }, "apiKeyAuth: skipping API key with malformed rate window");
      continue;
    }
    if (key.rateWindowCount !== undefined && (!Number.isSafeInteger(key.rateWindowCount) || key.rateWindowCount < 0)) {
      logger.warn({ id: key.id }, "apiKeyAuth: skipping API key with malformed rate count");
      continue;
    }
    // Allowlist: unknown stored fields never reach callers or API responses.
    valid.push({
      id: key.id,
      name: key.name,
      type: key.type,
      rateLimit: key.rateLimit as number,
      status: key.status,
      createdAt: typeof key.createdAt === "string" ? key.createdAt : "",
      keyHash: key.keyHash,
      ...(typeof key.keyPreview === "string" ? { keyPreview: key.keyPreview } : {}),
      ...(Number.isSafeInteger(key.calls24h) ? { calls24h: key.calls24h } : {}),
      ...(typeof key.lastUsedAt === "string" || key.lastUsedAt === null ? { lastUsedAt: key.lastUsedAt } : {}),
      ...(key.rateWindowStart !== undefined ? { rateWindowStart: key.rateWindowStart } : {}),
      ...(key.rateWindowCount !== undefined ? { rateWindowCount: key.rateWindowCount } : {}),
      ...((key as { callsResetAt?: unknown }).callsResetAt !== undefined
        ? { callsResetAt: (key as { callsResetAt?: number }).callsResetAt }
        : {}),
    } as StoredApiKey);
  }
  return { valid, cleaned, legacyPlaintextCount };
}

async function readStoredApiKeysRaw(): Promise<string | null> {
  const rows = await db
    .select()
    .from(platformSettingsTable)
    .where(eq(platformSettingsTable.key, API_KEYS_DB_KEY));
  return rows.length ? rows[0].value : null;
}

/**
 * Strip legacy plaintext under the same advisory lock as mint/revoke, with a
 * re-read inside the lock. The previous unlocked read-modify-write could
 * resurrect a just-revoked key (or drop a just-minted one) when a read raced
 * a locked write. Returns the fresh valid list from inside the lock.
 */
async function stripLegacyPlaintextUnderLock(): Promise<StoredApiKey[] | null> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [ADVISORY_LOCK_KEY]);
    const raw = await readStoredApiKeysRaw();
    if (raw === null) return [];
    const parsed = parseStoredApiKeys(raw);
    if (!parsed) return [];
    if (parsed.legacyPlaintextCount > 0) {
      logger.warn(
        { count: parsed.legacyPlaintextCount },
        "apiKeyAuth: stripping legacy plaintext API keys at rest",
      );
      await db
        .insert(platformSettingsTable)
        .values({ key: API_KEYS_DB_KEY, value: JSON.stringify(parsed.cleaned) })
        .onConflictDoUpdate({
          target: platformSettingsTable.key,
          set: { value: JSON.stringify(parsed.cleaned), updatedAt: new Date() },
        });
    }
    return parsed.valid;
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [ADVISORY_LOCK_KEY]);
    } catch {}
    client.release();
  }
}

export async function loadStoredApiKeys(
  options: { stripLegacyPlaintext?: boolean } = {},
): Promise<StoredApiKey[]> {
  const raw = await readStoredApiKeysRaw();
  if (raw === null) return [];
  const parsed = parseStoredApiKeys(raw);
  if (!parsed) return [];
  if (parsed.legacyPlaintextCount > 0 && options.stripLegacyPlaintext !== false) {
    // Awaited so plaintext is actually removed; failure is logged loudly and
    // retried on the next read rather than 500ing an ordinary read path.
    try {
      const fresh = await stripLegacyPlaintextUnderLock();
      if (fresh) return fresh;
    } catch (err) {
      logger.error({ err }, "apiKeyAuth: failed to strip legacy plaintext API keys; will retry");
    }
  }
  return parsed.valid;
}

export async function saveStoredApiKeys(keys: StoredApiKey[]): Promise<void> {
  await db
    .insert(platformSettingsTable)
    .values({ key: API_KEYS_DB_KEY, value: JSON.stringify(keys) })
    .onConflictDoUpdate({
      target: platformSettingsTable.key,
      set: { value: JSON.stringify(keys), updatedAt: new Date() },
    });
}


export async function withApiKeysLock<T>(fn: (keys: StoredApiKey[]) => Promise<{ keys: StoredApiKey[]; result: T }>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [ADVISORY_LOCK_KEY]);
    // Parse raw inside the lock and merge the callback result back into the
    // cleaned list (re-audit 13 N5): saving only the valid list permanently
    // deleted invalid/unknown entries the strip path preserves, and an
    // unchanged save left legacy plaintext unstripped.
    const raw = await readStoredApiKeysRaw();
    const parsed = raw === null ? { valid: [], cleaned: [], legacyPlaintextCount: 0 } : parseStoredApiKeys(raw);
    const keys = parsed?.valid ?? [];
    const original = JSON.stringify(keys);
    const { keys: newKeys, result } = await fn(keys);
    const changed = JSON.stringify(newKeys) !== original;
    if (changed || (parsed?.legacyPlaintextCount ?? 0) > 0) {
      const byId = new Map(newKeys.map((k) => [k.id, k]));
      const seen = new Set<string>();
      const merged: unknown[] = [];
      for (const entry of parsed?.cleaned ?? []) {
        const id = entry && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined;
        if (typeof id === "string" && byId.has(id)) {
          merged.push(byId.get(id));
          seen.add(id);
        } else if (typeof id === "string" && keys.some((k) => k.id === id)) {
          // Valid entry the callback removed: drop it.
          continue;
        } else {
          merged.push(entry);
        }
      }
      for (const k of newKeys) if (!seen.has(k.id)) merged.push(k);
      await db
        .insert(platformSettingsTable)
        .values({ key: API_KEYS_DB_KEY, value: JSON.stringify(merged) })
        .onConflictDoUpdate({
          target: platformSettingsTable.key,
          set: { value: JSON.stringify(merged), updatedAt: new Date() },
        });
    }
    return result;
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1::bigint)", [ADVISORY_LOCK_KEY]);
    } catch {}
    client.release();
  }
}

const callBuffer = new Map<string, number>();
const lastUsedBuffer = new Map<string, number>();
const MAX_BUFFERED_API_KEYS = 5_000;
const FLUSH_INTERVAL_MS = 30_000;
let flushTimer: NodeJS.Timeout | null = null;

async function flushCallBuffer(): Promise<void> {
  if (callBuffer.size === 0 && lastUsedBuffer.size === 0) return;
  const callsSnapshot = new Map(callBuffer);
  const lastUsedSnapshot = new Map(lastUsedBuffer);
  callBuffer.clear();
  lastUsedBuffer.clear();
  try {
    await withApiKeysLock(async (keys) => {
      const now = Date.now();
      const updated = keys.map((k) => {
        const inc = callsSnapshot.get(k.id) ?? 0;
        const lu = lastUsedSnapshot.get(k.id);
        if (inc === 0 && lu === undefined) return k;
        const lastReset = (k as any).callsResetAt ? Number((k as any).callsResetAt) : null;
        const dayMs = 24 * 60 * 60 * 1000;
        // Also reset if clock jumped backward (NTP sync) to avoid permanently stuck counters
        const resetDue = !lastReset || now - lastReset >= dayMs || now < lastReset;
        return {
          ...k,
          calls24h: (resetDue ? 0 : k.calls24h ?? 0) + inc,
          callsResetAt: resetDue ? now : lastReset,
          lastUsedAt: lu ? new Date(lu).toISOString() : k.lastUsedAt ?? null,
        } as StoredApiKey;
      });
      return { keys: updated, result: undefined };
    });
  } catch (err) {
    logger.warn({ err }, "apiKeyAuth: failed to flush call counter");
    for (const [id, n] of callsSnapshot) callBuffer.set(id, (callBuffer.get(id) ?? 0) + n);
    for (const [id, t] of lastUsedSnapshot) lastUsedBuffer.set(id, Math.max(lastUsedBuffer.get(id) ?? 0, t));
  }
}

export function startApiKeyCounterFlusher(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => void flushCallBuffer(), FLUSH_INTERVAL_MS);
  logger.info({ intervalMs: FLUSH_INTERVAL_MS }, "API key call counter flusher started");
}

function trackCall(id: string): boolean {
  if (
    (!callBuffer.has(id) && callBuffer.size >= MAX_BUFFERED_API_KEYS) ||
    (!lastUsedBuffer.has(id) && lastUsedBuffer.size >= MAX_BUFFERED_API_KEYS)
  ) {
    return false;
  }
  callBuffer.set(id, (callBuffer.get(id) ?? 0) + 1);
  lastUsedBuffer.set(id, Date.now());
  return true;
}

let cache: { keys: StoredApiKey[]; loadedAt: number } | null = null;
const CACHE_TTL_MS = 10_000;

async function getCachedKeys(): Promise<StoredApiKey[]> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.keys;
  const keys = await loadStoredApiKeys();
  cache = { keys, loadedAt: Date.now() };
  return keys;
}

export function invalidateApiKeyCache(): void {
  cache = null;
}

function findMatchByHash(keys: StoredApiKey[], presentedHash: string): StoredApiKey | null {
  const incoming = Buffer.from(presentedHash, "hex");
  for (const k of keys) {
    if (k.status !== "active") continue;
    const expected = Buffer.from(k.keyHash ?? "", "hex");
    if (expected.length === incoming.length && timingSafeEqual(expected, incoming)) return k;
  }
  return null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      apiKey?: {
        id: string;
        name: string;
        type: "public" | "private" | "personal";
        rateLimit: number;
        permission?: PersonalApiKeyPermission;
        ownerWallet?: string;
        ownerWalletKey?: string;
      };
    }
  }
}

function requestPath(req: Request): string {
  try {
    return new URL(req.originalUrl, "http://orahdex.local").pathname.replace(/\/+$/, "") || "/";
  } catch {
    return req.path.replace(/\/+$/, "") || "/";
  }
}

function privateWalletForRequest(req: Request, path: string): string | null {
  if (path === "/api/orders" && req.method === "GET") {
    return typeof req.query.walletAddress === "string" ? req.query.walletAddress : null;
  }
  if (path.startsWith("/api/withdrawals/") && req.method === "GET") {
    return decodeURIComponent(path.slice("/api/withdrawals/".length));
  }
  if ((path === "/api/notifications" || path === "/api/social/notifications") &&
      (req.method === "GET" || req.method === "DELETE")) {
    return typeof req.query.address === "string" ? req.query.address : null;
  }
  return null;
}

function isPersonalWalletRoute(path: string, method: string): boolean {
  return (path === "/api/orders" && method === "GET") ||
    (path.startsWith("/api/withdrawals/") && method === "GET") ||
    ((path === "/api/notifications" || path === "/api/social/notifications") &&
      (method === "GET" || method === "DELETE"));
}

function tradingOrderWrite(path: string, method: string): boolean {
  return (path === "/api/orders" && method === "POST") ||
    (/^\/api\/orders\/[^/]+$/.test(path) && method === "DELETE");
}

function fullAccessWrite(path: string, method: string): boolean {
  return tradingOrderWrite(path, method) ||
    (path === "/api/withdrawals" && method === "POST") ||
    ((path === "/api/notifications" || path === "/api/social/notifications") && method === "DELETE");
}

function checkPersonalApiKeyScope(req: Request, permission: PersonalApiKeyPermission, ownerWalletKey: string): string | null {
  const path = requestPath(req);
  // Key-management operations always need their own one-time wallet proof;
  // an API key never substitutes for that challenge.
  if (path === "/api/wallet-request/challenge" || path.startsWith("/api/user/api-keys")) return null;

  if (isPersonalWalletRoute(path, req.method)) {
    const privateWallet = privateWalletForRequest(req, path);
    if (
      permission !== "full" ||
      !privateWallet ||
      !sameWalletAddress(privateWallet, ownerWalletKey)
    ) {
      return "This API key cannot access another wallet's account data.";
    }
  } else if (path.startsWith("/api/orders/") && req.method === "GET") {
    // An order-id lookup has no wallet parameter to bind to the key owner.
    return "This API key cannot access an order without wallet ownership context.";
  }

  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return null;

  const walletAddress = req.body?.walletAddress;
  if (tradingOrderWrite(path, req.method) || (permission === "full" && path === "/api/withdrawals" && req.method === "POST")) {
    if (typeof walletAddress !== "string" || !sameWalletAddress(walletAddress, ownerWalletKey)) {
      return "This API key can only be used with its owner's wallet.";
    }
  }
  if (permission === "trading" && tradingOrderWrite(path, req.method)) return null;
  if (permission === "full" && fullAccessWrite(path, req.method)) {
    if (path === "/api/notifications" || path === "/api/social/notifications") {
      const address = typeof req.query.address === "string" ? req.query.address : "";
      if (!address || !sameWalletAddress(address, ownerWalletKey)) {
        return "This API key can only be used with its owner's wallet.";
      }
    }
    return null;
  }
  return "This API key's permission does not allow this request.";
}

/**
 * Middleware that rejects any request that arrives with an API key in the
 * query string (?apiKey=...).  Keys must be sent via Authorization: Bearer
 * or the X-API-Key header so they never appear in server access logs.
 *
 * Returns HTTP 400 with an actionable message instead of silently ignoring
 * the query param, so integrators are guided to fix their clients.
 */
export function rejectQueryParamApiKey(req: Request, res: Response, next: NextFunction): void {
  if (req.query["apiKey"] ?? req.query["api_key"]) {
    res.status(400).json({
      error: "API keys must not be sent as query parameters (they appear in server logs). " +
             "Send the key in the Authorization header: Authorization: Bearer <your-key>",
    });
    return;
  }
  next();
}

/**
 * Middleware that blocks requests that have no valid API key attached.
 * Must be applied AFTER apiKeyAuth (which populates req.apiKey).
 * Explicitly whitelisted paths bypass this check.
 */
export function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  if (req.apiKey) return next();
  res.status(401).json({
    error: "API key required. Include your key in the Authorization header: Authorization: Bearer <your-key>. " +
           "Personal keys can be created in Settings → API Access.",
  });
}

export async function apiKeyAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const credential = readPresentedApiKey(req.header("x-api-key"), req.header("authorization"));
  if (credential.kind === "none") return next();
  if (credential.kind === "invalid") {
    res.status(401).json({ error: "Malformed or conflicting API key credentials." });
    return;
  }
  const presented = credential.value;

  if (presented.startsWith("orah_user_")) {
    try {
      const personalKey = await authenticatePersonalApiKey(presented);
      if (!personalKey) {
        res.status(401).json({ error: "Invalid or revoked personal API key." });
        return;
      }
      const scopeError = checkPersonalApiKeyScope(req, personalKey.permission, personalKey.ownerWalletKey);
      if (scopeError) {
        res.status(403).json({ error: scopeError });
        return;
      }
      req.apiKey = {
        id: personalKey.id,
        name: personalKey.name,
        type: "personal",
        rateLimit: personalKey.rateLimit,
        permission: personalKey.permission,
        ownerWallet: personalKey.ownerWallet,
        ownerWalletKey: personalKey.ownerWalletKey,
      };
      next();
      return;
    } catch (err) {
      if (err instanceof PersonalApiKeyRateLimitError) {
        res.setHeader("Retry-After", "60");
        res.status(429).json({ error: err.message, limit: err.limit, window: "1 minute" });
        return;
      }
      logger.error({ err }, "apiKeyAuth: personal key verification unavailable");
      res.status(503).json({ error: "Personal API key verification is temporarily unavailable. Retry shortly." });
      return;
    }
  }

  try {
    const keys = await getCachedKeys();
    const presentedHash = await apiKeyHash(presented);
    const match = findMatchByHash(keys, presentedHash);
    if (!match) {
      res.status(401).json({ error: "Invalid or revoked API key." });
      return;
    }
    {
      type AuthDecision =
        | { error: "revoked" | "scope" }
        | { error: "rate"; retryAfter: number }
        | { key: StoredApiKey };
      const result = await withApiKeysLock<AuthDecision>(async (storedKeys) => {
        const liveMatch = findMatchByHash(storedKeys, presentedHash);
        if (!liveMatch) return { keys: storedKeys, result: { error: "revoked" as const } };
        if (!canStoredApiKeyAccess(liveMatch.type, req.method)) {
          return { keys: storedKeys, result: { error: "scope" as const } };
        }
        const window = nextMinuteWindow(
          liveMatch.rateWindowStart,
          liveMatch.rateWindowCount,
          liveMatch.rateLimit,
          Date.now(),
        );
        if (!window.allowed) return { keys: storedKeys, result: { error: "rate" as const, retryAfter: window.retryAfterSeconds } };
        const updated = storedKeys.map((key) => key.id === liveMatch.id
          ? { ...key, rateWindowStart: window.windowStart, rateWindowCount: window.count }
          : key);
        return { keys: updated, result: { key: liveMatch } };
      });
      if ("error" in result) {
        if (result.error === "rate") {
          res.setHeader("Retry-After", String(result.retryAfter));
          res.status(429).json({ error: "API key request limit exceeded.", window: "1 minute" });
          return;
        }
        if (result.error === "scope") {
          res.status(403).json({ error: "This API key cannot make write requests." });
          return;
        }
        res.status(401).json({ error: "Invalid or revoked API key." });
        return;
      }
      if (!trackCall(result.key.id)) {
        res.status(503).json({ error: "API key usage tracking is at capacity. Retry shortly." });
        return;
      }
      req.apiKey = { id: result.key.id, name: result.key.name, type: result.key.type, rateLimit: result.key.rateLimit };
    }
  } catch (err) {
    logger.error({ err }, "apiKeyAuth: key lookup unavailable");
    res.status(503).json({ error: "API key verification is temporarily unavailable. Retry shortly." });
    return;
  }
  next();
}
