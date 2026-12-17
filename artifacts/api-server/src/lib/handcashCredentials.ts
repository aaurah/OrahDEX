/**
 * handcashCredentials.ts — HandCash Connect app credentials
 *
 * Resolution order: environment first, then the admin panel
 * (platform_settings keys handcash_app_id / handcash_app_secret). The panel
 * path matters because hosts inject env secrets only at process start, so an
 * operator who has no way to restart right now can still configure HandCash.
 *
 * Values from the panel are cached briefly; saving the form invalidates the
 * cache so a rotated app ID or secret is used on the next request.
 */
import { db } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { decryptPlatformSecret } from "./platformSecrets.js";

export const HANDCASH_APP_ID_KEY = "handcash_app_id";
export const HANDCASH_APP_SECRET_KEY = "handcash_app_secret";

const CACHE_TTL_MS = 60_000;

let cachedPanelId = "";
let cachedPanelSecret = "";
let cacheExpiry = 0;

async function readPanelSetting(key: string): Promise<string> {
  const rows = await db
    .select()
    .from(platformSettingsTable)
    .where(eq(platformSettingsTable.key, key));
  const value = rows[0]?.value ?? "";
  return (key === HANDCASH_APP_SECRET_KEY
    ? decryptPlatformSecret(key, value)
    : value).trim();
}

export interface HandCashCredentials {
  appId: string;
  appSecret: string;
  /** Where each value came from, for the 503 message and admin diagnostics. */
  appIdSource: "env" | "admin" | "none";
  appSecretSource: "env" | "admin" | "none";
}

export async function getHandCashCredentials(): Promise<HandCashCredentials> {
  const envId = (process.env.HANDCASH_APP_ID ?? "").trim();
  const envSecret = (process.env.HANDCASH_APP_SECRET ?? "").trim();

  let panelId = cachedPanelId;
  let panelSecret = cachedPanelSecret;

  if ((!envId || !envSecret) && Date.now() > cacheExpiry) {
    try {
      [panelId, panelSecret] = await Promise.all([
        readPanelSetting(HANDCASH_APP_ID_KEY),
        readPanelSetting(HANDCASH_APP_SECRET_KEY),
      ]);
      cachedPanelId = panelId;
      cachedPanelSecret = panelSecret;
      cacheExpiry = Date.now() + CACHE_TTL_MS;
    } catch {
      // A database hiccup must not crash the wallet route; fall back to env.
      panelId = cachedPanelId;
      panelSecret = cachedPanelSecret;
    }
  }

  const appId = envId || panelId;
  const appSecret = envSecret || panelSecret;

  return {
    appId,
    appSecret,
    appIdSource: envId ? "env" : panelId ? "admin" : "none",
    appSecretSource: envSecret ? "env" : panelSecret ? "admin" : "none",
  };
}

export function invalidateHandCashCredentialCache(): void {
  cachedPanelId = "";
  cachedPanelSecret = "";
  cacheExpiry = 0;
}
