/**
 * handcashCredentials.ts — HandCash Connect app credentials, pair-atomic.
 * A complete env pair wins, else a complete admin-panel pair; an ID from
 * one source is NEVER paired with a secret from the other (see
 * handcashCredentialPairing.ts). Panel values cached briefly; saving the
 * form invalidates the cache.
 */
import { db } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { decryptPlatformSecret } from "./platformSecrets.js";
import {
  resolveHandCashCredentialPair,
  type HandCashCredentialDiagnostic,
  type ResolvedHandCashCredentials,
} from "./handcashCredentialPairing.js";

export const HANDCASH_APP_ID_KEY = "handcash_app_id";
export const HANDCASH_APP_SECRET_KEY = "handcash_app_secret";
export type { HandCashCredentialDiagnostic };
export type HandCashCredentials = ResolvedHandCashCredentials;

const CACHE_TTL_MS = 60_000;
let cachedPanelId = "";
let cachedPanelSecret = "";
let cacheExpiry = 0;

async function readPanelSetting(key: string): Promise<string> {
  const rows = await db.select().from(platformSettingsTable)
    .where(eq(platformSettingsTable.key, key));
  const value = rows[0]?.value ?? "";
  return (key === HANDCASH_APP_SECRET_KEY
    ? decryptPlatformSecret(key, value) : value).trim();
}

export async function getHandCashCredentials(): Promise<HandCashCredentials> {
  const env = {
    appId: (process.env.HANDCASH_APP_ID ?? "").trim(),
    appSecret: (process.env.HANDCASH_APP_SECRET ?? "").trim(),
  };
  // Always read the panel (cached) so the diagnostic can report both
  // sources and detect a prevented mixed pair, even when env is complete.
  if (Date.now() > cacheExpiry) {
    try {
      [cachedPanelId, cachedPanelSecret] = await Promise.all([
        readPanelSetting(HANDCASH_APP_ID_KEY),
        readPanelSetting(HANDCASH_APP_SECRET_KEY),
      ]);
      cacheExpiry = Date.now() + CACHE_TTL_MS;
    } catch {
      // Database hiccup must not crash the wallet route; keep last cache.
    }
  }
  return resolveHandCashCredentialPair(env, {
    appId: cachedPanelId, appSecret: cachedPanelSecret,
  });
}

export async function getHandCashCredentialDiagnostic(): Promise<HandCashCredentialDiagnostic> {
  return (await getHandCashCredentials()).diagnostic;
}

export function invalidateHandCashCredentialCache(): void {
  cachedPanelId = "";
  cachedPanelSecret = "";
  cacheExpiry = 0;
}
