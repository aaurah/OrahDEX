import crypto from "node:crypto";
import { pool } from "@workspace/db";
import { verifyWalletMessageSignature } from "./walletAuth.js";
import {
  DISABLED_FINANCIAL_ACTIONS,
  unverifiedPathDecision,
} from "./unverifiedMoneyPaths.mjs";

export type WalletRequestResource =
  | "withdrawal-history"
  | "notifications"
  | "social-notifications"
  | "personal-api-keys"
  | "trade-execution-events"
  | "financial-action"
  | "connect-session"
  | "internal-wallet"
  | "stripe-order-delete";

const FINANCIAL_ACTIONS = new Set([
  "options.order",
  "options.exercise",
  "options.cancel",
  "prediction.bet",
  "prediction.claim",
  "copy.deposit",
  "copy.withdraw",
  "lightning.withdraw",
  "lightning.claim",
  "orders.recover-evm",
  "orders.retry-sync",
  "orders.activate-recovered-evm",
  "provider-swap.create",
  "provider-swap.status",
]);

type WalletRequestMethod = "GET" | "POST" | "PUT" | "DELETE";

interface StoredWalletRequestChallenge {
  wallet: string;
  resource: WalletRequestResource;
  method: WalletRequestMethod;
  path: string;
  context?: string;
  message: string;
  expiresAt: number;
}

const CHALLENGE_PREFIX = "wallet_request_challenge:";
const CHALLENGE_TTL_MS = 2 * 60 * 1000;

function normalizeWallet(walletAddress: string): string {
  const trimmed = walletAddress.trim();
  // EVM addresses are case-insensitive. BSV Base58 and Solana public keys are
  // case-sensitive, so preserve their exact wallet-provided representation.
  return /^0x[0-9a-fA-F]{40}$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function targetPath(resource: WalletRequestResource, wallet: string, resourceId?: string): string {
  switch (resource) {
    case "withdrawal-history":
      return `/withdrawals/${encodeURIComponent(wallet)}`;
    case "notifications":
      return "/notifications";
    case "social-notifications":
      return "/social/notifications";
    case "personal-api-keys":
      return resourceId
        ? `/user/api-keys/${encodeURIComponent(resourceId)}`
        : "/user/api-keys";
    case "trade-execution-events":
      if (!resourceId || !/^(order|bsv_intent|evm_to_bsv_swap|provider_swap)\/[a-zA-Z0-9_-]{1,128}$/.test(resourceId)) {
        throw new Error("A valid trade execution ID is required.");
      }
      return `/trade-execution/${resourceId}`;
    case "financial-action":
      return "/financial-action";
    case "connect-session":
      if (!resourceId || !/^[a-f0-9]{64}$/.test(resourceId)) {
        throw new Error("A valid connect-session token is required.");
      }
      return `/connect-session/${resourceId}`;
    case "internal-wallet":
      if (resourceId !== "evm" && resourceId !== "bsv") {
        throw new Error("A valid internal wallet kind is required.");
      }
      return `/user/${resourceId}-wallet`;
    case "stripe-order-delete":
      if (!resourceId || resourceId.length > 128) {
        throw new Error("A valid Stripe order ID is required.");
      }
      return `/stripe/orders/${encodeURIComponent(resourceId)}`;
  }
}

function isAllowedMethod(resource: WalletRequestResource, method: string, resourceId?: string): method is WalletRequestMethod {
  if (resource === "withdrawal-history") return method === "GET";
  if (resource === "financial-action") return method === "POST" && !resourceId;
  if (resource === "connect-session") return method === "PUT" && typeof resourceId === "string" && /^[a-f0-9]{64}$/.test(resourceId);
  if (resource === "internal-wallet") return (method === "GET" || method === "POST") && (resourceId === "evm" || resourceId === "bsv");
  if (resource === "stripe-order-delete") return method === "DELETE" && !!resourceId && resourceId.length <= 128;
  if (resource === "personal-api-keys") {
    if (method === "DELETE") return typeof resourceId === "string" && /^uak_[a-f0-9]{32}$/.test(resourceId);
    return (method === "GET" || method === "POST") && !resourceId;
  }
  if (resource === "trade-execution-events") {
    return method === "GET" && typeof resourceId === "string" && resourceId.length > 0 && resourceId.length <= 256;
  }
  if (resourceId) return false;
  return method === "GET" || method === "DELETE";
}

/** AUTH-03: canonical context binding a QR pairing to chain + wallet type. */
export function connectSessionRequestContext(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Connect-session details are required.");
  }
  const { chain, walletType } = input as Record<string, unknown>;
  if (typeof chain !== "string" || !/^(BSV|EVM|ETH|SOL)$/.test(chain)) {
    throw new Error("Connect-session chain is invalid.");
  }
  if (typeof walletType !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(walletType)) {
    throw new Error("Connect-session wallet type is invalid.");
  }
  return JSON.stringify({ chain, walletType });
}

/** Stable, bounded request context used for wallet-signed financial actions. */
export function financialActionRequestContext(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Financial action details are required.");
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length < 2 || entries.length > 12) {
    throw new Error("Financial action details are invalid.");
  }

  const normalized: Record<string, string> = {};
  for (const [key, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key) || typeof value !== "string" || value.length > 300) {
      throw new Error("Financial action details are invalid.");
    }
    normalized[key] = value;
  }
  if (!FINANCIAL_ACTIONS.has(normalized.action ?? "")) {
    throw new Error("Unsupported financial action.");
  }
  // Re-audit 15 A1: hard-disabled surfaces must not mint (or consume) a
  // single-use challenge. This runs before challenge issuance and before
  // the DELETE that consumes a challenge in verify, so no nonce is burned.
  // Preserved exits (options.cancel) are not in the disabled map.
  const disabledSurface = DISABLED_FINANCIAL_ACTIONS[normalized.action ?? ""];
  if (disabledSurface) {
    const decision = unverifiedPathDecision(disabledSurface);
    throw new Error(`${decision.code}: ${decision.error}`);
  }

  const context = JSON.stringify(normalized);
  if (context.length > 1_000) throw new Error("Financial action details are too long.");
  return context;
}

export async function issueWalletRequestChallenge(params: {
  walletAddress: string;
  resource: WalletRequestResource;
  method: string;
  resourceId?: string;
  context?: string;
}): Promise<{ challengeId: string; message: string }> {
  const wallet = normalizeWallet(params.walletAddress);
  const method = params.method.toUpperCase();
  if (!wallet || !isAllowedMethod(params.resource, method, params.resourceId)) {
    throw new Error("Unsupported wallet authorization request.");
  }
  if (params.resource === "personal-api-keys") {
    if (method === "POST" && (!params.context || params.context.length > 1_000)) {
      throw new Error("Key creation details are required for wallet authorization.");
    }
    if (method !== "POST" && params.context !== undefined) {
      throw new Error("Unexpected wallet authorization context.");
    }
  } else if (params.resource === "financial-action") {
    if (!params.context || params.context.length > 1_000) {
      throw new Error("Financial action details are required.");
    }
  } else if (params.resource === "connect-session") {
    if (!params.context || params.context.length > 300) {
      throw new Error("Connect-session details are required for wallet authorization.");
    }
  } else if (params.context !== undefined) {
    throw new Error("Unexpected wallet authorization context.");
  }

  const challengeId = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  const path = targetPath(params.resource, wallet, params.resourceId);
  const message = [
    "Authorize OrahDEX account access",
    `Wallet: ${wallet}`,
    `Action: ${method} ${path}`,
    ...(params.context ? [`Request: ${params.context}`] : []),
    `Nonce: ${crypto.randomBytes(24).toString("hex")}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
    "",
    params.resource === "personal-api-keys"
      ? "This signature authorizes only the displayed API-key management action. It does not approve a blockchain transaction."
      : params.resource === "financial-action"
        ? "This signature authorizes only the displayed financial action. It does not approve a blockchain transaction."
        : "This signature only authorizes the displayed read or notification action. It does not approve a transaction.",
  ].join("\n");
  const value: StoredWalletRequestChallenge = {
    wallet, resource: params.resource, method, path, context: params.context, message, expiresAt,
  };

  await pool.query(
    `DELETE FROM platform_settings
     WHERE key LIKE $1
       AND updated_at < NOW() - INTERVAL '10 minutes'`,
    [`${CHALLENGE_PREFIX}%`],
  );
  await pool.query(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`${CHALLENGE_PREFIX}${challengeId}`, JSON.stringify(value)],
  );

  return { challengeId, message };
}

export async function verifyWalletRequestProof(params: {
  walletAddress: string;
  resource: WalletRequestResource;
  method: string;
  challengeId: string | undefined;
  signature: string | undefined;
  resourceId?: string;
  context?: string;
}): Promise<void> {
  if (!params.challengeId || !params.signature) {
    throw new Error("Wallet signature proof is required.");
  }
  const wallet = normalizeWallet(params.walletAddress);
  const method = params.method.toUpperCase();
  if (!isAllowedMethod(params.resource, method, params.resourceId)) {
    throw new Error("Unsupported wallet authorization request.");
  }
  if (params.resource === "personal-api-keys") {
    if (method === "POST" && (!params.context || params.context.length > 1_000)) {
      throw new Error("Key creation details are required for wallet authorization.");
    }
    if (method !== "POST" && params.context !== undefined) {
      throw new Error("Unexpected wallet authorization context.");
    }
  } else if (params.resource === "financial-action") {
    if (!params.context || params.context.length > 1_000) {
      throw new Error("Financial action details are required.");
    }
  } else if (params.resource === "connect-session") {
    if (!params.context || params.context.length > 300) {
      throw new Error("Connect-session details are required for wallet authorization.");
    }
  } else if (params.context !== undefined) {
    throw new Error("Unexpected wallet authorization context.");
  }

  // DELETE ... RETURNING makes the challenge single-use even with concurrent requests.
  const result = await pool.query<{ value: string }>(
    `DELETE FROM platform_settings
     WHERE key = $1
     RETURNING value`,
    [`${CHALLENGE_PREFIX}${params.challengeId}`],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Wallet authorization expired or was already used.");

  const stored = JSON.parse(row.value) as StoredWalletRequestChallenge;
  const expectedPath = targetPath(params.resource, wallet, params.resourceId);
  if (
    stored.expiresAt < Date.now() ||
    stored.wallet !== wallet ||
    stored.resource !== params.resource ||
    stored.method !== method ||
    stored.path !== expectedPath ||
    stored.context !== params.context
  ) {
    throw new Error("Wallet authorization does not match this request.");
  }
  verifyWalletMessageSignature(wallet, stored.message, params.signature);
}

export async function verifyFinancialActionProof(params: {
  walletAddress: string;
  context: Record<string, string>;
  challengeId: string | undefined;
  signature: string | undefined;
}): Promise<void> {
  await verifyWalletRequestProof({
    walletAddress: params.walletAddress,
    resource: "financial-action",
    method: "POST",
    context: financialActionRequestContext(params.context),
    challengeId: params.challengeId,
    signature: params.signature,
  });
}
