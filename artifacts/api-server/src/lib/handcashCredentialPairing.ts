/**
 * Pair-atomic HandCash Connect credential resolution.
 *
 * Official docs (https://docs.handcash.io, read 2026-12-29): legacy
 * HandCash Connect is a cloud API where the server holds appId + appSecret
 * from one Developer Dashboard app, the user authorizes, and the server
 * signs profile calls; USER_PUBLIC_PROFILE is checked via
 * Connect.getPermissions. Current docs lead with the BRC-100 wallet
 * (no app secret) and state legacy Connect is not covered there, so this
 * path must at minimum never pair an ID from one source with a secret
 * from another: env ID + admin-panel secret from different apps passes
 * the auth-url step (ID only) then fails the signed profile call 401/403.
 */
import { createHash } from "node:crypto";

export interface HandCashCredentialPairInput {
  appId: string;
  appSecret: string;
}

export interface HandCashCredentialDiagnostic {
  configured: boolean;
  /** Complete pair source actually used, or "none" when no complete pair. */
  source: "env" | "admin" | "none";
  env: { appIdPresent: boolean; appSecretPresent: boolean; complete: boolean };
  admin: { appIdPresent: boolean; appSecretPresent: boolean; complete: boolean };
  /** True when a mixed env/admin pair would previously have been used. */
  mixedPairPrevented: boolean;
  /** SHA-256 prefix of the selected app ID only; never any secret material. */
  appIdFingerprint: string | null;
  requiredPermission: "USER_PUBLIC_PROFILE";
  docs: "https://docs.handcash.io";
}

export interface ResolvedHandCashCredentials {
  appId: string;
  appSecret: string;
  appIdSource: "env" | "admin" | "none";
  appSecretSource: "env" | "admin" | "none";
  diagnostic: HandCashCredentialDiagnostic;
}

const clean = (v: string | undefined) => (v ?? "").trim();

export function handCashAppIdFingerprint(appId: string): string | null {
  const id = clean(appId);
  if (!id) return null;
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

export function resolveHandCashCredentialPair(
  env: HandCashCredentialPairInput,
  admin: HandCashCredentialPairInput,
): ResolvedHandCashCredentials {
  const e = { appId: clean(env.appId), appSecret: clean(env.appSecret) };
  const a = { appId: clean(admin.appId), appSecret: clean(admin.appSecret) };
  const envComplete = Boolean(e.appId && e.appSecret);
  const adminComplete = Boolean(a.appId && a.appSecret);
  // Old behaviour: envId || panelId paired with envSecret || panelSecret.
  const oldIdSource = e.appId ? "env" : a.appId ? "admin" : "none";
  const oldSecretSource = e.appSecret ? "env" : a.appSecret ? "admin" : "none";
  const mixedPairPrevented =
    oldIdSource !== "none" && oldSecretSource !== "none" && oldIdSource !== oldSecretSource;

  const selected = envComplete
    ? { ...e, source: "env" as const }
    : adminComplete
      ? { ...a, source: "admin" as const }
      : { appId: "", appSecret: "", source: "none" as const };

  return {
    appId: selected.appId,
    appSecret: selected.appSecret,
    appIdSource: selected.source,
    appSecretSource: selected.source,
    diagnostic: {
      configured: selected.source !== "none",
      source: selected.source,
      env: { appIdPresent: Boolean(e.appId), appSecretPresent: Boolean(e.appSecret), complete: envComplete },
      admin: { appIdPresent: Boolean(a.appId), appSecretPresent: Boolean(a.appSecret), complete: adminComplete },
      mixedPairPrevented,
      appIdFingerprint: handCashAppIdFingerprint(selected.appId),
      requiredPermission: "USER_PUBLIC_PROFILE",
      docs: "https://docs.handcash.io",
    },
  };
}
