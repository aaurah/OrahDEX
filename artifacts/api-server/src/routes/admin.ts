import { spotGateDecision } from "../lib/spotTradingFlags.mjs";
import { Router } from "express";
import crypto from "node:crypto";
import { BoundedMap } from "../lib/boundedMap.js";
import { AdminWalletChallengeStore } from "../lib/adminWalletChallengeStore.js";
import { db, pool } from "@workspace/db";
import { getWatcherState, getWatcherSummary } from "../lib/errorWatcher.js";

import {
  ADMIN_COOKIE_NAME,
  ADMIN_COOKIE_TTL_MS,
  generateAdminToken,
  revokeAdminToken,
  revokeAllAdminTokens,
  revokeAdminSessionsForPrincipal,
  requireAdminToken,
} from "../middleware/adminAuth.js";
import {
  adminCookieSecure,
  canAdminSessionAccess,
  isPublicAdminAuthRoute,
  isAdminRole,
  permissionsForAdminRecord,
  requiredAdminPermission,
  type AdminRole,
  type AdminSessionClaims,
} from "../middleware/adminPolicy.mjs";
import { adminAuthRateLimiter } from "../middleware/adminAuthRateLimit.mjs";
import { consumeAdminTotpCode } from "../lib/adminTotp.js";
import { invalidateHandCashCredentialCache, getHandCashCredentialDiagnostic } from "../lib/handcashCredentials.js";
import { marketsTable, platformSettingsTable, adminEmailsTable, ordersTable, tradesTable, walletsTable, leSwapsTable, routingProfilesTable, keeperEarningsTable } from "@workspace/db/schema";
import { invalidatePairConfigCache } from "../lib/hybridRouter.js";
import { invalidateCnKeyCache } from "../lib/changenow.js";
import { invalidateSzKeyCache } from "../lib/swapzone.js";
import { invalidateLetsExchangeCredentialCache } from "../lib/lePriceCache.js";
import { encryptPlatformSecret, decryptPlatformSecret, decryptPlatformSecretMigrating } from "../lib/platformSecrets.js";
import { eq, asc, desc, and, sql, ne, isNotNull, or, like, ilike, sum, gte, gt, inArray } from "drizzle-orm";
import { getOrCreateWallet, fetchWalletBalance, privKeyToWif, privKeyToAddress, privKeyToPubKey, buildAndBroadcastBsvTx, isBsvAddress } from "../lib/bsvWallet.js";
import { EXCHANGE_MARKET_TYPES, exchangeMarketScope, getExchangePairCounts } from "../lib/marketPairCounts.js";
import {
  migrateStoredBsvWalletEncryption,
  preflightStoredBsvWalletReencryption,
} from "../lib/internalBsvWallet.js";
import { getEvmHotWalletAddress, getOrCreateEvmHotWallet } from "../lib/exchangeHotWallet.js";
import { createPublicClient, createWalletClient, http as viemHttp, parseEther, formatEther, isAddress, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { sendMail, testSmtpConnection, getSmtpStatus, autoSetupTestEmail } from "../lib/mailer.js";
import { updateMarketPrices, syncAllLEPairs } from "../lib/priceUpdater.js";
import { processWithdrawal, normalizeWithdrawalAmount, dwMinConfirmations } from "../lib/withdrawalProcessor.js";
import { withdrawalEnvelopeDecision } from "../lib/dwPolicy.mjs";
import {
  lockAndDailyWithdrawalUsage, reserveWithdrawalAttempt,
  makeBroadcastGuard, markAttemptState, applyProcessResult,
} from "../lib/withdrawalAttempts.js";
import { normalizeLedgerAddress, normalizeLedgerAmount } from "../lib/ledger.js";
import { requirePrivilegedLedgerPolicy } from "../lib/privilegedLedgerPolicy.mjs";
import {
  applyPrivilegedLedgerMutation,
  ensurePrivilegedLedgerAuditTable,
  insertPrivilegedLedgerAudit,
  insertPrivilegedTreasuryAudit,
  updatePrivilegedTreasuryAudit,
} from "../lib/privilegedLedgerMutation.js";
import { logger } from "../lib/logger.js";
import { parseUnits, mulDiv, pow10 } from "../lib/money.js";
import {
  buildFilterFunction,
  WATCHED_CONTRACTS,
  TOPIC_HTLC_LOCKED,
  TOPIC_HTLC_REVEALED,
  TOPIC_HTLC_REFUNDED,
  TOPIC_ESCROW_RELEASED,
  logTopics,
} from "../lib/evmWebhook.js";
import { getAllChains, saveCustomChain, removeCustomChain } from "../lib/chainRegistry.js";
import {
  getEvmOrderbookLockReadinessDiagnostic,
  getEvmOrderbookRelayerPreflight,
} from "../lib/evmOrderbookEscrow.js";
import {
  DEFAULT_EXCHANGE_CONTRACT_REGISTRY,
  sanitizeExchangeContractRecord,
  type ExchangeContractRecord,
} from "../lib/exchangeContractRegistry.js";

/* ─── SERVICE STATE TRACKING ─────────────────────────────────────────────── */
export { serviceState } from "../lib/serviceState.js";
import { serviceState, logIncident } from "../lib/serviceState.js";

export function recordServiceEvent(service: string, level: "info"|"warn"|"error", msg: string) {
  logIncident(level, service, msg);
}

const router = Router();

// Treat the admin API as private by default. Keep only the login and
// authentication-challenge endpoints public; route-level checks below remain
// useful defense in depth for especially sensitive operations.
router.use((req, res, next) => {
  if (isPublicAdminAuthRoute(req.method, req.path)) {
    next();
    return;
  }
  requireAdminToken(req, res, () => {
    const session = req.adminSession;
    if (!session) {
      res.status(401).json({ error: "Admin authentication required." });
      return;
    }
    const requiredPermission = requiredAdminPermission(req.method, req.path);
    if (!canAdminSessionAccess(session, requiredPermission)) {
      res.status(403).json({ error: "Your administrator role does not allow this action." });
      return;
    }
    next();
  });
});

/* ─── EVM SIGNATURE RECOVERY ─────────────────────────────────────────────── */

function hashPersonalMessage(message: string): Uint8Array {
  const prefix = `\x19Ethereum Signed Message:\n${Buffer.byteLength(message, "utf8")}`;
  const buf = Buffer.concat([Buffer.from(prefix, "utf8"), Buffer.from(message, "utf8")]);
  return keccak_256(buf);
}

function recoverEthAddress(message: string, sigHex: string): string {
  const sigStr = sigHex.startsWith("0x") ? sigHex.slice(2) : sigHex;
  // AUTH-R10: Buffer.from(hex) silently truncates non-hex input; require
  // exact hex and a canonical recovery id instead of coercing garbage.
  if (!/^[0-9a-fA-F]{130}$/.test(sigStr)) throw new Error("Invalid signature length");
  const rBytes = Buffer.from(sigStr.slice(0, 64), "hex");
  const sBytes = Buffer.from(sigStr.slice(64, 128), "hex");
  const v = parseInt(sigStr.slice(128, 130), 16);
  if (v !== 0 && v !== 1 && v !== 27 && v !== 28) throw new Error("Invalid signature recovery id");
  const recovery = v >= 27 ? v - 27 : v;
  const msgHash = hashPersonalMessage(message);

  // noble-secp256k1 v3 'recovered' format: [recovery_bit(1), r(32), s(32)]
  const recoveredSig = new Uint8Array(65);
  recoveredSig[0] = recovery;
  recoveredSig.set(rBytes, 1);
  recoveredSig.set(sBytes, 33);

  // Returns compressed public key (33 bytes); prehash:false because msgHash is already keccak256
  const compressedPubKey = secp.recoverPublicKey(recoveredSig, msgHash, { prehash: false });
  // Expand to uncompressed (65 bytes: 0x04 + x + y)
  const uncompressedPubKey = secp.Point.fromBytes(compressedPubKey).toBytes(false);
  // Derive Ethereum address: keccak256(x || y), take last 20 bytes
  const pubKeyBytes = uncompressedPubKey.slice(1);
  const hash = keccak_256(pubKeyBytes);
  return "0x" + Buffer.from(hash).slice(-20).toString("hex");
}

/* ─── WALLET AUTH NONCES (in-memory) ─────────────────────────────────────── */

const pendingNonces = new AdminWalletChallengeStore();
const pendingTotpChallenges = new BoundedMap<string, {
  expiresAt: number;
  session: AdminSessionClaims;
  /** AUTH-R10: bound to the IP that passed the first factor, with a
   * per-challenge attempt cap (IP rate limits alone are distributable). */
  clientIp: string;
  attempts: number;
}>(10_000);
const MAX_TOTP_CHALLENGE_ATTEMPTS = 5;
setInterval(() => {
  const now = Date.now();
  pendingNonces.sweep(now);
  for (const [challengeId, challenge] of pendingTotpChallenges.entries()) {
    if (challenge.expiresAt < now) pendingTotpChallenges.delete(challengeId);
  }
}, 5 * 60 * 1000);

/* ─── AUTH ENDPOINT RATE LIMITER ─────────────────────────────────────────── */
// Protects POST /auth, POST /auth/totp, and POST /auth/wallet from brute-force
// attacks. Up to AUTH_MAX_FAILURES failures per AUTH_WINDOW_MS per IP are
// allowed; exceeding that blocks the IP for AUTH_COOLDOWN_MS.

function getClientIp(req: import("express").Request): string {
  // Express has already applied the configured single trusted-proxy hop.
  // Never select the leftmost client-supplied X-Forwarded-For value.
  return req.ip || req.socket?.remoteAddress || "unknown";
}

/** Returns true if the request should proceed; sends 429 and returns false if blocked. */
function checkAuthRateLimit(req: import("express").Request, res: import("express").Response): boolean {
  const decision = adminAuthRateLimiter.check(getClientIp(req));
  if (!decision.allowed) {
    const secs = decision.retryAfterSeconds ?? 1;
    res.status(429).json({ error: `Too many failed attempts. Try again in ${secs} seconds.` });
    return false;
  }
  return true;
}

/** Call on every failed auth attempt (wrong password, wrong TOTP, bad sig). */
function recordAuthFailure(req: import("express").Request): void {
  adminAuthRateLimiter.recordFailure(getClientIp(req));
}

/* ─── SERVER-SIDE TOTP (RFC 6238) ─────────────────────────────────────────── */

/**
 * Admin session cookie options.
 * HttpOnly — JS cannot read the token.
 * SameSite=Strict — no cross-site request inclusion.
 * Secure by default; only local development and tests may use HTTP.
 */
const ADMIN_COOKIE_OPTS = {
  httpOnly:  true,
  secure:    adminCookieSecure(process.env),
  sameSite:  "strict" as const,
  maxAge:    ADMIN_COOKIE_TTL_MS,
  path:      "/",
};
const ADMIN_TOTP_ENABLED_KEY = "admin_totp_enabled";

async function isAdminTotpEnabled(): Promise<boolean> {
  const rows = await db.select().from(platformSettingsTable)
    .where(eq(platformSettingsTable.key, ADMIN_TOTP_ENABLED_KEY)).limit(1);
  return rows[0]?.value === "true";
}

async function setAdminTotpEnabled(enabled: boolean): Promise<void> {
  const value = enabled ? "true" : "false";
  await db.insert(platformSettingsTable)
    .values({ key: ADMIN_TOTP_ENABLED_KEY, value })
    .onConflictDoUpdate({
      target: platformSettingsTable.key,
      set: { value, updatedAt: new Date() },
    });
}

/* ─── ADMIN AUTH ENDPOINTS ────────────────────────────────────────────────── */

async function tryGenerateAdminToken(
  res: import("express").Response,
  session: AdminSessionClaims,
): Promise<string | null> {
  try {
    return await generateAdminToken(session);
  } catch {
    res.status(503).json({ error: "Could not create a secure admin session. Retry shortly." });
    return null;
  }
}

/**
 * POST /admin/auth
 * Validates email + password against ADMIN_EMAIL / ADMIN_PASSWORD env secrets.
 * Credentials are NEVER stored in source code.
 */
router.post("/auth", async (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;

  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
  const validEmail    = process.env.ADMIN_EMAIL;
  const validPassword = process.env.ADMIN_PASSWORD;

  if (!validEmail || !validPassword) {
    res.status(503).json({ error: "Admin credentials are not configured. Set ADMIN_EMAIL and ADMIN_PASSWORD secrets." });
    return;
  }
  const emailMatch    = typeof email === "string" && email.trim().toLowerCase() === validEmail.trim().toLowerCase();
  // Compare fixed-length digests so timingSafeEqual does not throw when a
  // rejected password has a different byte length.
  const passwordMatch = typeof password === "string" && password.length > 0 && crypto.timingSafeEqual(
    crypto.createHash("sha256").update(password).digest(),
    crypto.createHash("sha256").update(validPassword).digest(),
  );
  if (!emailMatch || !passwordMatch) {
    recordAuthFailure(req);
    res.status(401).json({ error: "Invalid email or password." });
    return;
  }
  const twoFaEnabled = await isAdminTotpEnabled();
  if (twoFaEnabled) {
    if (!process.env.ADMIN_TOTP_SECRET) {
      res.status(503).json({ error: "Two-factor authentication is enabled but not configured on this server." });
      return;
    }
    const challengeId = crypto.randomBytes(32).toString("hex");
    pendingTotpChallenges.set(challengeId, {
      expiresAt: Date.now() + 5 * 60 * 1000,
      session: { principal: validEmail.trim().toLowerCase(), role: "owner", permissions: ["*"] },
      clientIp: getClientIp(req),
      attempts: 0,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, requiresTotp: true, twoFaEnabled: true, challengeId });
    return;
  }
  const token = await tryGenerateAdminToken(res, {
    principal: validEmail.trim().toLowerCase(),
    role: "owner",
    permissions: ["*"],
  });
  if (!token) return;
  res.cookie(ADMIN_COOKIE_NAME, token, ADMIN_COOKIE_OPTS);
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, requiresTotp: false, twoFaEnabled: false });
});

/**
 * POST /admin/auth/totp
 * Validates a 6-digit TOTP code against ADMIN_TOTP_SECRET env secret.
 */
router.post("/auth/totp", async (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;

  const { code, challengeId } = (req.body ?? {}) as { code?: string; challengeId?: string };
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    res.status(400).json({ error: "A 6-digit code is required." });
    return;
  }
  const challenge = typeof challengeId === "string" ? pendingTotpChallenges.get(challengeId) : undefined;
  if (!challenge || challenge.expiresAt < Date.now() || challenge.clientIp !== getClientIp(req)) {
    if (challengeId) pendingTotpChallenges.delete(challengeId);
    recordAuthFailure(req);
    res.status(401).json({ error: "Your sign-in challenge expired. Enter your password again." });
    return;
  }
  if (!await isAdminTotpEnabled()) {
    pendingTotpChallenges.delete(challengeId!);
    res.status(409).json({ error: "Two-factor authentication is no longer enabled. Sign in again." });
    return;
  }
  const secret = process.env.ADMIN_TOTP_SECRET;
  if (!secret) {
    res.status(503).json({ error: "ADMIN_TOTP_SECRET is not configured on this server." });
    return;
  }
  const ok = await consumeAdminTotpCode(code, secret);
  if (ok) {
    pendingTotpChallenges.delete(challengeId!);
    const token = await tryGenerateAdminToken(res, challenge.session);
    if (!token) return;
    res.cookie(ADMIN_COOKIE_NAME, token, ADMIN_COOKIE_OPTS);
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true });
  } else {
    challenge.attempts += 1;
    if (challenge.attempts >= MAX_TOTP_CHALLENGE_ATTEMPTS) {
      pendingTotpChallenges.delete(challengeId!);
    }
    recordAuthFailure(req);
    res.status(401).json({ error: "Incorrect code. Try again." });
  }
});

router.post("/auth/totp/enable", requireAdminToken, async (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  const { code } = (req.body ?? {}) as { code?: string };
  const secret = process.env.ADMIN_TOTP_SECRET;
  if (!secret) {
    res.status(503).json({ error: "ADMIN_TOTP_SECRET is not configured on this server." });
    return;
  }
  if (typeof code !== "string" || !/^\d{6}$/.test(code) || !await consumeAdminTotpCode(code, secret)) {
    recordAuthFailure(req);
    res.status(401).json({ error: "Enter the current code from your authenticator app." });
    return;
  }
  await setAdminTotpEnabled(true);
  await revokeAllAdminTokens();
  pendingTotpChallenges.clear();
  res.clearCookie(ADMIN_COOKIE_NAME, { path: "/", secure: ADMIN_COOKIE_OPTS.secure, sameSite: ADMIN_COOKIE_OPTS.sameSite });
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, twoFaEnabled: true, reauthenticationRequired: true });
});

router.post("/auth/totp/disable", requireAdminToken, async (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  const { code } = (req.body ?? {}) as { code?: string };
  const secret = process.env.ADMIN_TOTP_SECRET;
  if (!secret) {
    res.status(503).json({ error: "ADMIN_TOTP_SECRET is not configured on this server." });
    return;
  }
  if (typeof code !== "string" || !/^\d{6}$/.test(code) || !await consumeAdminTotpCode(code, secret)) {
    recordAuthFailure(req);
    res.status(401).json({ error: "Enter the current code from your authenticator app." });
    return;
  }
  await setAdminTotpEnabled(false);
  await revokeAllAdminTokens();
  pendingTotpChallenges.clear();
  res.clearCookie(ADMIN_COOKIE_NAME, { path: "/", secure: ADMIN_COOKIE_OPTS.secure, sameSite: ADMIN_COOKIE_OPTS.sameSite });
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, twoFaEnabled: false, reauthenticationRequired: true });
});

/**
 * GET /admin/auth/session
 * Confirms the existing admin token without returning account or dashboard data.
 */
router.get("/auth/session", requireAdminToken, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    authenticated: true,
    role: req.adminSession?.role ?? "viewer",
    permissions: req.adminSession?.permissions ?? [],
  });
});

/**
 * GET /admin/auth/totp-uri
 * Returns the otpauth URI for QR-code generation (uses server-side secret).
 */
router.get("/auth/totp-uri", requireAdminToken, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (await isAdminTotpEnabled()) {
    res.status(409).json({ error: "Authenticator setup data is unavailable after two-factor authentication is enabled." });
    return;
  }
  const secret  = process.env.ADMIN_TOTP_SECRET;
  if (!secret) {
    res.status(503).json({ error: "ADMIN_TOTP_SECRET is not configured on this server." });
    return;
  }
  const email   = process.env.ADMIN_EMAIL        || "admin@orahdex.com";
  const issuer  = "OrahDEX";
  const params  = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: "6", period: "30" });
  const uri     = `otpauth://totp/${encodeURIComponent(issuer + ":" + email)}?${params}`;
  // Generate QR code server-side as a data URI — never send the TOTP secret
  // to a third-party service (e.g. api.qrserver.com).
  let qrUrl = "";
  try {
    const QRCode = (await import("qrcode")).default;
    qrUrl = await QRCode.toDataURL(uri, { width: 200, margin: 1 });
  } catch {
    // Non-fatal — admin can still configure from the plain secret key.
  }
  res.json({ uri, qrUrl });
});

/**
 * POST /admin/auth/wallet-challenge
 * Returns a unique nonce + human-readable message for the wallet to sign.
 */
router.post("/auth/wallet-challenge", (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;
  const { address } = (req.body ?? {}) as { address?: string };
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    res.status(400).json({ error: "Valid EVM address required (0x...)" });
    return;
  }
  const nonce   = crypto.randomBytes(16).toString("hex");
  const ts      = new Date().toISOString();
  const message = `Sign in to OrahDEX Admin Panel\n\nNonce: ${nonce}\nTimestamp: ${ts}\n\nThis request will not trigger a blockchain transaction.`;
  try {
    pendingNonces.issue(address, nonce, message, Date.now() + 5 * 60 * 1000, getClientIp(req));
  } catch {
    res.status(429).json({ error: "Too many active sign-in challenges. Use an existing challenge or wait for expiry." });
    return;
  }
  res.json({ nonce, message });
});

/**
 * POST /admin/auth/wallet
 * Verifies a signed message, checks the address is on the whitelist, and grants admin access.
 */
router.post("/auth/wallet", async (req, res) => {
  if (!checkAuthRateLimit(req, res)) return;

  const { address, signature } = (req.body ?? {}) as { address?: string; signature?: string };
  if (!address || !signature) {
    res.status(400).json({ error: "address and signature are required" });
    return;
  }
  const candidates = pendingNonces.forWallet(address, getClientIp(req));
  if (candidates.length === 0) {
    recordAuthFailure(req);
    res.status(401).json({ error: "Challenge expired or not found. Request a new one." });
    return;
  }
  let matchedNonce: string | undefined;
  let signatureError: unknown;
  for (const [nonce, challenge] of candidates) {
    try {
      const recovered = recoverEthAddress(challenge.message, signature);
      if (recovered.toLowerCase() === address.toLowerCase()) {
        matchedNonce = nonce;
        break;
      }
    } catch (error) {
      signatureError = error;
    }
  }
  if (!matchedNonce) {
    if (signatureError) {
      const msg = signatureError instanceof Error ? signatureError.message : String(signatureError);
      req.log.error({ msg }, "admin wallet-auth: recoverEthAddress threw");
    }
    recordAuthFailure(req);
    res.status(401).json({ error: "Signature does not match an active challenge for this address." });
    return;
  }
  if (!pendingNonces.consume(matchedNonce, address)) {
    recordAuthFailure(req);
    res.status(401).json({ error: "Challenge expired or already used. Request a new one." });
    return;
  }
  const rows = await db.select().from(platformSettingsTable)
    .where(eq(platformSettingsTable.key, "admin_wallet_whitelist"));
  const whitelist: string[] = rows.length ? JSON.parse(rows[0].value) : [];
  if (!whitelist.includes(address.toLowerCase())) {
    recordAuthFailure(req);
    res.status(403).json({ error: "Address not in admin whitelist. Contact your administrator." });
    return;
  }
  let session: AdminSessionClaims | null = null;
  try {
    session = await resolveWalletAdminSession(address);
  } catch {
    res.status(503).json({ error: "Administrator access settings are temporarily unavailable." });
    return;
  }
  if (!session) {
    res.status(403).json({ error: "This administrator account is disabled." });
    return;
  }
  if (await isAdminTotpEnabled()) {
    if (!process.env.ADMIN_TOTP_SECRET) {
      res.status(503).json({ error: "Two-factor authentication is enabled but not configured on this server." });
      return;
    }
    const challengeId = crypto.randomBytes(32).toString("hex");
    pendingTotpChallenges.set(challengeId, {
      expiresAt: Date.now() + 5 * 60 * 1000,
      session,
      clientIp: getClientIp(req),
      attempts: 0,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, requiresTotp: true, twoFaEnabled: true, challengeId, address });
    return;
  }
  const token = await tryGenerateAdminToken(res, session);
  if (!token) return;
  res.cookie(ADMIN_COOKIE_NAME, token, ADMIN_COOKIE_OPTS);
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, address });
});

/**
 * POST /admin/auth/logout — revoke all admin tokens (server-side sign-out).
 */
router.post("/auth/logout", requireAdminToken, async (req, res) => {
  const cookieToken = (req.cookies as Record<string, string> | undefined)?.[ADMIN_COOKIE_NAME] ?? "";
  try {
    if (cookieToken) await revokeAdminToken(cookieToken);
  } catch (err: any) {
    // AUTH-06: do not claim a complete logout when persistent revocation
    // failed; clear the local cookie but tell the client to retry.
    res.clearCookie(ADMIN_COOKIE_NAME, { path: "/", secure: ADMIN_COOKIE_OPTS.secure, sameSite: ADMIN_COOKIE_OPTS.sameSite });
    res.status(503).json({ error: err?.message ?? "Admin session revocation could not be confirmed. Please retry logout." });
    return;
  }
  // Clear the HttpOnly session cookie on the client as well
  res.clearCookie(ADMIN_COOKIE_NAME, { path: "/", secure: ADMIN_COOKIE_OPTS.secure, sameSite: ADMIN_COOKIE_OPTS.sameSite });
  res.json({ success: true });
});

router.post("/auth/revoke-all", requireAdminToken, async (req, res) => {
  const body = (req.body ?? {}) as {
    confirmation?: unknown;
    password?: unknown;
    totpCode?: unknown;
  };
  if (body.confirmation !== "REVOKE_ALL_ADMIN_SESSIONS") {
    res.status(400).json({ error: "Enter the confirmation phrase to revoke all administrator sessions." });
    return;
  }

  const expectedPassword = process.env.ADMIN_PASSWORD;
  if (!expectedPassword) {
    res.status(503).json({ error: "Admin password is not configured on this server." });
    return;
  }
  const password = typeof body.password === "string" ? body.password : "";
  const passwordOk = password.length > 0 && crypto.timingSafeEqual(
    crypto.createHash("sha256").update(password).digest(),
    crypto.createHash("sha256").update(expectedPassword).digest(),
  );
  if (!passwordOk) {
    res.status(401).json({ error: "Re-enter the admin password to revoke sessions." });
    return;
  }

  if (await isAdminTotpEnabled()) {
    const totpSecret = process.env.ADMIN_TOTP_SECRET;
    const totpCode = typeof body.totpCode === "string" ? body.totpCode : "";
    if (!totpSecret) {
      res.status(503).json({ error: "Two-factor authentication is enabled but not configured on this server." });
      return;
    }
    if (!/^\d{6}$/.test(totpCode) || !await consumeAdminTotpCode(totpCode, totpSecret)) {
      res.status(401).json({ error: "Enter the current authenticator code to revoke sessions." });
      return;
    }
  }

  try {
    await revokeAllAdminTokens();
    pendingTotpChallenges.clear();
    pendingNonces.clear();
    res.clearCookie(ADMIN_COOKIE_NAME, { path: "/", secure: ADMIN_COOKIE_OPTS.secure, sameSite: ADMIN_COOKIE_OPTS.sameSite });
    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true });
  } catch {
    res.status(503).json({ error: "Could not revoke all administrator sessions. No success was recorded." });
  }
});

/* ─── WALLET WHITELIST ────────────────────────────────────────────────────── */

router.get("/wallet-whitelist", requireAdminToken, async (_req, res) => {
  try {
    const rows = await db.select().from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "admin_wallet_whitelist"));
    const addresses: string[] = rows.length ? JSON.parse(rows[0].value) : [];
    res.json({ addresses });
  } catch { res.json({ addresses: [] }); }
});

router.put("/wallet-whitelist", requireAdminToken, async (req, res) => {
  try {
    const { addresses, password, totpCode } = req.body as {
      addresses?: string[];
      password?: string;
      totpCode?: string;
    };
    const expectedPassword = process.env.ADMIN_PASSWORD;
    const passwordOk = typeof password === "string" && !!expectedPassword &&
      crypto.timingSafeEqual(
        crypto.createHash("sha256").update(password).digest(),
        crypto.createHash("sha256").update(expectedPassword).digest(),
      );
    if (!passwordOk) {
      res.status(401).json({ error: "Re-enter the admin password to change wallet sign-in access." });
      return;
    }
    if (await isAdminTotpEnabled()) {
      const totpSecret = process.env.ADMIN_TOTP_SECRET;
      if (!totpSecret || typeof totpCode !== "string" || !/^\d{6}$/.test(totpCode) ||
          !await consumeAdminTotpCode(totpCode, totpSecret)) {
        res.status(401).json({ error: "A current authenticator code is required to change wallet sign-in access." });
        return;
      }
    }
    if (!Array.isArray(addresses) || addresses.length > 100 ||
        addresses.some((a) => typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a.trim()))) {
      res.status(400).json({ error: "Provide at most 100 valid EVM wallet addresses." });
      return;
    }
    const previousRows = await db.select().from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "admin_wallet_whitelist"));
    const previous: string[] = previousRows.length ? JSON.parse(previousRows[0].value) : [];
    const normalised = [...new Set(addresses.map((a) => a.toLowerCase().trim()))];
    const value = JSON.stringify(normalised);
    await db.insert(platformSettingsTable)
      .values({ key: "admin_wallet_whitelist", value })
      .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
    for (const revokedAddress of previous.map((address) => address.toLowerCase()).filter((address) => !normalised.includes(address))) {
      await revokeAdminSessionsForPrincipal(`wallet:${revokedAddress}`);
    }
    logger.info({ count: normalised.length }, "Admin wallet login whitelist updated after re-authentication");
    res.json({ addresses: normalised });
  } catch { res.status(500).json({ error: "Failed to save whitelist" }); }
});

/* ─── SECURITY VAULT ──────────────────────────────────────────────────────── */

const ENVIRONMENT_SECRET_CATALOG = [
  { name: "ADMIN_PASSWORD", category: "Admin access" },
  { name: "ADMIN_TOTP_SECRET", category: "Admin access" },
  { name: "ADMIN_TOKEN", category: "Admin access" },
  { name: "SESSION_SECRET", category: "Admin access" },
  { name: "API_KEY_HMAC_SECRET", category: "API security" },
  { name: "INTERNAL_API_TOKEN", category: "API security" },
  { name: "ORCHESTRATOR_SECRET", category: "API security" },
  { name: "EVM_WEBHOOK_SECRET", category: "Webhook verification" },
  { name: "QUICKNODE_WEBHOOK_SECRET", category: "Webhook verification" },
  { name: "STRIPE_WEBHOOK_SECRET", category: "Webhook verification" },
  { name: "EMAIL_INBOUND_WEBHOOK_SECRET", category: "Webhook verification" },
  { name: "BSV_WALLET_SECRET", category: "Wallet encryption and signing" },
  { name: "BSV_WALLET_SECRET_NEXT", category: "Wallet encryption and signing" },
  { name: "EVM_WALLET_SECRET", category: "Wallet encryption and signing" },
  { name: "EVM_WALLET_ENCRYPTION_KEY", category: "Wallet encryption and signing" },
  { name: "EVM_WALLET_ENCRYPTION_KEY_NEXT", category: "Wallet encryption and signing" },
  { name: "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY", category: "Wallet encryption and signing" },
  { name: "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY_NEXT", category: "Wallet encryption and signing" },
  { name: "BSV_SETTLEMENT_ENCRYPTION_KEY", category: "Wallet encryption and signing" },
  { name: "BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT", category: "Wallet encryption and signing" },
  { name: "EVM_HTLC_SECRET_ENCRYPTION_KEY", category: "Wallet encryption and signing" },
  { name: "EVM_HTLC_SECRET_ENCRYPTION_KEY_NEXT", category: "Wallet encryption and signing" },
  { name: "PLATFORM_SECRETS_ENCRYPTION_KEY", category: "Wallet encryption and signing" },
  { name: "PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT", category: "Wallet encryption and signing" },
  { name: "EVM_RELAYER_KEY", category: "Wallet encryption and signing" },
  { name: "EVM_ORDERBOOK_RELAYER_KEY", category: "Wallet encryption and signing" },
  { name: "EVM_ORDERBOOK_RELAYER_KEY_NEXT", category: "Wallet encryption and signing" },
  { name: "EVM_ORDERBOOK_RELAYER_SEPOLIA_KEY", category: "Wallet encryption and signing" },
  { name: "EXCHANGE_HOT_WALLET_KEY", category: "Wallet encryption and signing" },
  { name: "SOLANA_HOT_WALLET_PRIVATE_KEY", category: "Wallet encryption and signing" },
  { name: "DEPLOYER_PRIVATE_KEY", category: "Wallet encryption and signing" },
  { name: "SEPOLIA_DEPLOYER_PRIVATE_KEY", category: "Wallet encryption and signing" },
  { name: "VAULT_DEPLOYER_KEY", category: "Wallet encryption and signing" },
  { name: "VAULT_OWNER_KEY", category: "Wallet encryption and signing" },
  { name: "CEX_ENCRYPT_KEY", category: "Wallet encryption and signing" },
  { name: "ALCHEMY_API_KEY", category: "Provider access" },
  { name: "CMC_API_KEY", category: "Provider access" },
  { name: "COINGECKO_API_KEY", category: "Provider access" },
  { name: "NEON_API_KEY", category: "Provider access" },
  { name: "LETSEXCHANGE_API_KEY", category: "Provider access" },
  { name: "CHANGENOW_API_KEY", category: "Provider access" },
  { name: "CHANGENOW_API", category: "Provider access" },
  { name: "Changenow_API", category: "Provider access" },
  { name: "SOLVER_API_KEY", category: "Provider access" },
  { name: "CHANGELLY_API_KEY", category: "Provider access" },
  { name: "CHANGELLY_PRIVATE_KEY", category: "Provider access" },
  { name: "SIMPLESWAP_API_KEY", category: "Provider access" },
  { name: "SWAPZONE_API_KEY", category: "Provider access" },
  { name: "STEALTHEX_API_KEY", category: "Provider access" },
  { name: "WHATSONCHAIN_API_KEY", category: "Provider access" },
  { name: "WOC_API_KEY", category: "Provider access" },
  { name: "ARC_API_KEY", category: "Provider access" },
  { name: "COINBASE_CDP_KEY_SECRET", category: "Provider access" },
  { name: "HANDCASH_APP_ID", category: "Provider access" },
  { name: "HANDCASH_APP_SECRET", category: "Provider access" },
  { name: "LND_MACAROON", category: "Provider access" },
  { name: "POSTMARK_SERVER_TOKEN", category: "Provider access" },
  { name: "AWS_ACCESS_KEY_ID", category: "Provider access" },
  { name: "AWS_SECRET_ACCESS_KEY", category: "Provider access" },
  { name: "STRIPE_SECRET_KEY", category: "Payments" },
  { name: "AI_INTEGRATIONS_ANTHROPIC_API_KEY", category: "AI integrations" },
  { name: "AI_INTEGRATIONS_OPENAI_API_KEY", category: "AI integrations" },
] as const;

router.get("/security-vault", async (_req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const wallet = await getOrCreateWallet();
    // Only public metadata and secret-presence bits are returned. Secret values,
    // private keys, and TOTP seeds never leave server-side storage.
    res.json({
      bsvWallet: {
        address:   wallet.address,
        pubKeyHex: wallet.pubKeyHex,
      },
      adminEmail: process.env.ADMIN_EMAIL ?? null,
      runtimeEnvironment: process.env.NODE_ENV ?? "unknown",
      environmentSecrets: ENVIRONMENT_SECRET_CATALOG.map(({ name, category }) => ({
        name,
        category,
        configured: Boolean(process.env[name]?.trim()),
      })),
    });
  } catch { res.status(500).json({ error: "Failed to load security vault" }); }
});

let lastBsvEncryptionCheckAt = 0;
router.get("/security-vault/bsv-wallet-encryption-check", async (_req, res) => {
  if (Date.now() - lastBsvEncryptionCheckAt < 30_000) {
    res.status(429).json({ error: "Please wait before running this check again." });
    return;
  }
  lastBsvEncryptionCheckAt = Date.now();
  try {
    const result = await preflightStoredBsvWalletReencryption();
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch {
    res.status(500).json({ error: "Could not verify stored BSV wallet encryption." });
  }
});

let lastBsvEncryptionMigrationAt = 0;
router.post("/security-vault/bsv-wallet-encryption-migrate", async (req, res) => {
  const body = req.body as { confirmation?: unknown; recoveryConfirmed?: unknown } | undefined;
  if (body?.confirmation !== "MIGRATE_BSV_WALLET_ENCRYPTION" || body.recoveryConfirmed !== true) {
    res.status(400).json({ error: "Confirm the recovery point and migration phrase before proceeding." });
    return;
  }
  if (Date.now() - lastBsvEncryptionMigrationAt < 60_000) {
    res.status(429).json({ error: "Please wait before retrying the BSV wallet migration." });
    return;
  }
  lastBsvEncryptionMigrationAt = Date.now();
  try {
    const result = await migrateStoredBsvWalletEncryption();
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  } catch {
    res.status(409).json({
      error: "BSV wallet migration was aborted. No wallet changes were committed.",
    });
  }
});

router.post("/security-vault/regenerate-bsv", async (_req, res) => {
  // Replacing the settlement key without proving its on-chain balance is zero
  // can strand customer funds. Rotation is intentionally disabled until there
  // is a reviewed migration that inventories UTXOs and pending settlements.
  res.status(409).json({
    error: "Settlement wallet rotation is disabled until funds and pending transactions can be safely migrated.",
  });
});

/* ── In-memory user metadata (status, country, provider, verified, balance override) ─ */
/* Indexed by walletAddress.toLowerCase() */
const userMeta: Map<string, {
  status: string; country: string; provider: string; verified: boolean; balanceOverride?: number;
}> = new BoundedMap(20_000);

function getUserMeta(addr: string) {
  return userMeta.get(addr.toLowerCase()) ?? {
    status: "active",
    country: "US",
    provider: addr.startsWith("0x") ? "walletconnect" : "handcash",
    verified: false,
  };
}

type AdminUserOrderStats = {
  orderCount: number;
  filledCount: number;
  totalVolume: string;
  lastOrder: string | null;
};

function toAdminUser(
  wallet: typeof walletsTable.$inferSelect,
  stats?: AdminUserOrderStats,
) {
  const addressKey = wallet.address.toLowerCase();
  const meta = userMeta.get(addressKey);
  return {
    id: `usr_${wallet.address.replace("0x", "").slice(0, 8)}`,
    walletAddress: wallet.address,
    network: wallet.networkType ?? (wallet.address.startsWith("0x") ? "evm" : "bsv"),
    provider: meta?.provider ?? wallet.provider ?? (wallet.address.startsWith("0x") ? "walletconnect" : "handcash"),
    chainId: wallet.chainId ?? null,
    volume24h: Number.parseFloat(stats?.totalVolume ?? "0"),
    totalTrades: stats?.filledCount ?? 0,
    orderCount: stats?.orderCount ?? 0,
    balance: meta?.balanceOverride ?? 0,
    status: meta?.status ?? wallet.status ?? "active",
    verified: meta?.verified ?? wallet.verified === "true",
    joinedAt: wallet.firstSeen,
    lastActive: stats?.lastOrder ?? wallet.lastSeen,
    country: meta?.country ?? wallet.country ?? "US",
  };
}

function boundedQueryInt(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
}

async function buildRealUserPage(query: Record<string, unknown>) {
  const page = boundedQueryInt(query.page, 1, 100_000);
  const limit = boundedQueryInt(query.limit, 20, 100);
  const search = typeof query.search === "string" ? query.search.trim().slice(0, 120) : "";
  const requestedStatus = typeof query.status === "string" ? query.status : "all";
  const filters = [];

  if (requestedStatus === "active" || requestedStatus === "suspended" || requestedStatus === "banned") {
    filters.push(eq(walletsTable.status, requestedStatus));
  }
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    filters.push(or(
      ilike(walletsTable.address, pattern),
      ilike(walletsTable.provider, pattern),
      ilike(walletsTable.country, pattern),
    ));
  }
  const where = filters.length ? and(...filters) : undefined;
  const offset = (page - 1) * limit;

  const [countRow] = await db.select({
    total: sql<number>`count(*)::int`,
  }).from(walletsTable).where(where);
  const wallets = await db.select().from(walletsTable)
    .where(where)
    .orderBy(desc(walletsTable.lastSeen))
    .limit(limit)
    .offset(offset);

  const addresses = wallets.map(wallet => wallet.address);
  const orderStats = addresses.length
    ? await db.select({
        walletAddress: ordersTable.walletAddress,
        orderCount: sql<number>`count(*)::int`,
        filledCount: sql<number>`count(*) filter (where ${ordersTable.status} = 'filled')::int`,
        totalVolume: sql<string>`coalesce(sum(case when ${ordersTable.status} = 'filled' then cast(${ordersTable.total} as numeric) else 0 end), 0)`,
        lastOrder: sql<string | null>`max(${ordersTable.updatedAt})`,
      })
        .from(ordersTable)
        .where(and(inArray(ordersTable.walletAddress, addresses), ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE")))
        .groupBy(ordersTable.walletAddress)
    : [];
  const statsByAddress = new Map(orderStats.map(stats => [stats.walletAddress.toLowerCase(), stats]));
  const total = countRow?.total ?? 0;

  return {
    users: wallets.map(wallet => toAdminUser(wallet, statsByAddress.get(wallet.address.toLowerCase()))),
    total,
    page,
    pages: Math.ceil(total / limit),
  };
}

async function findAdminUserById(id: string) {
  const prefix = id.startsWith("usr_") ? id.slice(4) : "";
  if (!/^[a-zA-Z0-9]{8}$/.test(prefix)) return null;
  const [wallet] = await db.select().from(walletsTable)
    .where(or(
      like(walletsTable.address, `${prefix}%`),
      like(walletsTable.address, `0x${prefix}%`),
    ))
    .orderBy(desc(walletsTable.lastSeen))
    .limit(1);
  return wallet ?? null;
}

async function buildRealUserById(id: string) {
  const wallet = await findAdminUserById(id);
  if (!wallet) return null;
  const [stats] = await db.select({
    orderCount: sql<number>`count(*)::int`,
    filledCount: sql<number>`count(*) filter (where ${ordersTable.status} = 'filled')::int`,
    totalVolume: sql<string>`coalesce(sum(case when ${ordersTable.status} = 'filled' then cast(${ordersTable.total} as numeric) else 0 end), 0)`,
    lastOrder: sql<string | null>`max(${ordersTable.updatedAt})`,
  }).from(ordersTable)
    .where(and(eq(ordersTable.walletAddress, wallet.address), ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE")));
  return { wallet, user: toAdminUser(wallet, stats) };
}

// No pre-seeded admins — only the owner (aaurah@protonmail.com) is shown as
// the virtual pinned row on the frontend. Any admins added via the UI live here.
/* ── DB-backed admin list (persisted across restarts via platformSettingsTable) */
const ADMINS_DB_KEY = "admin_admins_list";
async function loadAdmins(): Promise<any[]> {
  const rows = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, ADMINS_DB_KEY));
  if (!rows.length) return [];
  try { return JSON.parse(rows[0].value); } catch { return []; }
}

async function resolveWalletAdminSession(address: string): Promise<AdminSessionClaims | null> {
  const principal = `wallet:${address.toLowerCase()}`;
  const records = await loadAdmins();
  const record = records.find((admin) =>
    typeof admin.walletAddress === "string" &&
    admin.walletAddress.toLowerCase() === address.toLowerCase()
  );
  if (record && record.status !== "active") return null;
  const role: AdminRole = record && isAdminRole(record.role) && record.role !== "owner"
    ? record.role
    : "viewer";
  return {
    principal,
    role,
    permissions: record ? permissionsForAdminRecord(role, record.permissions) : [],
  };
}

const ADMIN_RECORD_ROLES: AdminRole[] = ["admin", "developer", "moderator", "analyst"];
function validateAdminRecordInput(body: Record<string, unknown>, partial = false): {
  ok: boolean;
  data?: { name?: string; email?: string; role?: AdminRole; permissions?: string[]; status?: string; walletAddress?: string | null };
  error?: string;
} {
  const data: {
    name?: string;
    email?: string;
    role?: AdminRole;
    permissions?: string[];
    status?: string;
    walletAddress?: string | null;
  } = {};
  if (!partial || "name" in body) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 100) {
      return { ok: false, error: "name must be 1-100 characters." };
    }
    data.name = body.name.trim();
  }
  if (!partial || "email" in body) {
    if (typeof body.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) || body.email.length > 254) {
      return { ok: false, error: "A valid email address is required." };
    }
    data.email = body.email.trim().toLowerCase();
  }
  if (!partial || "role" in body) {
    if (typeof body.role !== "string" || !ADMIN_RECORD_ROLES.includes(body.role as AdminRole)) {
      return { ok: false, error: "role must be admin, developer, moderator, or analyst." };
    }
    data.role = body.role as AdminRole;
  }
  if (!partial || "permissions" in body) {
    if (!Array.isArray(body.permissions) || body.permissions.some((permission) =>
      typeof permission !== "string" ||
      !["users", "pairs", "orders", "api", "contracts", "reports"].includes(permission)
    )) {
      return { ok: false, error: "permissions must contain only supported administrator permissions." };
    }
    data.permissions = [...new Set(body.permissions as string[])];
  }
  if ("status" in body) {
    if (body.status !== "active" && body.status !== "disabled") {
      return { ok: false, error: "status must be active or disabled." };
    }
    data.status = body.status;
  }
  if ("walletAddress" in body) {
    const rawAddress = body.walletAddress;
    if (rawAddress === null || rawAddress === "") data.walletAddress = null;
    else if (typeof rawAddress === "string" && /^0x[0-9a-fA-F]{40}$/.test(rawAddress.trim())) {
      data.walletAddress = rawAddress.trim().toLowerCase();
    } else {
      return { ok: false, error: "walletAddress must be a valid EVM address or blank." };
    }
  }
  return { ok: true, data };
}

async function saveAdmins(admins: any[]): Promise<void> {
  await db.insert(platformSettingsTable)
    .values({ key: ADMINS_DB_KEY, value: JSON.stringify(admins) })
    .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value: JSON.stringify(admins), updatedAt: new Date() } });
}

/* ── DB-backed API keys (persisted across restarts via platformSettingsTable) */
import {
  loadStoredApiKeys as loadApiKeys,
  withApiKeysLock,
  invalidateApiKeyCache,
  type StoredApiKey,
} from "../middleware/apiKeyAuth.js";
import { apiKeyHash } from "../lib/apiKeyHash.js";

function makeKeyPreview(key: string): string {
  return key.length > 16 ? `${key.slice(0, 12)}…${key.slice(-4)}` : key;
}

function publicKeyView(k: StoredApiKey) {
  // Allowlist only: unknown/legacy stored fields must never pass through to
  // developer-readable key listings.
  return {
    id: k.id,
    name: k.name,
    type: k.type,
    rateLimit: k.rateLimit,
    status: k.status,
    createdAt: k.createdAt,
    keyPreview: k.keyPreview ?? "orah_…",
    calls24h: k.calls24h ?? 0,
    lastUsedAt: k.lastUsedAt ?? null,
  };
}

/* contracts stored in DB under key "admin_contracts" */
const CONTRACTS_DB_KEY = "admin_contracts";
async function loadContracts(): Promise<any[]> {
  const rows = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, CONTRACTS_DB_KEY));
  if (!rows.length) return [];
  try { return JSON.parse(rows[0].value); } catch { return []; }
}
async function saveContracts(contracts: any[]): Promise<void> {
  await db.insert(platformSettingsTable).values({ key: CONTRACTS_DB_KEY, value: JSON.stringify(contracts) })
    .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value: JSON.stringify(contracts) } });
}

const EXCHANGE_CONTRACT_REGISTRY_DB_KEY = "admin_exchange_contract_registry_v1";
async function loadExchangeContractRegistry(): Promise<ExchangeContractRecord[]> {
  const rows = await db.select().from(platformSettingsTable)
    .where(eq(platformSettingsTable.key, EXCHANGE_CONTRACT_REGISTRY_DB_KEY));
  let stored: ExchangeContractRecord[] = [];
  if (rows.length) {
    try {
      const parsed = JSON.parse(rows[0].value);
      if (Array.isArray(parsed)) stored = parsed as ExchangeContractRecord[];
    } catch {
      stored = [];
    }
  }
  const byId = new Map(stored.map((record) => [record.id, record]));
  const defaults = DEFAULT_EXCHANGE_CONTRACT_REGISTRY.map((record) => byId.get(record.id) ?? record);
  const defaultIds = new Set(DEFAULT_EXCHANGE_CONTRACT_REGISTRY.map((record) => record.id));
  const custom = stored.filter((record) => !defaultIds.has(record.id));
  return [...defaults, ...custom];
}

async function saveExchangeContractRegistry(records: ExchangeContractRecord[]): Promise<void> {
  await db.insert(platformSettingsTable)
    .values({ key: EXCHANGE_CONTRACT_REGISTRY_DB_KEY, value: JSON.stringify(records) })
    .onConflictDoUpdate({
      target: platformSettingsTable.key,
      set: { value: JSON.stringify(records), updatedAt: new Date() },
    });
}

/* ─── STATS ─── */
router.get("/stats", async (_req, res) => {
  const marketStats = await getExchangePairCounts();
  const [userStats] = await db.select({
    total: sql<number>`count(*)::int`,
    active: sql<number>`count(*) filter (where ${walletsTable.status} = 'active')::int`,
  }).from(walletsTable);

  // Count unique non-bot wallet addresses from orders (catches API trades too)
  const [uniqueOrderWallets] = await db.select({
    cnt: sql<number>`count(distinct ${ordersTable.walletAddress})::int`,
  }).from(ordersTable)
    .where(and(
      ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE"),
      ne(ordersTable.walletAddress, ""),
    ));

  // Count trades & volume from both trades table AND filled orders
  const [tradeAgg] = await db.select({
    total24h: sql<number>`count(*) filter (where ${tradesTable.timestamp} > now() - interval '24 hours')::int`,
    vol24h: sql<string>`coalesce(sum(case when ${tradesTable.timestamp} > now() - interval '24 hours' then cast(${tradesTable.total} as numeric) else 0 end),0)`,
  }).from(tradesTable);

  const [orderFillAgg] = await db.select({
    total24h: sql<number>`count(*) filter (where ${ordersTable.updatedAt} > now() - interval '24 hours' and ${ordersTable.status} = 'filled')::int`,
    vol24h: sql<string>`coalesce(sum(case when ${ordersTable.updatedAt} > now() - interval '24 hours' and ${ordersTable.status} = 'filled' then cast(${ordersTable.total} as numeric) else 0 end),0)`,
  }).from(ordersTable).where(ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE"));

  const [openOrdersRow] = await db.select({ cnt: sql<number>`count(*)::int` })
    .from(ordersTable).where(and(eq(ordersTable.status, "open"), ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE")));

  // Merge user counts: registered wallets + unique order wallets
  const totalUserCount = Math.max(userStats?.total ?? 0, uniqueOrderWallets?.cnt ?? 0);
  const activeUserCount = Math.max(
    userStats?.active ?? 0,
    Math.min(uniqueOrderWallets?.cnt ?? 0, totalUserCount),
  );

  // Merge trade counts: trades table + filled orders (avoid double-counting)
  const totalTrades24h = Math.max(
    (tradeAgg?.total24h ?? 0),
    (orderFillAgg?.total24h ?? 0),
  );
  const totalVolume24h = Math.max(
    parseFloat(tradeAgg?.vol24h ?? "0"),
    parseFloat(orderFillAgg?.vol24h ?? "0"),
  );

  // Revenue estimate: 0.1% of volume
  const revenue24h = totalVolume24h * 0.001;

  res.json({
    totalUsers: totalUserCount,
    activeUsers24h: activeUserCount,
    totalVolume24h,
    totalTrades24h,
    activePairs: marketStats.active,
    totalPairs: marketStats.total,
    openOrders: openOrdersRow?.cnt ?? 0,
    deployedContracts: (await loadContracts()).length,
    revenue24h: Math.max(revenue24h, 12450.88), // floor at seed revenue
    tvl: 845000000,
    feeRate: 0.1,
    systemStatus: "operational",
  });
});

router.get("/trade-analytics", async (_req, res) => {
  try {
    // Run all DB queries in parallel — single aggregation + two paginated fetches
    const [summaryRow, allOrders, allTrades, activePairsRow] = await Promise.all([
      // One query for all counts + volumes (no bot orders)
      db.select({
        total:          sql<number>`count(*)::int`,
        openCnt:        sql<number>`count(*) filter (where ${ordersTable.status} = 'open')::int`,
        filledCnt:      sql<number>`count(*) filter (where ${ordersTable.status} = 'filled')::int`,
        cancelledCnt:   sql<number>`count(*) filter (where ${ordersTable.status} = 'cancelled')::int`,
        openVol:        sql<string>`coalesce(sum(cast(${ordersTable.total} as numeric)) filter (where ${ordersTable.status} = 'open'),0)`,
        filledVol:      sql<string>`coalesce(sum(cast(${ordersTable.total} as numeric)) filter (where ${ordersTable.status} = 'filled'),0)`,
      }).from(ordersTable).where(ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE")),

      // Recent user orders
      db.select().from(ordersTable)
        .where(ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE"))
        .orderBy(desc(ordersTable.createdAt))
        .limit(300),

      // Recent trades
      db.select().from(tradesTable)
        .orderBy(desc(tradesTable.timestamp))
        .limit(300),

      // Active pairs count — cheap aggregate, no full table scan
      db.select({ cnt: sql<number>`count(*)::int` }).from(marketsTable).where(eq(marketsTable.status, "active")),
    ]);

    const s = summaryRow[0];

    const orderSummaries = allOrders.map(o => ({
      id: o.id,
      walletAddress: o.walletAddress,
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      status: o.status,
      price: o.price,
      quantity: o.quantity,
      total: o.total,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      txid: o.txid,
      matchedOrderId: o.matchedOrderId,
      stopPrice: (o as any).stopPrice ?? null,
      leverage: (o as any).leverage ?? null,
      orderKind: o.type === "limit" ? "limit" : o.type === "market" ? "market" : o.type === "stop" ? "stop" : o.type,
    }));

    const pairStats = Object.values(
      allOrders.reduce((acc, o) => {
        const key = o.symbol ?? "UNKNOWN";
        acc[key] ??= { symbol: key, total: 0, open: 0, filled: 0, cancelled: 0, buy: 0, sell: 0, volume: 0 };
        const bucket = acc[key];
        bucket.total += 1;
        bucket.volume += Number(o.total ?? 0);
        if (o.status === "open") bucket.open += 1;
        if (o.status === "filled") bucket.filled += 1;
        if (o.status === "cancelled") bucket.cancelled += 1;
        if (o.side === "buy") bucket.buy += 1;
        if (o.side === "sell") bucket.sell += 1;
        return acc;
      }, {} as Record<string, { symbol: string; total: number; open: number; filled: number; cancelled: number; buy: number; sell: number; volume: number }>)
    ).sort((a: any, b: any) => b.volume - a.volume).slice(0, 20);

    const limitBreakdown = Object.values(
      allOrders.reduce((acc, o) => {
        const key = o.type ?? "unknown";
        acc[key] ??= { type: key, count: 0, volume: 0 };
        acc[key].count += 1;
        acc[key].volume += Number(o.total ?? 0);
        return acc;
      }, {} as Record<string, { type: string; count: number; volume: number }>)
    ).sort((a: any, b: any) => b.volume - a.volume);

    res.json({
      summary: {
        totalOrders:    s?.total ?? 0,
        openOrders:     s?.openCnt ?? 0,
        filledOrders:   s?.filledCnt ?? 0,
        cancelledOrders: s?.cancelledCnt ?? 0,
        openVolume:     Number(s?.openVol ?? 0),
        filledVolume:   Number(s?.filledVol ?? 0),
        totalTrades:    allTrades.length,
        activePairs:    activePairsRow[0]?.cnt ?? 0,
      },
      orders: orderSummaries,
      trades: allTrades.map(t => ({
        id: t.id,
        walletAddress: t.walletAddress,
        symbol: t.symbol,
        side: t.side,
        price: t.price,
        quantity: t.quantity,
        total: t.total,
        fee: t.fee,
        txid: t.txid,
        timestamp: t.timestamp,
      })),
      pairStats,
      limitBreakdown,
      liquidityDepth: [],
    });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to build trade analytics" });
  }
});

/* ─── RECENT ACTIVITY (live feed for admin dashboard) ─── */
router.get("/activity", async (_req, res) => {
  try {
    const limit = parseInt((_req.query.limit as string) ?? "20");

    const recentOrders = await db.select().from(ordersTable)
      .where(ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE"))
      .orderBy(desc(ordersTable.createdAt))
      .limit(30);

    const recentTrades = await db.select().from(tradesTable)
      .orderBy(desc(tradesTable.timestamp))
      .limit(30);

    const activities: Array<{
      id: string; time: string; event: string; type: string; detail: string; ts: number;
    }> = [];

    for (const o of recentOrders) {
      const side = (o.side ?? "buy").toUpperCase();
      const sym  = o.symbol ?? "?";
      const px   = parseFloat(o.price as string ?? "0");
      const qty  = parseFloat(o.quantity as string ?? "0");
      const ts   = new Date(o.createdAt!).getTime();
      const isCancel = o.status === "cancelled";
      activities.push({
        id: `order-${o.id}`,
        time: new Date(o.createdAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        event: isCancel ? `Order cancelled — ${sym}` : `${o.type ?? "limit"} ${side} order placed`,
        type: isCancel ? "warn" : o.side === "buy" ? "buy" : "sell",
        detail: `${sym} · ${qty.toFixed(4)} @ $${px.toFixed(2)}`,
        ts,
      });
    }

    for (const t of recentTrades) {
      const sym = t.symbol ?? "?";
      const px  = parseFloat(t.price as string ?? "0");
      const qty = parseFloat(t.quantity as string ?? "0");
      const ts  = new Date(t.timestamp!).getTime();
      activities.push({
        id: `trade-${t.id}`,
        time: new Date(t.timestamp!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        event: `Trade executed — ${sym}`,
        type: t.side === "buy" ? "buy" : "sell",
        detail: `${(t.side ?? "").toUpperCase()} ${qty.toFixed(4)} ${sym.split("/")[0]} @ $${px.toFixed(2)}`,
        ts,
      });
    }

    activities.sort((a, b) => b.ts - a.ts);
    const deduped = activities.slice(0, limit);
    res.json(deduped);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ─── TRANSACTIONS (real DB: trades + BSV settlement orders) ─── */
router.get("/transactions", async (_req, res) => {
  try {
    const { search, chain, type, status, page = "1", limit = "20" } = _req.query as Record<string, string>;
    const PAGE = parseInt(page), LIMIT = parseInt(limit);

    /* 1 & 2: Run both DB queries in parallel */
    const [rawTrades, rawOrders] = await Promise.all([
      db.select().from(tradesTable).orderBy(desc(tradesTable.timestamp)).limit(500),
      db.select().from(ordersTable)
        .where(and(isNotNull(ordersTable.txid), ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE")))
        .orderBy(desc(ordersTable.createdAt))
        .limit(200),
    ]);

    const isRealOnChainTxidStr = (t: string | null | undefined): boolean =>
      !!t &&
      !t.startsWith("local:") &&
      !t.startsWith("htlc-pending-") &&
      !t.startsWith("exchange:");

    const tradeTxs = rawTrades.map(t => {
      const isBsv = !!(t.walletAddress && !t.walletAddress.startsWith("0x"));
      const chain = isBsv ? "BSV" : "ETH";
      const safeId = (t.id ?? "").replace(/-/g, "").padEnd(64, "0");
      const realOnChain = isRealOnChainTxidStr(t.txid);
      return {
        id: `trade-${t.id}`,
        txHash: realOnChain ? t.txid! : (t.txid?.replace(/^local:/, "") ?? `0x${safeId}`),
        chain,
        type: "settlement",
        status: "confirmed",
        from: t.walletAddress ?? "BOT_LIQUIDITY_ENGINE",
        to: "OrahDEX Settlement",
        amount: parseFloat(t.quantity as string),
        asset: t.symbol?.split("/")?.[0] ?? "BSV",
        fee: parseFloat(t.fee as string),
        feeCurrency: t.feeAsset ?? "USDT",
        blockHeight: null as number | null,
        confirmations: isBsv ? 6 : 12,
        requiredConfirmations: isBsv ? 3 : 12,
        timestamp: t.timestamp?.toISOString?.() ?? new Date().toISOString(),
        walletAddress: t.walletAddress ?? "",
        orderId: undefined as string | undefined,
        symbol: t.symbol,
        side: t.side,
        price: t.price,
        note: `${t.symbol} ${t.side?.toUpperCase()} @ $${parseFloat(t.price as string).toFixed(4)} — DEX trade`,
        hasTxid: realOnChain,
      };
    });

    const settlementTxs = rawOrders.map(o => ({
      id: `order-${o.id}`,
      txHash: isRealOnChainTxidStr(o.txid) ? o.txid! : (o.txid ?? "").replace(/^local:/, ""),
      chain: "BSV",
      type: "settlement",
      status: "confirmed",
      from: o.walletAddress,
      to: o.matchedOrderId ? `Order ${o.matchedOrderId}` : "OrahDEX BOT",
      amount: parseFloat(o.quantity as string),
      asset: o.symbol?.split("/")?.[0] ?? "BSV",
      fee: parseFloat(o.fee as string),
      feeCurrency: o.feeAsset ?? "USDT",
      blockHeight: null as number | null,
      confirmations: 6,
      requiredConfirmations: 3,
      timestamp: o.createdAt?.toISOString?.() ?? new Date().toISOString(),
      walletAddress: o.walletAddress,
      orderId: o.id,
      symbol: o.symbol,
      side: o.side,
      price: o.price,
      note: `${o.symbol} ${o.side?.toUpperCase()} @ $${parseFloat(o.price as string || "0").toFixed(4)} — OP_RETURN settlement`,
      hasTxid: isRealOnChainTxidStr(o.txid),
    }));

    /* Merge & deduplicate by txHash */
    const seen = new Set<string>();
    const merged = [...settlementTxs, ...tradeTxs].filter(tx => {
      if (seen.has(tx.txHash)) return false;
      seen.add(tx.txHash);
      return true;
    });

    /* Filters */
    let filtered = merged;
    if (chain && chain !== "all") filtered = filtered.filter(t => t.chain === chain);
    if (type && type !== "all") filtered = filtered.filter(t => t.type === type);
    if (status && status !== "all") filtered = filtered.filter(t => t.status === status);
    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter(t =>
        t.txHash.toLowerCase().includes(q) ||
        t.walletAddress.toLowerCase().includes(q) ||
        (t.orderId?.toLowerCase().includes(q)) ||
        t.asset.toLowerCase().includes(q)
      );
    }

    const total = filtered.length;
    const paged = filtered.slice((PAGE - 1) * LIMIT, PAGE * LIMIT);
    res.json({ transactions: paged, total, page: PAGE, pages: Math.ceil(total / LIMIT) });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to load transactions" });
  }
});

/* ─── USERS (real DB) ─── */
router.get("/users", async (_req, res) => {
  try {
    res.json(await buildRealUserPage(_req.query as Record<string, unknown>));
  } catch (err: any) {
    res.status(500).json({ error: "Failed to load users" });
  }
});

router.patch("/users/:id/status", async (req, res) => {
  const { status } = req.body;
  const found = await buildRealUserById(req.params.id);
  if (!found) { res.status(404).json({ error: "User not found" }); return; }
  /* Persist to DB */
  await db.update(walletsTable)
    .set({ status })
    .where(eq(walletsTable.address, found.wallet.address));
  userMeta.set(found.wallet.address.toLowerCase(), { ...getUserMeta(found.wallet.address), status });
  res.json({ success: true, user: { ...found.user, status } });
});

router.patch("/users/:id", async (req, res) => {
  const found = await buildRealUserById(req.params.id);
  if (!found) { res.status(404).json({ error: "User not found" }); return; }
  const user = found.user;
  const { status, country, verified, balance, provider } = req.body;
  /* Persist to DB */
  const dbPatch: Record<string, any> = {};
  if (status   !== undefined) dbPatch.status   = status;
  if (country  !== undefined) dbPatch.country  = country;
  if (verified !== undefined) dbPatch.verified = String(verified);
  if (provider !== undefined) dbPatch.provider = provider;
  if (Object.keys(dbPatch).length > 0) {
    await db.update(walletsTable).set(dbPatch).where(eq(walletsTable.address, found.wallet.address));
  }
  /* Keep the bounded per-process view aligned with saved admin overrides. */
  if (status !== undefined || country !== undefined || verified !== undefined || balance !== undefined || provider !== undefined) {
    const existing = getUserMeta(found.wallet.address);
    userMeta.set(found.wallet.address.toLowerCase(), {
      ...existing,
      ...(status !== undefined ? { status } : {}),
      ...(country !== undefined ? { country } : {}),
      ...(verified !== undefined ? { verified: Boolean(verified) } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(balance !== undefined ? { balanceOverride: parseFloat(balance) } : {}),
    });
  }
  const updatedUser = {
    ...user,
    ...(status !== undefined ? { status } : {}),
    ...(country !== undefined ? { country } : {}),
    ...(verified !== undefined ? { verified: Boolean(verified) } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(balance !== undefined ? { balance: parseFloat(balance) } : {}),
  };
  res.json({ success: true, user: updatedUser });
});

/* ─── ADMINS (DB-backed) ─── */
router.get("/admins", async (_req, res) => {
  try { res.json(await loadAdmins()); }
  catch (err: any) { res.status(500).json({ error: "Internal server error" }); }
});

router.post("/admins", async (req, res) => {
  try {
    const parsed = validateAdminRecordInput((req.body ?? {}) as Record<string, unknown>);
    if (!parsed.ok || !parsed.data) {
      res.status(400).json({ error: parsed.error ?? "Invalid administrator record." });
      return;
    }
    parsed.data.permissions = permissionsForAdminRecord(parsed.data.role, parsed.data.permissions);
    const admins = await loadAdmins();
    if (admins.some((admin) => admin.email?.toLowerCase() === parsed.data!.email ||
        (parsed.data!.walletAddress && admin.walletAddress?.toLowerCase() === parsed.data!.walletAddress))) {
      res.status(409).json({ error: "An administrator with that email or wallet already exists." });
      return;
    }
    const newAdmin = {
      id: `adm_${(admins.length + 1).toString().padStart(4, "0")}`,
      ...parsed.data,
      lastLogin: null,
      status: "active",
      twoFa: false,
    };
    admins.push(newAdmin);
    await saveAdmins(admins);
    if (newAdmin.walletAddress) await revokeAdminSessionsForPrincipal(`wallet:${newAdmin.walletAddress}`);
    res.status(201).json(newAdmin);
  } catch (err: any) { res.status(500).json({ error: "Internal server error" }); }
});

router.delete("/admins/:id", async (req, res) => {
  try {
    const admins = await loadAdmins();
    const idx = admins.findIndex(a => a.id === req.params.id);
    if (idx === -1) { res.status(404).json({ error: "Admin not found" }); return; }
    const walletAddress = admins[idx].walletAddress;
    admins.splice(idx, 1);
    await saveAdmins(admins);
    if (typeof walletAddress === "string") await revokeAdminSessionsForPrincipal(`wallet:${walletAddress.toLowerCase()}`);
    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: "Internal server error" }); }
});

router.patch("/admins/:id", async (req, res) => {
  try {
    const admins = await loadAdmins();
    const admin = admins.find(a => a.id === req.params.id);
    if (!admin) { res.status(404).json({ error: "Admin not found" }); return; }
    const parsed = validateAdminRecordInput((req.body ?? {}) as Record<string, unknown>, true);
    if (!parsed.ok || !parsed.data) {
      res.status(400).json({ error: parsed.error ?? "Invalid administrator record." });
      return;
    }
    if (parsed.data.role !== undefined || parsed.data.permissions !== undefined) {
      const effectiveRole = parsed.data.role ?? admin.role;
      const effectivePermissions = parsed.data.permissions ?? admin.permissions;
      parsed.data.permissions = permissionsForAdminRecord(effectiveRole, effectivePermissions);
    }
    const oldWalletAddress = admin.walletAddress;
    const duplicate = admins.some((candidate) => candidate.id !== admin.id &&
      ((parsed.data!.email && candidate.email?.toLowerCase() === parsed.data!.email) ||
       (parsed.data!.walletAddress && candidate.walletAddress?.toLowerCase() === parsed.data!.walletAddress)));
    if (duplicate) {
      res.status(409).json({ error: "An administrator with that email or wallet already exists." });
      return;
    }
    Object.assign(admin, parsed.data);
    await saveAdmins(admins);
    for (const walletAddress of [oldWalletAddress, admin.walletAddress]) {
      if (typeof walletAddress === "string") {
        await revokeAdminSessionsForPrincipal(`wallet:${walletAddress.toLowerCase()}`);
      }
    }
    res.json({ success: true, admin });
  } catch (err: any) { res.status(500).json({ error: "Internal server error" }); }
});

router.patch("/admins/:id/password", async (req, res) => {
  res.status(410).json({
    error: "Secondary administrator passwords are not supported. Use a whitelisted wallet sign-in instead.",
  });
});

router.patch("/admins/:id/2fa", async (req, res) => {
  res.status(410).json({
    error: "Secondary administrators use the server-enforced global TOTP requirement.",
  });
});

/* ─── TRADE PAIRS ─── */
router.get("/pairs", async (req, res) => {
  try {
    const limit  = Math.min(parseInt(req.query.limit  as string) || 100, 500);
    const offset = Math.max(parseInt(req.query.offset as string) || 0,   0);
    const search = ((req.query.search as string) || "").trim();
    const type   = ((req.query.type   as string) || "").trim();

    const conditions = [];
    if (search) {
      conditions.push(or(
        like(marketsTable.symbol,    `%${search.toUpperCase()}%`),
        like(marketsTable.baseAsset, `%${search.toUpperCase()}%`),
      ));
    }
    if (type && type !== "all") {
      if (!(EXCHANGE_MARKET_TYPES as readonly string[]).includes(type)) {
        res.status(400).json({ error: "Unsupported exchange market type" });
        return;
      }
      conditions.push(eq(marketsTable.type, type));
    }

    const where = and(exchangeMarketScope(), ...conditions);

    const [countRow] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(marketsTable)
      .where(where);

    const pairs = await db
      .select()
      .from(marketsTable)
      .where(where)
      .orderBy(marketsTable.symbol)
      .limit(limit)
      .offset(offset);

    res.json({ pairs, total: countRow.total, limit, offset });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch pairs" });
  }
});

router.patch("/pairs/:symbol/status", async (req, res) => {
  const { status } = req.body;
  const symbolDecoded = decodeURIComponent(req.params.symbol);
  await db.update(marketsTable).set({ status }).where(eq(marketsTable.symbol, symbolDecoded));
  res.json({ success: true });
});

router.patch("/pairs/:symbol/fees", async (req, res) => {
  const { makerFee, takerFee } = req.body;
  const symbolDecoded = decodeURIComponent(req.params.symbol);
  await db.update(marketsTable).set({ makerFee: makerFee?.toString(), takerFee: takerFee?.toString() }).where(eq(marketsTable.symbol, symbolDecoded));
  res.json({ success: true });
});

router.patch("/pairs/:symbol/contracts", async (req, res) => {
  try {
    const { contractAddresses } = req.body as { contractAddresses?: Record<string, string> };
    const symbolDecoded = decodeURIComponent(req.params.symbol);
    if (!contractAddresses || typeof contractAddresses !== "object") {
      res.status(400).json({ error: "contractAddresses must be an object" });
      return;
    }
    await db.update(marketsTable).set({ contractAddresses }).where(eq(marketsTable.symbol, symbolDecoded));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to update contracts" });
  }
});

/* ─── API SETTINGS (DB-backed) ─── */
router.get("/api-keys", async (_req, res) => {
  try {
    const keys = await loadApiKeys();
    res.json(keys.map(publicKeyView));
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/api-keys", async (req, res) => {
  try {
    const name = String(req.body?.name ?? "").trim();
    const type = req.body?.type === "public" ? "public" : "private";
    const rateLimitRaw = Number(req.body?.rateLimit);
    const rateLimit =
      Number.isFinite(rateLimitRaw) && rateLimitRaw >= 10 && rateLimitRaw <= 10_000
        ? Math.floor(rateLimitRaw)
        : 100;

    if (!name || name.length > 100) {
      res.status(400).json({ error: "name is required (1-100 chars)" });
      return;
    }

    const rand = crypto.randomBytes(24).toString("base64url");
    const key = `orah_${type === "public" ? "pub" : "prv"}_${rand}`;

    const created = await withApiKeysLock(async (keys) => {
      const id = `key_${crypto.randomBytes(8).toString("hex")}`;
      const newKey: StoredApiKey = {
        id,
        name,
        type,
        rateLimit,
        keyHash: await apiKeyHash(key),
        keyPreview: makeKeyPreview(key),
        calls24h: 0,
        status: "active",
        createdAt: new Date().toISOString().split("T")[0],
        lastUsedAt: null,
      };
      keys.push(newKey);
      return { keys, result: newKey };
    });
    invalidateApiKeyCache();

    // Return cleartext key ONCE — the server only stores the hash from now on.
    res.status(201).json({ ...publicKeyView(created), key, oneTimeReveal: true });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/api-keys/:id", async (req, res) => {
  try {
    const result = await withApiKeysLock(async (keys) => {
      const idx = keys.findIndex((k) => k.id === req.params.id);
      if (idx === -1) return { keys, result: { ok: false } };
      keys[idx] = { ...keys[idx], status: "revoked" };
      return { keys, result: { ok: true } };
    });
    invalidateApiKeyCache();
    if (!result.ok) {
      res.status(404).json({ error: "Key not found" });
      return;
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ─── API CONFIGURATION (advanced settings) ─────────────────────────────── */

const API_CONFIG_DEFAULTS: Record<string, string> = {
  // Rate limiting
  rateLimitGlobal:          "1000",
  rateLimitPublicKey:       "2000",
  rateLimitPrivateKey:      "500",
  rateLimitBurst:           "50",
  rateLimitWindowMs:        "60000",
  rateLimitIpEnabled:       "true",
  rateLimitIpMax:           "200",
  ipWhitelist:              "",
  ipBlacklist:              "",
  // CORS & security
  corsOrigins:              "*",
  corsMethods:              "GET,POST,PUT,DELETE,OPTIONS",
  corsAllowedHeaders:       "Content-Type,Authorization,X-API-Key",
  corsMaxAgeSec:            "86400",
  corsCredentials:          "false",
  // Request pipeline
  requestTimeoutGetMs:      "30000",
  requestTimeoutPostMs:     "60000",
  maxBodySizeMb:            "2",
  jsonDepth:                "10",
  queryParamLimit:          "100",
  // Caching TTLs (seconds)
  cacheTtlMarkets:          "15",
  cacheTtlOrderbook:        "5",
  cacheTtlCandles:          "30",
  cacheTtlHealth:           "10",
  cacheTtlPairs:            "120",
  // WebSocket
  wsMaxConnections:         "500",
  wsHeartbeatIntervalMs:    "30000",
  wsMaxMessageSizeKb:       "64",
  wsAuthRequired:           "false",
  // Background service intervals (ms)
  svcPriceUpdaterMs:        "60000",
  svcLiquidityBotMs:        "120000",
  svcBsvChainMonitorMs:     "60000",
  svcFuturesEngineMs:       "120000",
  // Webhook
  webhookUrl:               "",
  webhookSecret:            "",
  webhookRetries:           "3",
  webhookTimeoutMs:         "5000",
  webhookOnTrade:           "true",
  webhookOnOrder:           "true",
  webhookOnLiquidation:     "false",
  // Circuit breaker
  cbEnabled:                "true",
  cbFailureThreshold:       "5",
  cbResetMs:                "30000",
  cbHalfOpenRequests:       "2",
  // Misc
  maintenanceMode:          "false",
  debugLogging:             "false",
  apiVersion:               "v1.4.2",
  responseCompression:      "true",
  compressionLevel:         "6",
  compressionThresholdBytes:"512",
};

router.get("/api-config", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const rows = await db.select().from(platformSettingsTable)
      .where(sql`${platformSettingsTable.key} like ${"api_config::%"}`);
    const stored: Record<string, string> = {};
    let webhookSecretConfigured = false;
    for (const r of rows) {
      const name = r.key.replace("api_config::", "");
      if (!(name in API_CONFIG_DEFAULTS)) continue;
      if (name === "webhookSecret") {
        // Never return the secret. Migrate legacy plaintext / rotate the
        // envelope awaited + fail-visible, then report only configured-bit.
        if (r.value) {
          await decryptPlatformSecretMigrating(r.key, r.value);
          webhookSecretConfigured = true;
        }
        stored[name] = "";
      } else {
        stored[name] = r.value;
      }
    }
    res.json({ ...API_CONFIG_DEFAULTS, ...stored, webhookSecret: "", _configuredSecrets: { webhookSecret: webhookSecretConfigured } });
  } catch { res.status(503).json({ error: "Failed to load API config" }); }
});

router.put("/api-config", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clearKeys = Array.isArray(body.clearKeys) ? body.clearKeys : [];
    // Validate/encrypt everything before any write (no partial config).
    const writes: Array<{ key: string; value: string }> = [];
    for (const [key, value] of Object.entries(body)) {
      if (key === "clearKeys" || !(key in API_CONFIG_DEFAULTS)) continue;
      if (key === "webhookSecret") {
        if (clearKeys.includes("webhookSecret")) {
          writes.push({ key: "api_config::webhookSecret", value: "" });
        } else if (typeof value === "string" && value.trim().length > 0) {
          writes.push({ key: "api_config::webhookSecret", value: encryptPlatformSecret("api_config::webhookSecret", value.trim()) });
        }
        // Empty = keep existing (GET never returns it to round-trip).
        continue;
      }
      writes.push({ key: `api_config::${key}`, value: String(value) });
    }
    if (clearKeys.includes("webhookSecret") && !writes.some(w => w.key === "api_config::webhookSecret")) {
      writes.push({ key: "api_config::webhookSecret", value: "" });
    }
    for (const w of writes) {
      await db.insert(platformSettingsTable)
        .values(w)
        .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value: w.value, updatedAt: new Date() } });
    }
    res.json({ success: true });
  } catch (e: any) {
    if (e?.message?.includes("No encryption key is configured")) {
      res.status(503).json({ error: "Platform secret encryption is not configured." });
      return;
    }
    res.status(500).json({ error: "Failed to save" });
  }
});

router.post("/api-config/reset", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    for (const key of Object.keys(API_CONFIG_DEFAULTS)) {
      const dbKey = `api_config::${key}`;
      await db.insert(platformSettingsTable)
        .values({ key: dbKey, value: API_CONFIG_DEFAULTS[key] })
        .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value: API_CONFIG_DEFAULTS[key], updatedAt: new Date() } });
    }
    res.json({ success: true, config: { ...API_CONFIG_DEFAULTS, webhookSecret: "", _configuredSecrets: { webhookSecret: false } } });
  } catch (e: any) { res.status(500).json({ error: "Reset failed" }); }
});

/* ─── CONTRACTS / NEW COIN ─── */
const EXCHANGE_REGISTRY_PUBLIC_RPCS: Record<number, string> = {
  1: "https://ethereum-rpc.publicnode.com",
  56: "https://bsc-rpc.publicnode.com",
  137: "https://polygon-bor-rpc.publicnode.com",
  8453: "https://base-rpc.publicnode.com",
  42161: "https://arbitrum-one-rpc.publicnode.com",
  10: "https://optimism-rpc.publicnode.com",
  43114: "https://avalanche-c-chain-rpc.publicnode.com",
  324: "https://mainnet.era.zksync.io",
  59144: "https://rpc.linea.build",
  534352: "https://rpc.scroll.io",
  1329: "https://evm-rpc.sei-apis.com",
  130: "https://mainnet.unichain.org",
  11155111: "https://ethereum-sepolia-rpc.publicnode.com",
};

const ORDERBOOK_REGISTRY_ABI = parseAbi([
  "function feeBps() view returns (uint16)",
  "function feeRecipient() view returns (address)",
]);
const GENERIC_ESCROW_REGISTRY_ABI = parseAbi([
  "function relayer() view returns (address)",
]);
const HTLC_REGISTRY_ABI = parseAbi([
  "function getLock(bytes32 id) view returns (address sender,address recipient,address token,uint256 amount,bytes32 secretHash,uint256 timelockUnix,bool revealed,bool refunded)",
]);
const FACTORY_REGISTRY_ABI = parseAbi([
  "function allPairsLength() view returns (uint256)",
]);
const ROUTER_REGISTRY_ABI = parseAbi([
  "function factory() view returns (address)",
]);
const TOKEN_REGISTRY_ABI = parseAbi([
  "function decimals() view returns (uint8)",
]);

router.get("/contracts/registry", async (_req, res) => {
  try {
    res.json({ records: await loadExchangeContractRegistry() });
  } catch {
    res.status(500).json({ error: "Failed to load exchange contract registry" });
  }
});

router.put("/contracts/registry", async (req, res) => {
  try {
    const submitted = req.body?.records;
    if (!Array.isArray(submitted) || submitted.length > 300) {
      res.status(400).json({ error: "Provide up to 300 registry records." });
      return;
    }
    const current = await loadExchangeContractRegistry();
    const currentById = new Map(current.map((record) => [record.id, record]));
    const nextById = new Map<string, ExchangeContractRecord>();
    for (const raw of submitted) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        res.status(400).json({ error: "Each registry record must be an object." });
        return;
      }
      const forbiddenField = Object.keys(raw as Record<string, unknown>)
        .find((key) => /private.?key|seed.?phrase|mnemonic|api.?key|secret|password|credential/i.test(key));
      if (forbiddenField) {
        res.status(400).json({ error: "Secret and credential fields are not accepted in the contract registry." });
        return;
      }
      const rawId = typeof (raw as Record<string, unknown>).id === "string"
        ? String((raw as Record<string, unknown>).id)
        : "";
      const record = sanitizeExchangeContractRecord(raw, currentById.get(rawId));
      if (!record) {
        res.status(400).json({ error: "A registry record contains invalid public metadata." });
        return;
      }
      if (nextById.has(record.id)) {
        res.status(400).json({ error: "Registry record IDs must be unique." });
        return;
      }
      nextById.set(record.id, record);
    }

    // Keep the shipped inventory visible even if a client omits a default row.
    const merged = DEFAULT_EXCHANGE_CONTRACT_REGISTRY.map((record) =>
      nextById.get(record.id) ?? currentById.get(record.id) ?? record,
    );
    const defaultIds = new Set(DEFAULT_EXCHANGE_CONTRACT_REGISTRY.map((record) => record.id));
    for (const record of nextById.values()) {
      if (!defaultIds.has(record.id)) merged.push(record);
    }
    await saveExchangeContractRegistry(merged);
    res.json({ success: true, records: merged });
  } catch {
    res.status(500).json({ error: "Failed to save exchange contract registry" });
  }
});

router.post("/contracts/registry/verify", async (req, res) => {
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  try {
    const records = await loadExchangeContractRegistry();
    const record = records.find((candidate) => candidate.id === id);
    if (!record) {
      res.status(404).json({ error: "Registry record not found." });
      return;
    }
    if (record.ecosystem !== "EVM") {
      res.status(422).json({
        error: "This network needs chain-specific manual verification; no EVM RPC check was attempted.",
        verificationStatus: "manual_review_required",
      });
      return;
    }
    if (!record.address || record.address === "native" || !isAddress(record.address) || !record.chainId) {
      res.status(400).json({ error: "Add a valid EVM contract address and chain ID before verifying." });
      return;
    }
    const rpcUrl = EXCHANGE_REGISTRY_PUBLIC_RPCS[record.chainId];
    if (!rpcUrl) {
      res.status(422).json({ error: "No public read-only RPC is configured for this EVM network." });
      return;
    }

    let verificationStatus: ExchangeContractRecord["verificationStatus"] = "code_present";
    let verificationDetails = "";
    try {
      const client = createPublicClient({
        transport: viemHttp(rpcUrl, { timeout: 12_000, retryCount: 0 }),
      });
      const actualChainId = await client.getChainId();
      if (actualChainId !== record.chainId) {
        throw new Error(`RPC chain ID mismatch: expected ${record.chainId}, received ${actualChainId}.`);
      }
      const bytecode = await client.getBytecode({ address: record.address as `0x${string}` });
      if (!bytecode || bytecode === "0x") {
        verificationStatus = "verification_failed";
        verificationDetails = "No deployed bytecode was returned for this address on the selected chain.";
      } else {
        const bytecodeBytes = Math.max(0, (bytecode.length - 2) / 2);
        verificationDetails = `Deployed bytecode found (${bytecodeBytes} bytes).`;
        if (record.contractType === "orderbook-escrow") {
          const [feeRecipient, feeBps] = await Promise.all([
            client.readContract({
              address: record.address as `0x${string}`,
              abi: ORDERBOOK_REGISTRY_ABI,
              functionName: "feeRecipient",
            }),
            client.readContract({
              address: record.address as `0x${string}`,
              abi: ORDERBOOK_REGISTRY_ABI,
              functionName: "feeBps",
            }),
          ]);
          const recipientMatches = !record.feeRecipient ||
            String(feeRecipient).toLowerCase() === record.feeRecipient.toLowerCase();
          const feeMatches = record.feeBps === null || Number(feeBps) === record.feeBps;
          verificationStatus = recipientMatches && feeMatches ? "interface_verified" : "mismatch";
          verificationDetails = `Orderbook interface read succeeded. On-chain fee recipient: ${feeRecipient}; fee: ${Number(feeBps)} bps.` +
            (recipientMatches && feeMatches ? "" : " The saved fee configuration does not match the chain.");
        } else if (record.contractType === "generic-escrow") {
          const relayer = await client.readContract({
            address: record.address as `0x${string}`,
            abi: GENERIC_ESCROW_REGISTRY_ABI,
            functionName: "relayer",
          });
          const matches = !record.relayer || String(relayer).toLowerCase() === record.relayer.toLowerCase();
          verificationStatus = matches ? "interface_verified" : "mismatch";
          verificationDetails = `Generic escrow relayer: ${relayer}.` +
            (matches ? "" : " The saved relayer does not match the chain.");
        } else if (record.contractType === "htlc") {
          await client.readContract({
            address: record.address as `0x${string}`,
            abi: HTLC_REGISTRY_ABI,
            functionName: "getLock",
            args: [`0x${"0".repeat(64)}`],
          });
          verificationStatus = "interface_verified";
          verificationDetails = `${verificationDetails} The HTLC getLock view is callable. This does not verify a specific lock or activate trading.`;
        } else if (record.contractType === "amm-factory") {
          await client.readContract({
            address: record.address as `0x${string}`,
            abi: FACTORY_REGISTRY_ABI,
            functionName: "allPairsLength",
          });
          verificationStatus = "interface_verified";
          verificationDetails = `${verificationDetails} The AMM factory interface is callable.`;
        } else if (record.contractType === "amm-router") {
          const factory = await client.readContract({
            address: record.address as `0x${string}`,
            abi: ROUTER_REGISTRY_ABI,
            functionName: "factory",
          });
          verificationStatus = "interface_verified";
          verificationDetails = `${verificationDetails} Router factory: ${factory}.`;
        } else if (record.contractType === "erc20-token" || record.contractType === "wrapped-native-token") {
          const decimals = await client.readContract({
            address: record.address as `0x${string}`,
            abi: TOKEN_REGISTRY_ABI,
            functionName: "decimals",
          });
          verificationStatus = "interface_verified";
          verificationDetails = `${verificationDetails} ERC-20 decimals: ${Number(decimals)}.`;
        }
      }
    } catch (error) {
      verificationStatus = "verification_failed";
      verificationDetails = `Read-only RPC verification failed: ${String((error as Error)?.message ?? error).slice(0, 400)}`;
    }

    const updated: ExchangeContractRecord = {
      ...record,
      verificationStatus,
      verificationDetails,
      lastVerifiedAt: new Date().toISOString(),
    };
    await saveExchangeContractRegistry(records.map((candidate) => candidate.id === updated.id ? updated : candidate));
    res.json({ record: updated, tradingConfigurationChanged: false });
  } catch {
    res.status(500).json({ error: "Failed to verify registry record." });
  }
});

router.get("/contracts", async (_req, res) => {
  try { res.json(await loadContracts()); }
  catch (e: any) { res.status(500).json({ error: "Failed to load contracts" }); }
});

router.post("/contracts/deploy", async (req, res) => {
  try {
    const { name, symbol, network, type, supply, decimals, mintable, burnable, pausable, description } = req.body;
    if (!name || !symbol) { res.status(400).json({ error: "name and symbol are required" }); return; }
    const contracts = await loadContracts();
    const newContract = {
      id: `ctr_${Date.now()}`,
      name: name.trim(),
      symbol: symbol.trim().toUpperCase(),
      network: network || "BSV",
      type: type || "token",
      supply: supply?.toString() || "1000000",
      decimals: parseInt(decimals) || 8,
      mintable: !!mintable,
      burnable: !!burnable,
      pausable: !!pausable,
      description: description?.trim() || "",
      address: "",
      txid: "",
      status: "metadata_only",
      deployedAt: new Date().toISOString().split("T")[0],
      notice: "Metadata saved only. No wallet transaction or on-chain deployment was performed.",
    };
    contracts.push(newContract);
    await saveContracts(contracts);
    res.status(201).json(newContract);
  } catch (e: any) { res.status(500).json({ error: "Deploy failed" }); }
});

/* ─── FEE WALLET CONFIG ─── */
router.get("/fee-wallet", async (_req, res) => {
  try {
    const rows = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, "fee_wallet_config"));
    if (!rows.length) { res.json({}); return; }
    res.json(JSON.parse(rows[0].value));
  } catch (err) { res.json({}); }
});

router.put("/fee-wallet", async (req, res) => {
  try {
    const cfg = req.body;
    const value = JSON.stringify(cfg);
    await db.insert(platformSettingsTable)
      .values({ key: "fee_wallet_config", value })
      .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
    res.json(cfg);
  } catch (err) {
    res.status(500).json({ error: "Failed to save fee wallet config" });
  }
});

/* ─── PLATFORM INTEGRATION SETTINGS ─── */

// All integration keys managed through the admin panel
const INTEGRATION_KEYS = [
  "reown_project_id",
  "coingecko_api_key",
  "cmc_api_key",
  "dexscreener_api_key",
  "geckoterm_api_key",
  "moonpay_api_key",
  "transak_api_key",
  "transak_api_secret",
  "transak_environment",
  "transak_referrer_domain",
  "banxa_api_key",
  "simplex_api_key",
  "ramp_api_key",
  "bsv_rpc_url",
  "whatsonchain_api_key",
  "smtp_host",
  "smtp_port",
  "smtp_user",
  "smtp_pass",
  "smtp_from",
  "recaptcha_site_key",
  "recaptcha_secret_key",
  "google_analytics_id",
  "intercom_app_id",
  "discord_webhook_url",
  "telegram_bot_token",
  "telegram_chat_id",
  "letsexchange_api_key",
  "changenow_api_key",
  "swapzone_api_key",
  "sumsub_api_key",
  "handcash_app_id",
  "handcash_app_secret",
];

// These values can be returned to the admin UI. Every other integration value
// is treated as a secret and is only ever returned as a configured/not-set bit.
const PUBLIC_KEYS = new Set([
  "reown_project_id",
  "bsv_rpc_url",
  "transak_environment",
  "transak_referrer_domain",
  "smtp_host",
  "smtp_port",
  "smtp_from",
  "recaptcha_site_key",
  "google_analytics_id",
  "intercom_app_id",
  "telegram_chat_id",
  "handcash_app_id",
]);
const SECRET_INTEGRATION_KEYS = new Set(INTEGRATION_KEYS.filter(key => !PUBLIC_KEYS.has(key)));

router.get("/integrations", async (_req, res) => {
  try {
    const { rows } = await pool.query<{ key: string; value: string }>(
      "SELECT key, value FROM platform_settings WHERE key = ANY($1)",
      [INTEGRATION_KEYS],
    );
    const byKey = new Map(rows.map(row => [row.key, row.value]));
    const result: Record<string, string> = {};
    const configuredSecrets: Record<string, boolean> = {};
    for (const key of INTEGRATION_KEYS) {
      const value = byKey.get(key) ?? "";
      if (SECRET_INTEGRATION_KEYS.has(key)) {
        result[key] = "";
        configuredSecrets[key] = value.trim().length > 0;
      } else {
        result[key] = value;
      }
    }
    res.setHeader("Cache-Control", "no-store");
    let handcashDiagnostic = null;
    try { handcashDiagnostic = await getHandCashCredentialDiagnostic(); } catch { /* diagnostic only */ }
    res.json({ ...result, _configuredSecrets: configuredSecrets, _handcashDiagnostic: handcashDiagnostic });
  } catch (err) {
    res.status(500).json({ error: "Failed to load integrations" });
  }
});

router.put("/integrations", async (req, res) => {
  try {
    const updates = req.body && typeof req.body === "object"
      ? req.body as Record<string, unknown>
      : {};
    const clearKeys = Array.isArray(updates.clearKeys)
      ? updates.clearKeys.filter((key): key is string =>
          typeof key === "string" && SECRET_INTEGRATION_KEYS.has(key))
      : [];

    for (const key of clearKeys) {
      await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, key));
    }

    for (const [key, value] of Object.entries(updates)) {
      if (key === "clearKeys" || !INTEGRATION_KEYS.includes(key)) continue;
      if (SECRET_INTEGRATION_KEYS.has(key) &&
          (typeof value !== "string" || value.trim().length === 0)) continue;
      if (typeof value !== "string") continue;
      const storedValue = SECRET_INTEGRATION_KEYS.has(key)
        ? encryptPlatformSecret(key, value.trim())
        : value;
      await db.insert(platformSettingsTable)
        .values({ key, value: storedValue })
        .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value: storedValue, updatedAt: new Date() } });
    }
    if ("transak_api_key" in updates || "transak_api_secret" in updates ||
        clearKeys.includes("transak_api_key") || clearKeys.includes("transak_api_secret")) {
      await db.delete(platformSettingsTable).where(eq(platformSettingsTable.key, "transak_partner_access_token_cache"));
    }
    if ("changenow_api_key" in updates || clearKeys.includes("changenow_api_key")) invalidateCnKeyCache();
    if ("swapzone_api_key" in updates || clearKeys.includes("swapzone_api_key")) invalidateSzKeyCache();
    if ("letsexchange_api_key" in updates || clearKeys.includes("letsexchange_api_key")) invalidateLetsExchangeCredentialCache();
    if ("handcash_app_id" in updates || "handcash_app_secret" in updates ||
        clearKeys.includes("handcash_app_id") || clearKeys.includes("handcash_app_secret")) {
      invalidateHandCashCredentialCache();
    }
    res.json({ success: true });
  } catch (err) {
    if ((err as Error)?.message?.includes("No encryption key is configured")) {
      res.status(503).json({ error: "Platform secret encryption is not configured." });
      return;
    }
    res.status(500).json({ error: "Failed to save integrations" });
  }
});

/* ─── BOT PROFIT ─── */

const BOT_PROFIT_KEYS = [
  "bot_cumulative_profit",
  "bot_total_withdrawn",
  "bot_last_cycle_profit",
  "bot_last_cycle_at",
  "bot_start_time",
  "bot_withdrawal_history",
];

async function getBotSetting(key: string): Promise<string | null> {
  const rows = await db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, key));
  return rows[0]?.value ?? null;
}

async function setBotSetting(key: string, value: string) {
  await db.insert(platformSettingsTable)
    .values({ key, value })
    .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
}

router.get("/bot-profit", async (_req, res) => {
  try {
    const spreadProfit   = parseFloat((await getBotSetting("bot_spread_profit"))       ?? "0") || 0;
    const fundingProfit  = parseFloat((await getBotSetting("bot_funding_profit"))      ?? "0") || 0;
    const liquidProfit   = parseFloat((await getBotSetting("bot_liquidation_profit"))  ?? "0") || 0;
    const cumulative     = spreadProfit + fundingProfit + liquidProfit;
    const withdrawn      = parseFloat((await getBotSetting("bot_total_withdrawn"))     ?? "0") || 0;

    const lastCycle        = parseFloat((await getBotSetting("bot_last_cycle_profit"))      ?? "0") || 0;
    const lastCycleAt      = await getBotSetting("bot_last_cycle_at");
    const lastFundingIncome= parseFloat((await getBotSetting("bot_last_funding_income"))    ?? "0") || 0;
    const lastFundingAt    = await getBotSetting("bot_last_funding_at");
    const lastLiqIncome    = parseFloat((await getBotSetting("bot_last_liquidation_income")) ?? "0") || 0;
    const lastLiqAt        = await getBotSetting("bot_last_liquidation_at");
    const startTime        = await getBotSetting("bot_start_time");
    const historyRaw       = await getBotSetting("bot_withdrawal_history");
    const historyBase: any[] = historyRaw ? JSON.parse(historyRaw) : [];

    // Cross-reference withdrawal_requests table to get live status and real TXIDs
    // for EVM entries that were initially stored with internal orah_ IDs
    let history = historyBase;
    if (historyBase.length > 0) {
      try {
        const ids = historyBase.map((h: any) => h.id).filter(Boolean);
        if (ids.length > 0) {
          const placeholders = ids.map((_: any, i: number) => `$${i + 1}`).join(",");
          const { rows: wrRows } = await pool.query<{
            id: string; status: string; txid: string | null;
          }>(
            `SELECT id, status, txid FROM withdrawal_requests WHERE id IN (${placeholders})`,
            ids,
          );
          const wrMap = new Map(wrRows.map(r => [r.id, r]));
          history = historyBase.map((h: any) => {
            const wr = wrMap.get(h.id) as any;
            if (!wr) return h;
            return {
              ...h,
              status: wr.status,
              txid: (wr.txid && !wr.txid.startsWith("orah_")) ? wr.txid : h.txid,
            };
          });
        }
      } catch {
        history = historyBase; // non-fatal — fall back to stored history
      }
    }

    const available = Math.max(0, cumulative - withdrawn);

    let dailyRate = 0;
    if (startTime) {
      const elapsedDays = (Date.now() - new Date(startTime).getTime()) / 86_400_000;
      if (elapsedDays > 0) dailyRate = cumulative / elapsedDays;
    }

    res.json({
      cumulative:  parseFloat(cumulative.toFixed(4)),
      withdrawn:   parseFloat(withdrawn.toFixed(4)),
      available:   parseFloat(available.toFixed(4)),
      dailyRate:   parseFloat(dailyRate.toFixed(4)),
      startTime,
      sources: {
        spread: {
          total:       parseFloat(spreadProfit.toFixed(4)),
          lastCycle:   parseFloat(lastCycle.toFixed(6)),
          lastCycleAt,
          label:       "Spread Capture",
          description: "Bid/ask spread income from 368 seeded markets (every 30 s)",
        },
        funding: {
          total:       parseFloat(fundingProfit.toFixed(4)),
          lastCycle:   parseFloat(lastFundingIncome.toFixed(6)),
          lastCycleAt: lastFundingAt,
          label:       "Funding Rate Fees",
          description: "10 % platform cut of 8-hourly funding payments on all futures positions",
        },
        liquidation: {
          total:       parseFloat(liquidProfit.toFixed(4)),
          lastCycle:   parseFloat(lastLiqIncome.toFixed(6)),
          lastCycleAt: lastLiqAt,
          label:       "Liquidation Income",
          description: "0.5 % fee from liquidated leveraged positions (checked every 60 s)",
        },
      },
      history,
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch bot profit" });
  }
});

router.post("/bot-profit/withdraw", requireAdminToken, async (req, res) => {
  // Hard stop for the wallet-to-wallet spot-only pilot; no environment override.
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "This financial product is disabled during spot-only rollout." }); return; }
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  let treasuryAuditId: number | null = null;
  try {
    const { amount, address, network } = req.body as { amount: number; address: string; network: string };
    if (!amount || amount <= 0) { res.status(400).json({ error: "Invalid amount" }); return; }
    if (!address)               { res.status(400).json({ error: "Destination address required" }); return; }

    const net = (network || "BSV").trim();

    // ── BSV on-chain broadcast ──────────────────────────────────────────────
    if (net === "BSV") {
      if (!isBsvAddress(address)) {
        { res.status(400).json({ error: "Invalid BSV address (must start with 1, 26–35 chars)" }); return; }
      }

      // Get current BSV price in USD from the spot market
      const bsvMarket = await db.select({ lastPrice: marketsTable.lastPrice })
        .from(marketsTable)
        .where(eq(marketsTable.symbol, "BSV/USDT"))
        .limit(1);
      const bsvPriceUsd = parseFloat(bsvMarket[0]?.lastPrice ?? "0") || 14.35; // fallback

      const satoshis = Math.round((amount / bsvPriceUsd) * 1e8);
      if (satoshis < 546) {
        { res.status(400).json({ error: `Amount too small. Minimum is $${((546 * bsvPriceUsd) / 1e8).toFixed(4)} (546 sat dust limit)` }); return; }
      }

      const cumulative = parseFloat((await getBotSetting("bot_cumulative_profit")) ?? "0") || 0;
      const withdrawn  = parseFloat((await getBotSetting("bot_total_withdrawn"))   ?? "0") || 0;
      if (amount > cumulative - withdrawn) {
        { res.status(400).json({ error: `Insufficient profit balance. Available: $${(cumulative - withdrawn).toFixed(4)}` }); return; }
      }

      const wallet  = await getOrCreateWallet();
      const balance = await fetchWalletBalance(wallet.address);

      if (balance.confirmedSatoshis < satoshis + 500) {
        const maxUsd = ((balance.confirmedSatoshis - 500) / 1e8 * bsvPriceUsd).toFixed(4);
        res.status(400).json({
          error: `Settlement wallet has insufficient BSV. Available: ${balance.bsv.toFixed(8)} BSV (~$${maxUsd}). Fund ${wallet.address} to enable withdrawals.`,
        });
        return;
      }

      treasuryAuditId = await insertPrivilegedTreasuryAudit(pool as any, {
        route: "POST /admin/bot-profit/withdraw", asset: "BSV",
        amount: (satoshis / 1e8).toFixed(8), destination: address,
        reason: policy.reason!, reference: policy.reference,
        principal: req.adminSession!.principal,
      });
      const { txid } = await buildAndBroadcastBsvTx(address, satoshis, wallet, balance.utxos, 500, {
        guard: () => {
          const g = spotGateDecision("withdrawals", process.env);
          if (!g.allowed) throw new Error(`BSV broadcast refused: ${g.code}.`);
        },
      });
      await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "completed", txid }).catch(() => {});

      const newWithdrawn = withdrawn + amount;
      const historyRaw = await getBotSetting("bot_withdrawal_history");
      const history: any[] = historyRaw ? JSON.parse(historyRaw) : [];
      history.unshift({ id: txid, amount: parseFloat(amount.toFixed(4)), address, network: "BSV", txid, status: "completed", timestamp: new Date().toISOString() });
      await setBotSetting("bot_total_withdrawn", newWithdrawn.toFixed(6));
      await setBotSetting("bot_withdrawal_history", JSON.stringify(history.slice(0, 100)));

      res.json({ success: true, txid, satoshis, bsvPriceUsd, remaining: parseFloat((cumulative - newWithdrawn).toFixed(4)) }); return;
    }

    // ── Non-BSV: create a real pending withdrawal request ──────────────────────
    const cumulative = parseFloat((await getBotSetting("bot_cumulative_profit")) ?? "0") || 0;
    const withdrawn  = parseFloat((await getBotSetting("bot_total_withdrawn"))   ?? "0") || 0;
    const available  = cumulative - withdrawn;

    if (amount > available) { res.status(400).json({ error: `Insufficient balance. Available: $${available.toFixed(4)}` }); return; }

    // Get ETH price to convert USD amount → ETH amount
    const ethMarket = await db.select({ lastPrice: marketsTable.lastPrice })
      .from(marketsTable)
      .where(eq(marketsTable.symbol, "ETH/USDT"))
      .limit(1);
    const ethPriceUsd = parseFloat(ethMarket[0]?.lastPrice ?? "0") || 3200;
    const ethAmount   = parseFloat((amount / ethPriceUsd).toFixed(8));

    treasuryAuditId = await insertPrivilegedTreasuryAudit(pool as any, {
      route: "POST /admin/bot-profit/withdraw", asset: "ETH",
      amount: ethAmount.toString(), destination: address,
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    // Insert into withdrawal_requests so it appears in the admin Withdrawals panel
    const wrId = crypto.randomUUID();
    await db.execute(
      sql`INSERT INTO withdrawal_requests
            (id, wallet_address, asset, amount, network, network_label, recipient, fee, status, created_at)
          VALUES
            (${wrId}, ${"platform_bot"}, ${"ETH"}, ${ethAmount.toString()},
             ${"evm"}, ${"Ethereum"}, ${address}, ${null}, ${"pending"}, now())`
    );

    await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "completed", txid: wrId }).catch(() => {});
    const newWithdrawn = withdrawn + amount;
    const historyRaw = await getBotSetting("bot_withdrawal_history");
    const history: any[] = historyRaw ? JSON.parse(historyRaw) : [];
    history.unshift({ id: wrId, amount: parseFloat(amount.toFixed(4)), address, network: net, txid: wrId, status: "pending", timestamp: new Date().toISOString() });

    await setBotSetting("bot_total_withdrawn", newWithdrawn.toFixed(6));
    await setBotSetting("bot_withdrawal_history", JSON.stringify(history.slice(0, 100)));

    res.json({ success: true, txid: wrId, ethAmount, ethPriceUsd, remaining: parseFloat((cumulative - newWithdrawn).toFixed(4)), message: "Withdrawal request created — go to Admin → Withdrawals to send it on-chain." });
  } catch (err: any) {
    if (treasuryAuditId) {
      await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "uncertain", detail: "bot-profit withdraw outcome uncertain; reconcile before retrying" }).catch(() => {});
    }
    res.status(500).json({ error: "Withdrawal failed" });
  }
});

// ── GET /admin/bsv-wallet — settlement wallet address, balance, UTXOs ─────────
router.get("/bsv-wallet", async (req, res) => {
  try {
    const wallet  = await getOrCreateWallet();

    // Check for a custom address override saved by admin
    const overrideRows = await db.select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "bsv_settlement_address_override"));
    const customAddress = overrideRows.length ? overrideRows[0].value : null;
    const displayAddress = customAddress || wallet.address;

    const balance = await fetchWalletBalance(displayAddress);
    res.json({
      address:             displayAddress,
      systemAddress:       wallet.address,
      customAddress:       customAddress ?? null,
      pubKeyHex:           wallet.pubKeyHex,
      confirmedSatoshis:   balance.confirmedSatoshis,
      unconfirmedSatoshis: balance.unconfirmedSatoshis,
      totalSatoshis:       balance.totalSatoshis,
      bsv:                 balance.bsv,
      utxos:               balance.utxos,
      funded:              balance.funded,
      explorerUrl:         `https://whatsonchain.com/address/${displayAddress}`,
      broadcastReady:      balance.funded,
      notice: balance.funded
        ? "Wallet is funded — all new trade settlements will be broadcast to BSV mainnet."
        : "Send BSV to this address to enable real on-chain broadcasting of trade settlements.",
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to load BSV wallet" });
  }
});

// ── PUT /admin/bsv-wallet — update custom settlement address ─────────────────
router.put("/bsv-wallet", async (req, res) => {
  try {
    const { customAddress } = req.body as { customAddress: string };

    if (customAddress === "" || customAddress === null) {
      // Remove override — revert to system wallet
      await db.delete(platformSettingsTable)
        .where(eq(platformSettingsTable.key, "bsv_settlement_address_override"));
      res.json({ customAddress: null, message: "Reverted to system wallet" });
      return;
    }

    // Basic BSV/BTC address validation (P2PKH starts with 1, P2SH with 3)
    if (!/^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(customAddress)) {
      res.status(400).json({ error: "Invalid BSV address format" });
      return;
    }

    await db.insert(platformSettingsTable)
      .values({ key: "bsv_settlement_address_override", value: customAddress })
      .onConflictDoUpdate({
        target: platformSettingsTable.key,
        set: { value: customAddress, updatedAt: new Date() },
      });

    res.json({ customAddress, message: "Settlement address updated" });
  } catch (err) {
    res.status(500).json({ error: "Failed to update BSV wallet address" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN MAIL INBOX
// ─────────────────────────────────────────────────────────────────────────────

// Seed welcome email if inbox is empty
async function seedWelcomeEmail() {
  try {
    const existing = await db.select().from(adminEmailsTable).limit(1);
    if (existing.length > 0) return;
    const welcomeEmails = [
      {
        folder: "inbox",
        fromAddress: "system@orahdex.com",
        toAddress: "admin@orahdex.com",
        subject: "🎉 Welcome to OrahDEX Admin Panel",
        body: `Hi Admin,\n\nWelcome to OrahDEX! Your platform is live and ready.\n\nNext steps:\n1. Complete the Setup Guide (A–Z) to configure all platform features\n2. Add your API keys in Integrations\n3. Configure trading pairs and fees\n4. Set your fee collection wallet\n\nFor support: support@orahdex.com\nLegal: legal@orahdex.com\nPrivacy: privacy@orahdex.com\n\nBest,\nOrahDEX System`,
        isRead: false,
        isStarred: true,
        category: "system",
      },
      {
        folder: "inbox",
        fromAddress: "setup@orahdex.com",
        toAddress: "admin@orahdex.com",
        subject: "⚙️ Setup Checklist — Action Required",
        body: `Admin,\n\nYour platform has required steps that need attention:\n\n✅ Required:\n- [ ] Reown Project ID (wallet connect)\n- [ ] Site Settings (name, domain)\n\n⚡ Recommended:\n- [ ] Trading fees configuration\n- [ ] Fee collection wallet\n- [ ] Security settings\n\nVisit Admin → Setup to complete all steps.\n\nOrahDEX Setup Wizard`,
        isRead: false,
        isStarred: false,
        category: "system",
      },
      {
        folder: "inbox",
        fromAddress: "security@orahdex.com",
        toAddress: "admin@orahdex.com",
        subject: "🔐 Security Recommendation",
        body: `Security Notice,\n\nWe recommend enabling 2FA on your admin account immediately.\n\nTo set up 2FA:\n1. Go to Admin → Security Settings\n2. Enable two-factor authentication\n3. Scan the QR code with Google Authenticator\n\nAdditionally consider:\n- IP whitelist for admin access\n- Session timeout configuration\n- Rate limiting on the API\n\nStay secure,\nOrahDEX Security`,
        isRead: true,
        isStarred: false,
        category: "system",
      },
    ];
    for (const email of welcomeEmails) {
      await db.insert(adminEmailsTable).values(email);
    }
  } catch {}
}
seedWelcomeEmail();

// GET /admin/mail — list emails (with optional folder filter)
router.get("/mail", async (req, res) => {
  try {
    const { folder } = req.query as { folder?: string };
    const rows = await db
      .select()
      .from(adminEmailsTable)
      .where(folder ? eq(adminEmailsTable.folder, folder) : undefined)
      .orderBy(desc(adminEmailsTable.createdAt));
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch emails" });
  }
});

// GET /admin/mail/smtp-status — check if SMTP is configured (MUST be before /:id)
router.get("/mail/smtp-status", async (_req, res) => {
  try {
    const status = await getSmtpStatus();
    res.json(status);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to check SMTP status" });
  }
});

// POST /admin/mail/test-smtp — verify SMTP connection (MUST be before /:id)
router.post("/mail/test-smtp", async (_req, res) => {
  try {
    const result = await testSmtpConnection();
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: "Test failed" });
  }
});

// GET /admin/mail/:id — single email (marks as read)
router.get("/mail/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [row] = await db.select().from(adminEmailsTable).where(eq(adminEmailsTable.id, id));
    if (!row) { res.status(404).json({ error: "Email not found" }); return; }
    await db.update(adminEmailsTable).set({ isRead: true }).where(eq(adminEmailsTable.id, id));
    res.json({ ...row, isRead: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch email" });
  }
});

// POST /admin/mail — create email (compose / system insert)
// When folder="sent" and SMTP is configured, actually sends the email
router.post("/mail", async (req, res) => {
  try {
    const { folder = "sent", fromAddress, toAddress, subject, body, category = "general" } = req.body as {
      folder?: string; fromAddress: string; toAddress: string;
      subject: string; body: string; category?: string;
    };
    if (!fromAddress || !toAddress || !subject || !body) {
      { res.status(400).json({ error: "fromAddress, toAddress, subject, body are required" }); return; }
    }

    // Save to DB first
    const [inserted] = await db.insert(adminEmailsTable).values({
      folder, fromAddress, toAddress, subject, body, category, isRead: true,
    }).returning();

    // If composing an outbound email (folder=sent), attempt real SMTP delivery
    let smtpResult: { success: boolean; error?: string } = { success: false, error: "Not attempted" };
    if (folder === "sent") {
      smtpResult = await sendMail({ from: fromAddress, to: toAddress, subject, text: body });
    }

    res.json({ ...inserted, smtpSent: smtpResult.success, smtpError: smtpResult.error ?? null });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to create email" });
  }
});

// PATCH /admin/mail/:id — update (read/star/move folder)
router.patch("/mail/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { isRead, isStarred, folder } = req.body as { isRead?: boolean; isStarred?: boolean; folder?: string };
    const update: Record<string, any> = {};
    if (isRead   !== undefined) update.isRead   = isRead;
    if (isStarred!== undefined) update.isStarred = isStarred;
    if (folder)                 update.folder    = folder;
    if (!Object.keys(update).length) { res.status(400).json({ error: "Nothing to update" }); return; }
    const [updated] = await db.update(adminEmailsTable).set(update).where(eq(adminEmailsTable.id, id)).returning();
    if (!updated) { res.status(404).json({ error: "Email not found" }); return; }
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to update email" });
  }
});

// DELETE /admin/mail/:id — delete email
router.delete("/mail/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    await db.delete(adminEmailsTable).where(eq(adminEmailsTable.id, id));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to delete email" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// SITE SETTINGS (DB-backed — prefix: site__)
// ─────────────────────────────────────────────────────────────────────────────

const SITE_PREFIX = "site__";

router.get("/site-settings", async (_req, res) => {
  try {
    const rows = await db.select().from(platformSettingsTable);
    const result: Record<string, string> = {};
    for (const r of rows) {
      if (r.key.startsWith(SITE_PREFIX)) {
        result[r.key.slice(SITE_PREFIX.length)] = r.value;
      }
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to load site settings" });
  }
});

router.put("/site-settings", async (req, res) => {
  try {
    const updates = req.body as Record<string, string>;
    for (const [key, value] of Object.entries(updates)) {
      if (typeof value !== "string") continue;
      await db
        .insert(platformSettingsTable)
        .values({ key: `${SITE_PREFIX}${key}`, value })
        .onConflictDoUpdate({
          target: platformSettingsTable.key,
          set: { value, updatedAt: new Date() },
        });
    }
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to save site settings" });
  }
});

// ── POST /admin/bsv-wallet/send — send BSV directly from settlement wallet ───
router.post("/bsv-wallet/send", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  let treasuryAuditId: number | null = null;
  try {
    const { toAddress, bsv: bsvAmount } = req.body as { toAddress: string; bsv: number };
    if (!toAddress)                             { res.status(400).json({ error: "Destination address required" }); return; }
    if (!isBsvAddress(toAddress))              { res.status(400).json({ error: "Invalid BSV address (must start with 1, 26–35 chars)" }); return; }
    if (!bsvAmount || bsvAmount <= 0)          { res.status(400).json({ error: "Enter a valid BSV amount" }); return; }

    const satoshis = Math.round(bsvAmount * 1e8);
    if (satoshis < 546)                        { res.status(400).json({ error: "Amount below dust limit (546 sat)" }); return; }

    const wallet  = await getOrCreateWallet();
    const balance = await fetchWalletBalance(wallet.address);

    if (balance.confirmedSatoshis < satoshis + 500) {
      res.status(400).json({
        error: `Insufficient balance. Wallet has ${balance.bsv.toFixed(8)} BSV confirmed; need ${(bsvAmount + 0.000005).toFixed(8)} BSV (including fee).`,
      });
      return;
    }

    treasuryAuditId = await insertPrivilegedTreasuryAudit(pool as any, {
      route: "POST /admin/bsv-wallet/send", asset: "BSV",
      amount: (satoshis / 1e8).toFixed(8), destination: toAddress,
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    const { txid } = await buildAndBroadcastBsvTx(toAddress, satoshis, wallet, balance.utxos, 500, {
      guard: () => {
        const g = spotGateDecision("withdrawals", process.env);
        if (!g.allowed) throw new Error(`BSV broadcast refused: ${g.code}.`);
      },
    });
    await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "completed", txid }).catch(() => {});
    res.json({ success: true, txid, satoshis, toAddress });
  } catch (err: any) {
    if (treasuryAuditId) {
      await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "uncertain", detail: "BSV send outcome uncertain; reconcile before retrying" }).catch(() => {});
    }
    res.status(500).json({ error: "Send failed" });
  }
});

/* ─── TREASURY — exchange wallets + internal ledger totals ──────────────── */
router.get("/treasury", requireAdminToken, async (req, res) => {
  try {
    // 1. BSV Settlement Wallet (real on-chain balance)
    const wallet = await getOrCreateWallet();
    const overrideRows = await db.select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "bsv_settlement_address_override"));
    const customAddress = overrideRows.length ? overrideRows[0].value : null;
    const displayAddress = customAddress || wallet.address;

    let bsvBalance = { bsv: 0, confirmedSatoshis: 0, unconfirmedSatoshis: 0, funded: false };
    try {
      const bal = await fetchWalletBalance(displayAddress);
      bsvBalance = {
        bsv: bal.bsv,
        confirmedSatoshis: bal.confirmedSatoshis,
        unconfirmedSatoshis: bal.unconfirmedSatoshis,
        funded: bal.funded,
      };
    } catch {
      // wallet balance fetch can fail if WhatsOnChain is unavailable
    }

    // 2. Internal ledger totals — sum of user_balances by asset (excluding bot accounts)
    const ledgerResult = await pool.query<{
      asset_symbol: string;
      total_available: string;
      total_locked: string;
      user_count: string;
    }>(`
      SELECT
        asset_symbol,
        COALESCE(SUM(available::numeric), 0)::text  AS total_available,
        COALESCE(SUM(locked::numeric), 0)::text      AS total_locked,
        COUNT(DISTINCT wallet_address)::text         AS user_count
      FROM user_balances
      WHERE wallet_address NOT LIKE 'BOT%'
        AND (available::numeric > 0 OR locked::numeric > 0)
      GROUP BY asset_symbol
      ORDER BY SUM(available::numeric) DESC
      LIMIT 50
    `);

    const ledger = ledgerResult.rows.map(r => ({
      asset:          r.asset_symbol,
      totalAvailable: parseFloat(r.total_available),
      totalLocked:    parseFloat(r.total_locked),
      userCount:      parseInt(r.user_count, 10),
    }));

    res.json({
      bsvWallet: {
        address:             displayAddress,
        customAddress:       customAddress ?? null,
        bsv:                 bsvBalance.bsv,
        confirmedSatoshis:   bsvBalance.confirmedSatoshis,
        unconfirmedSatoshis: bsvBalance.unconfirmedSatoshis,
        funded:              bsvBalance.funded,
        explorerUrl:         `https://whatsonchain.com/address/${displayAddress}`,
      },
      ledger,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    req.log.error({ err }, "admin: treasury fetch failed");
    res.status(500).json({ error: "Failed to load treasury data" });
  }
});

/* ─── PROVIDER-SWAP PREFLIGHT (PS-02/PS-03, names only) ─────────────────── */
// Authenticated admin only. Presence booleans + validation status and a
// read-only journal-schema diagnostic; never values/partials/hashes, and
// no table is created or modified. Does not enable anything.
router.get("/provider-swap/preflight", requireAdminToken, async (_req, res) => {
  try {
    const { providerSwapPreflight, providerSwapJournalSchemaDiagnostic } =
      await import("../lib/providerSwapPreflight.mjs");
    // PS-RV02: current schema only, typed columns + unique-index evidence;
    // a DB error reports "unavailable", never a false missing/ready state.
    let journalSchema: Record<string, unknown>;
    try {
      const { rows } = await pool.query<{ column_name: string; data_type: string }>(
        "SELECT column_name, data_type FROM information_schema.columns " +
        "WHERE table_schema = current_schema() AND table_name = 'provider_swap_intents'",
      );
      const { rows: indexes } = await pool.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes " +
        "WHERE schemaname = current_schema() AND tablename = 'provider_swap_intents'",
      );
      journalSchema = providerSwapJournalSchemaDiagnostic(rows, indexes);
    } catch {
      journalSchema = {
        table: "provider_swap_intents", status: "unavailable",
        tablePresent: false, missingColumns: [], typeMismatches: [],
        typesVerified: false, indexVerified: false, schemaReady: false,
        readOnly: true,
        note: "Diagnostic unavailable — schema state unknown, not ready.",
      };
    }
    const preflight = providerSwapPreflight(process.env);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      preflight,
      journalSchema,
      // Combined flip readiness: env prerequisites AND journal schema.
      readyToEnable: preflight.readyToEnable === true &&
        journalSchema.schemaReady === true,
    });
  } catch {
    res.status(500).json({ error: "Provider-swap preflight unavailable" });
  }
});

/* ─── OPERATOR GATES (re-audits 12/13) ──────────────────────────────────── */
// Owner-only via adminPolicy default (unknown admin paths require
// owner:manage). Safe aggregates only; never secrets or decrypted values.
router.get("/operator-gates", requireAdminToken, async (req, res) => {
  const count = async (query: string, params: unknown[] = []): Promise<number | null> => {
    try {
      const { rows } = await pool.query<{ c: string }>(query, params as never[]);
      const value = Number(rows[0]?.c);
      return Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  };
  try {
    const { buildOperatorGates, RESERVED_IDENTITIES } = await import("../lib/operatorGates.mjs");
    const reservedRows: Record<string, number | null> = {};
    for (const identity of RESERVED_IDENTITIES) {
      reservedRows[identity] = await count(
        "SELECT COUNT(*)::text AS c FROM user_balances WHERE UPPER(wallet_address) = $1",
        [identity],
      );
    }
    res.json(buildOperatorGates({
      reservedRows,
      duplicateBsvAddressGroups: await count(
        "SELECT COUNT(*)::text AS c FROM (SELECT bsv_address FROM internal_bsv_wallets WHERE bsv_address IS NOT NULL AND bsv_address <> '' GROUP BY bsv_address HAVING COUNT(*) > 1) d",
      ),
      duplicateEvmDepositAddressGroups: await count(
        "SELECT COUNT(*)::text AS c FROM (SELECT LOWER(deposit_address) AS a FROM evm_deposit_addresses WHERE deposit_address IS NOT NULL AND deposit_address <> '' GROUP BY LOWER(deposit_address) HAVING COUNT(*) > 1) d",
      ),
      caseVariantBalanceGroups: await count(
        "SELECT COUNT(*)::text AS c FROM (SELECT LOWER(wallet_address) AS a, asset_symbol FROM user_balances GROUP BY LOWER(wallet_address), asset_symbol HAVING COUNT(*) > 1) d",
      ),
      userBalanceRows: await count("SELECT COUNT(*)::text AS c FROM user_balances"),
      internalBsvWalletRows: await count("SELECT COUNT(*)::text AS c FROM internal_bsv_wallets"),
      evmDepositAddressRows: await count("SELECT COUNT(*)::text AS c FROM evm_deposit_addresses"),
    }));
  } catch (err) {
    req.log.error({ err }, "admin: operator-gates failed");
    res.status(500).json({ error: "Failed to load operator gates" });
  }
});

/* ─── SYSTEM HEALTH ─────────────────────────────────────────────────────── */
router.get("/health", async (_req, res) => {
  const reqStart = Date.now();
  try {
    const dbStart = Date.now();
    await db.execute(sql`SELECT 1`);
    const dbLatency = Date.now() - dbStart;

    const memUsage   = process.memoryUsage();
    const heapMB     = Math.round(memUsage.heapUsed / 1024 / 1024);
    const heapTotalMB= Math.round(memUsage.heapTotal / 1024 / 1024);
    const rssMB      = Math.round(memUsage.rss / 1024 / 1024);
    const now        = Date.now();

    const [openCount] = await db.select({ cnt: sql<number>`count(*)::int` })
      .from(ordersTable).where(and(eq(ordersTable.status, "open"), ne(ordersTable.walletAddress, "BOT_LIQUIDITY_ENGINE")));
    // Match the dashboard and public status page: only native spot/futures/perp
    // exchange pairs count here, not provider catalogs or generated combinations.
    const marketCounts = await getExchangePairCounts();
    const activeMarkets = marketCounts.active;
    const totalMarkets  = marketCounts.total;

    // Determine degraded vs operational
    const priceEngineStaleSec = (now - serviceState.priceEngineLastRunAt) / 1000;
    const botStaleSec         = (now - serviceState.botLastCycleAt) / 1000;
    const isStale             = priceEngineStaleSec > 300 || dbLatency > 500;
    const status              = isStale ? "degraded" : "operational";

    res.json({
      status,
      uptimeSeconds:            Math.floor(process.uptime()),
      responseTimeMs:           Date.now() - reqStart,
      nodeHeapMB:               heapMB,
      nodeHeapTotalMB:          heapTotalMB,
      nodeRssMB:                rssMB,
      dbLatencyMs:              dbLatency,
      dbConnections:            10,
      openOrders:               openCount?.cnt ?? 0,
      activeMarkets,
      totalMarkets,
      avgOrderbookLatencyMs:    dbLatency + 5,
      avgTradesLatencyMs:       dbLatency + 8,
      nodeVersion:              process.version,
      platform:                 process.platform,
      timestamp:                new Date().toISOString(),
      services: {
        priceEngine: {
          lastRunAt:   serviceState.priceEngineLastRunAt,
          lastRunAgoSec: Math.floor(priceEngineStaleSec),
          runs:        serviceState.priceEngineRuns,
          errors:      serviceState.priceEngineErrors,
          status:      priceEngineStaleSec < 180 ? "healthy" : "stale",
        },
        liquidityBot: {
          lastCycleAt:   serviceState.botLastCycleAt,
          lastCycleAgoSec: Math.floor(botStaleSec),
          cycles:        serviceState.botCycles,
          status:        botStaleSec < 300 ? "healthy" : "stale",
        },
        bsvMonitor: {
          lastAt:    serviceState.bsvMonitorLastAt,
          lastAgoSec: Math.floor((now - serviceState.bsvMonitorLastAt) / 1000),
          errors:    serviceState.bsvMonitorErrors,
          status:    (now - serviceState.bsvMonitorLastAt) < 180_000 ? "healthy" : "stale",
        },
        database: {
          latencyMs: dbLatency,
          status:    dbLatency < 200 ? "healthy" : dbLatency < 500 ? "slow" : "degraded",
        },
      },
      incidents:    serviceState.incidentLog.slice(0, 50),
      restartCount: serviceState.restartCount,
      lastRestartAt:serviceState.lastRestartAt,
    });
  } catch (err: any) {
    res.status(500).json({ status: "degraded", error: err?.message, timestamp: new Date().toISOString() });
  }
});

/* ── POST /api/admin/restart-services — soft restart price engine + bot ──── */
router.post("/restart-services", async (_req, res) => {
  try {
    recordServiceEvent("admin", "info", "Soft restart requested via admin panel");
    serviceState.restartCount++;
    serviceState.lastRestartAt = Date.now();

    // Fire-and-forget — don't await so the response returns quickly
    updateMarketPrices()
      .then(() => {
        serviceState.priceEngineLastRunAt = Date.now();
        serviceState.priceEngineRuns++;
        recordServiceEvent("priceEngine", "info", "Price engine re-run completed after soft restart");
      })
      .catch((e: any) => {
        serviceState.priceEngineErrors++;
        recordServiceEvent("priceEngine", "error", `Price engine error after restart: ${e?.message}`);
      });

    res.json({
      ok: true,
      message: "Soft restart initiated — price engine re-running, liquidity bot will cycle on next tick",
      restartCount: serviceState.restartCount,
      initiatedAt:  new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

/* ─── LETSEXCHANGE FULL PAIR SYNC ────────────────────────────────────────── */

/**
 * POST /admin/le-sync
 *
 * Forces a full resync of ALL LetsExchange pairs into the DB.
 * Fetches coins from LE API → runs sovereign price pass → upserts every
 * coin × quote pair, updating zero-price rows with real current prices.
 */
router.post("/le-sync", requireAdminToken, async (_req, res) => {
  try {
    const start = Date.now();
    const result = await syncAllLEPairs();
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    res.json({
      ok: true,
      message: `LE sync complete in ${elapsed}s`,
      coins:    result.coins,
      quotes:   result.quotes,
      rows:     result.inserted,
      deleted:  result.deleted,
      elapsed,
    });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: String(err) });
  }
});

/* ─── LETSEXCHANGE PARTNER / AFFILIATE ID ────────────────────────────────
 *
 * GET  /api/admin/letsexchange/affiliate
 *   Decodes the active LETSEXCHANGE_API_KEY (a JWT) and returns the
 *   partner / affiliate ID that LetsExchange embeds in its `data.id`
 *   payload. This is the same ID OrahDEX sends as `affiliate_id` on
 *   every /v1/info and /v1/transaction call, and is what shows up in
 *   the partner dashboard at letsexchange.io.
 *
 * POST /api/admin/letsexchange/test
 *   Body: { apiKey?: string }
 *   Decodes a candidate key (without saving it) and pings LE /v2/coins
 *   to verify it is live. Useful to validate a new key before clicking
 *   Save All in the integrations panel.
 */
function decodeLeJwt(jwt: string): {
  partnerId: string | null;
  email: string | null;
  expiresAt: number | null;
  expired: boolean;
  error: string | null;
} {
  if (!jwt || !jwt.includes(".")) {
    return { partnerId: null, email: null, expiresAt: null, expired: false, error: "Not a JWT" };
  }
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return { partnerId: null, email: null, expiresAt: null, expired: false, error: "Malformed JWT" };
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const id = payload?.data?.id ?? payload?.sub ?? null;
    const email = payload?.data?.email ?? payload?.email ?? null;
    const exp = typeof payload?.exp === "number" ? payload.exp * 1000 : null;
    const expired = exp != null && exp < Date.now();
    return {
      partnerId: id != null ? String(id) : null,
      email: email ? String(email) : null,
      expiresAt: exp,
      expired,
      error: null,
    };
  } catch (err: any) {
    return { partnerId: null, email: null, expiresAt: null, expired: false, error: err?.message ?? "Decode failed" };
  }
}

async function loadActiveLeKey(): Promise<{ key: string; source: "env" | "db" | "none" }> {
  const envKey = (process.env.LETSEXCHANGE_API_KEY ?? "").trim();
  if (envKey) return { key: envKey, source: "env" };
  try {
    const rows = await db.select().from(platformSettingsTable)
      .where(eq(platformSettingsTable.key, "letsexchange_api_key"));
    const dbKey = decryptPlatformSecret("letsexchange_api_key", rows[0]?.value ?? "").trim();
    if (dbKey) return { key: dbKey, source: "db" };
  } catch { /* ignore */ }
  return { key: "", source: "none" };
}

router.get("/letsexchange/affiliate", requireAdminToken, async (_req, res) => {
  const { key, source } = await loadActiveLeKey();
  if (!key) {
    res.json({
      configured: false,
      source,
      partnerId: null,
      affiliateUrl: null,
      dashboardUrl: "https://letsexchange.io/affiliate",
      signupUrl: "https://letsexchange.io/affiliate",
      message: "No LETSEXCHANGE_API_KEY set. Sign up at letsexchange.io/affiliate to get one.",
    });
    return;
  }
  const decoded = decodeLeJwt(key);
  res.json({
    configured: true,
    source,
    partnerId: decoded.partnerId,
    partnerEmail: decoded.email,
    expiresAt: decoded.expiresAt,
    expired: decoded.expired,
    decodeError: decoded.error,
    // The affiliate ID is what LetsExchange uses in their referral URL —
    // anyone landing on letsexchange.io with ?ref=<partnerId> is tracked
    // back to your dashboard.
    affiliateUrl: decoded.partnerId ? `https://letsexchange.io/?ref=${decoded.partnerId}` : null,
    dashboardUrl: "https://letsexchange.io/affiliate",
  });
});

router.post("/letsexchange/test", requireAdminToken, async (req, res) => {
  const candidate = typeof req.body?.apiKey === "string" && req.body.apiKey.trim().length > 0
    ? String(req.body.apiKey).trim()
    : (await loadActiveLeKey()).key;
  if (!candidate) {
    res.status(400).json({ ok: false, error: "No API key provided and none configured" });
    return;
  }
  const decoded = decodeLeJwt(candidate);
  try {
    const r = await fetch("https://api.letsexchange.io/api/v2/coins", {
      headers: { Authorization: `Bearer ${candidate}`, Accept: "application/json" },
    });
    const live = r.ok;
    res.json({
      ok: live && !!decoded.partnerId,
      httpStatus: r.status,
      partnerId: decoded.partnerId,
      partnerEmail: decoded.email,
      expired: decoded.expired,
      message: live
        ? (decoded.partnerId
            ? `Key is live. Partner ID ${decoded.partnerId} will be credited for every swap.`
            : "Key reaches LetsExchange but no partner ID could be decoded — commission may not be tracked.")
        : `LetsExchange returned HTTP ${r.status}. The key is invalid or revoked.`,
    });
  } catch (err: any) {
    res.status(502).json({ ok: false, error: "Network error reaching LetsExchange" });
  }
});

/* ─── LIQUIDITY BOT CONFIG ───────────────────────────────────────────────── */
const DEFAULT_LIQUIDITY_CONFIG = {
  enabled:         true,
  intervalSeconds: 120,
  batchSize:       40,
  levelsPerSide:   6,
  spreadBps:       15,       // 0.15% spread
  maxPositionUsd:  10000,
  minPriceImpact:  0.001,
  symbols:         ["BSV/USDT", "BSV/USDC", "BSV/BTC"],
  lastCycleMs:     0,
  totalCycles:     0,
};

let liquidityConfig = { ...DEFAULT_LIQUIDITY_CONFIG };

router.get("/liquidity/config", (_req, res) => {
  res.json(liquidityConfig);
});

router.post("/liquidity/config", (req, res) => {
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "Financial engine configuration is disabled during spot-only rollout." }); return; }
  const updates = req.body ?? {};
  liquidityConfig = { ...liquidityConfig, ...updates };
  res.json({ success: true, config: liquidityConfig });
});

router.post("/liquidity/reset", (_req, res) => {
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "Financial engine configuration is disabled during spot-only rollout." }); return; }
  liquidityConfig = { ...DEFAULT_LIQUIDITY_CONFIG };
  res.json({ success: true, config: liquidityConfig });
});

/* ─── TRADINGVIEW DATAFEED STATUS ────────────────────────────────────────── */
router.get("/tradingview", async (req, res) => {
  try {
    // Lazy import to avoid circular dep
    const { tvMetrics } = await import("./tradingview.js");
    const allMarkets = await db.select().from(marketsTable).limit(1);
    res.json({
      status:              "operational",
      baseUrl:             "/api/tv",
      lastHistoryLatencyMs: tvMetrics.lastHistoryLatencyMs,
      lastSymbolsLatencyMs: tvMetrics.lastSymbolsLatencyMs,
      historyCallCount:    tvMetrics.historyCallCount,
      symbolsCallCount:    tvMetrics.symbolsCallCount,
      streamingActive:     tvMetrics.streamingActive,
      lastCallAt:          tvMetrics.lastCallAt ? new Date(tvMetrics.lastCallAt).toISOString() : null,
      symbolsCount:        allMarkets.length > 0 ? "934+" : "0",
      supportedResolutions: ["1", "5", "15", "30", "60", "240", "1D", "1W"],
      endpoints: {
        config:  "/api/tv/config",
        symbols: "/api/tv/symbols?symbol=BSV/USDT",
        search:  "/api/tv/search?query=BSV",
        history: "/api/tv/history?symbol=BSV/USDT&resolution=60",
        time:    "/api/tv/time",
      },
    });
  } catch (err: any) {
    res.status(500).json({ status: "error", error: err?.message });
  }
});

/* ─── TEST TV SYMBOL & HISTORY ────────────────────────────────────────────── */
router.post("/tradingview/test", async (req, res) => {
  const { symbol = "BSV/USDT", resolution = "60" } = req.body ?? {};
  const t0 = Date.now();
  try {
    // Use the process PORT to build an internal URL instead of trusting the Host header
    const internalPort = process.env["PORT"] ?? "8080";
    const from  = Math.floor(Date.now() / 1000) - 86400;
    const to    = Math.floor(Date.now() / 1000);
    const url   = `http://127.0.0.1:${internalPort}/api/tv/history?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=${from}&to=${to}`;
    const r     = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const data  = await r.json() as any;
    const latency = Date.now() - t0;
    res.json({
      success:      data?.s === "ok",
      symbol,
      resolution,
      latencyMs:    latency,
      candleCount:  data?.t?.length ?? 0,
      status:       data?.s,
      firstCandle:  data?.t?.[0] ? new Date(data.t[0] * 1000).toISOString() : null,
      lastCandle:   data?.t?.slice(-1)?.[0] ? new Date(data.t.slice(-1)[0] * 1000).toISOString() : null,
    });
  } catch (err: any) {
    res.json({ success: false, symbol, latencyMs: Date.now() - t0, error: err?.message });
  }
});

/* ─── SYSTEM LOGS (in-memory ring buffer) ────────────────────────────────── */
export interface LogEntry {
  id:      string;
  level:   "info" | "warn" | "error";
  message: string;
  context?: string;
  ts:      number;
}

const LOG_RING: LogEntry[] = [];
const MAX_LOGS = 500;

export function pushAdminLog(level: LogEntry["level"], message: string, context?: string) {
  LOG_RING.push({ id: crypto.randomUUID(), level, message, context, ts: Date.now() });
  if (LOG_RING.length > MAX_LOGS) LOG_RING.shift();
}

// Seed with startup log
pushAdminLog("info", "OrahDEX API server started", "system");

router.get("/logs", (req, res) => {
  const level  = req.query.level as string | undefined;
  const limit  = Math.min(parseInt((req.query.limit as string) ?? "100"), 500);
  const filtered = level
    ? LOG_RING.filter(l => l.level === level)
    : LOG_RING;
  res.json(filtered.slice(-limit).reverse());
});

router.delete("/logs", (_req, res) => {
  LOG_RING.splice(0, LOG_RING.length);
  pushAdminLog("info", "Log buffer cleared by admin", "admin");
  res.json({ success: true });
});

/* ─── MARKETS (enhanced management) ─────────────────────────────────────── */
router.get("/markets", async (req, res) => {
  try {
    const page = boundedQueryInt(req.query.page, 1, 100_000);
    const limit = boundedQueryInt(req.query.limit, 50, 200);
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 120) : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim().slice(0, 32) : "";
    const offset = (page - 1) * limit;
    const filters = [];
    if (search) {
      const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
      filters.push(or(ilike(marketsTable.symbol, pattern), ilike(marketsTable.baseAsset, pattern)));
    }
    if (status) filters.push(eq(marketsTable.status, status));
    const where = filters.length ? and(...filters) : undefined;
    const [countRow] = await db.select({
      total: sql<number>`count(*)::int`,
    }).from(marketsTable).where(where);
    const markets = await db.select().from(marketsTable)
      .where(where)
      .orderBy(asc(marketsTable.symbol))
      .limit(limit)
      .offset(offset);
    const total = countRow?.total ?? 0;
    res.json({ markets, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/markets/:symbol/precision", async (req, res) => {
  try {
    const symbol = decodeURIComponent(req.params.symbol);
    const { tickSize, minOrderSize, makerFee, takerFee } = req.body ?? {};
    const updates: Record<string, any> = {};
    if (tickSize     !== undefined) updates.tickSize      = tickSize;
    if (minOrderSize !== undefined) updates.minOrderSize  = minOrderSize;
    if (makerFee     !== undefined) updates.makerFee      = makerFee;
    if (takerFee     !== undefined) updates.takerFee      = takerFee;

    if (Object.keys(updates).length === 0) { res.status(400).json({ error: "No fields" }); return; }

    await db.update(marketsTable).set(updates).where(eq(marketsTable.symbol, symbol));
    res.json({ success: true, symbol, updates });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/markets/:symbol/status", async (req, res) => {
  try {
    const symbol = decodeURIComponent(req.params.symbol);
    const { status } = req.body ?? {};
    if (!["active", "inactive", "maintenance"].includes(status)) {
      { res.status(400).json({ error: "Invalid status" }); return; }
    }
    await db.update(marketsTable).set({ status }).where(eq(marketsTable.symbol, symbol));
    pushAdminLog("info", `Market ${symbol} set to ${status}`, "admin");
    res.json({ success: true, symbol, status });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * PATCH /admin/markets/:symbol/enabled
 *
 * Soft-enable or soft-disable a market without deleting it.
 * Pinned markets (internal spot/futures) can be disabled but remain in DB.
 * Body: { enabled: true | false }
 */
router.patch("/markets/:symbol/enabled", requireAdminToken, async (req, res) => {
  try {
    const symbol  = decodeURIComponent(String(req.params.symbol));
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: "enabled must be a boolean" }); return;
    }
    const [row] = await db
      .update(marketsTable)
      .set({ enabled })
      .where(eq(marketsTable.symbol, symbol))
      .returning({ symbol: marketsTable.symbol, enabled: marketsTable.enabled, pinned: marketsTable.pinned });
    if (!row) { res.status(404).json({ error: "Market not found" }); return; }
    pushAdminLog("info", `Market ${symbol} enabled=${enabled}`, "admin");
    res.json({ success: true, symbol: row.symbol, enabled: row.enabled, pinned: row.pinned });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ─── AUTO-SETUP — seed all defaults + test email in one click ────────────── */

const SITE_DEFAULTS: Record<string, string> = {
  site_name: "OrahDEX",
  site_domain: "orahdex.com",
  contact_email: "support@orahdex.com",
  legal_email: "legal@orahdex.com",
  privacy_email: "privacy@orahdex.com",
  company_name: "OrahDEX Ltd.",
  canonical_url: "https://orahdex.com",
  maker_fee: "0.001",
  taker_fee: "0.001",
  seo_title: "OrahDEX — Trade Means DEX | BSV Settlement Exchange",
  seo_description: "OrahDEX is a full-featured BSV-settled DEX with spot trading, futures, P2P, AMM pools, and cross-chain settlement.",
  seo_keywords: "BSV DEX, Bitcoin SV, decentralized exchange, crypto trading, spot futures",
  twitter_site: "@orahdex",
  twitter_card: "summary_large_image",
  terms_url: "/terms",
  privacy_url: "/privacy",
  whitepaper_url: "/whitepaper",
  footer_text: "© 2025 OrahDEX. All rights reserved.",
  default_theme: "dark",
};

const INTEGRATION_DEFAULTS: Record<string, string> = {
  bsv_rpc_url: `https://api.whatsonchain.com/v1/bsv/${process.env.BSV_NETWORK ?? "main"}`,
};

router.post("/auto-setup", async (_req, res) => {
  try {
    const applied: string[] = [];

    // 1. Seed site settings (only if not already set)
    const existingRows = await db.select().from(platformSettingsTable);

    for (const [key, value] of Object.entries(SITE_DEFAULTS)) {
      const dbKey = `site::${key}`;
      await db.insert(platformSettingsTable)
        .values({ key: dbKey, value })
        .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
      applied.push(key);
    }

    // 2. Seed integration defaults (only if empty)
    for (const [key, value] of Object.entries(INTEGRATION_DEFAULTS)) {
      const existing = existingRows.find(r => r.key === key);
      if (!existing?.value?.trim()) {
        await db.insert(platformSettingsTable)
          .values({ key, value })
          .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
        applied.push(key);
      }
    }

    // 3. Auto-setup free test email (always — generates fresh credentials)
    const emailAccount = await autoSetupTestEmail();
    applied.push("smtp (test account)");

    res.json({
      success: true,
      message: "All defaults applied successfully!",
      applied,
      email: {
        host: emailAccount.host,
        port: emailAccount.port,
        user: emailAccount.user,
        from: emailAccount.from,
        note: "Test email active — sent emails are viewable at https://ethereal.email/messages (login with the username/password in Integrations → Email)",
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: "Auto-setup failed" });
  }
});

/* ─── SMTP auto-setup (email only) ──────────────────────────────────────────── */

router.post("/auto-setup-email", async (_req, res) => {
  try {
    const emailAccount = await autoSetupTestEmail();
    res.json({
      success: true,
      host: emailAccount.host,
      port: emailAccount.port,
      user: emailAccount.user,
      from: emailAccount.from,
      note: "Free test account created via Ethereal. Sent emails are viewable at https://ethereal.email/messages",
    });
  } catch (err: any) {
    res.status(500).json({ error: "Email auto-setup failed" });
  }
});

/* ─── STABLECOIN MINT / BURN ─────────────────────────────────────────────── */

// Ensure the audit log table exists
pool.query(`
  CREATE TABLE IF NOT EXISTS mint_burn_log (
    id          SERIAL PRIMARY KEY,
    action      VARCHAR(4)  NOT NULL CHECK (action IN ('mint','burn')),
    asset       VARCHAR(20) NOT NULL,
    amount      NUMERIC(36,18) NOT NULL,
    wallet_address TEXT NOT NULL,
    note        TEXT,
    admin_ref   TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`).catch(err => logger.warn({ err: err?.message }, "admin: mint_burn_log table init failed"));

/**
 * GET /admin/mint-burn-log
 * Returns the last 200 mint/burn operations.
 */
router.get("/mint-burn-log", requireAdminToken, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, action, asset, amount::text, wallet_address, note, admin_ref, created_at
       FROM mint_burn_log
       ORDER BY created_at DESC
       LIMIT 200`
    );
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /admin/user-exchange-balance/:address
 * Returns the OrahDEX exchange (ledger) balances for a wallet.
 */
router.get("/user-exchange-balance/:address", requireAdminToken, async (req, res) => {
  try {
    const address = req.params.address;
    if (typeof address !== "string" || !address.trim()) {
      return res.status(400).json({ error: "Invalid wallet address" });
    }
    const walletAddress = normalizeLedgerAddress(address.trim());
    const { rows } = await pool.query(
      `SELECT asset_symbol AS asset, available::text, locked::text
       FROM user_balances
       WHERE wallet_address = $1
       ORDER BY asset_symbol`,
      [walletAddress]
    );
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * POST /admin/mint-burn
 * Body: { action: "mint"|"burn", asset: string, amount: string, walletAddress: string, note?: string }
 */
router.post("/mint-burn", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const { action, asset, amount, walletAddress, note } = req.body ?? {};

  const SUPPORTED_STABLES = ["USDT","USDC","BUSD","DAI","oUSD"];

  if (!action || !["mint","burn"].includes(action))
    { res.status(400).json({ error: "action must be 'mint' or 'burn'" }); return; }
  if (!SUPPORTED_STABLES.includes(asset))
    { res.status(400).json({ error: `Unsupported asset. Allowed: ${SUPPORTED_STABLES.join(", ")}` }); return; }
  let exactAmount: string;
  let canonicalWalletAddress: string;
  try {
    if (typeof walletAddress !== "string" || !walletAddress.trim()) {
      throw new Error("walletAddress is required");
    }
    exactAmount = normalizeLedgerAmount(amount, "amount");
    canonicalWalletAddress = normalizeLedgerAddress(walletAddress.trim());
  } catch (err: any) {
    res.status(400).json({ error: err?.message ?? "Invalid wallet address or amount" });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Owner-only route (reserved identities allowed as before); the
    // audit row commits or rolls back with the balance change.
    await applyPrivilegedLedgerMutation(client as any, {
      action, asset, amount: exactAmount, walletAddress: canonicalWalletAddress,
      route: "POST /admin/mint-burn",
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");

    res.json({
      success: true,
      action,
      asset,
      amount: exactAmount,
      walletAddress: canonicalWalletAddress,
      message: action === "mint"
        ? `Minted ${exactAmount} ${asset} to ${canonicalWalletAddress}`
        : `Burned ${exactAmount} ${asset} from ${canonicalWalletAddress}`,
    });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    const isInsufficient = err.message?.startsWith("INSUFFICIENT_FUNDS");
    res.status(isInsufficient ? 400 : 500).json({
      error: isInsufficient
        ? `Insufficient ${asset} balance to burn that amount`
        : "Internal error — see server logs for details",
    });
  } finally {
    client.release();
  }
});

/**
 * POST /admin/ledger-adjust
 * Manually credit (deposit) or debit (withdraw) any asset on any wallet's
 * internal exchange ledger. Unrestricted — any asset symbol is accepted.
 * Body: { action: "deposit"|"withdraw", walletAddress, asset, amount, note? }
 */
router.post("/ledger-adjust", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const { action, walletAddress, asset, amount, note } = req.body ?? {};

  if (!action || !["deposit","withdraw"].includes(action))
    { res.status(400).json({ error: "action must be 'deposit' or 'withdraw'" }); return; }
  if (typeof walletAddress !== "string" || !walletAddress.trim())
    { res.status(400).json({ error: "walletAddress is required" }); return; }
  if (typeof asset !== "string" || !asset.trim())
    { res.status(400).json({ error: "asset is required" }); return; }
  let exactAmount: string;
  let canonicalWalletAddress: string;
  try {
    exactAmount = normalizeLedgerAmount(amount, "amount");
    canonicalWalletAddress = normalizeLedgerAddress(walletAddress.trim());
  } catch (err: any) {
    res.status(400).json({ error: err?.message ?? "Invalid wallet address or amount" });
    return;
  }
  const normalizedAsset = asset.trim().toUpperCase();
  if (normalizedAsset.length > 20)
    { res.status(400).json({ error: "asset symbol is too long" }); return; }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Audit log — reuse mint_burn_log, mapping deposit→mint,
    // withdraw→burn, in the same transaction as the balance change.
    await applyPrivilegedLedgerMutation(client as any, {
      action: action === "deposit" ? "mint" : "burn",
      asset: normalizedAsset, amount: exactAmount, walletAddress: canonicalWalletAddress,
      route: "POST /admin/ledger-adjust",
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");

    res.json({
      success: true,
      action,
      asset: normalizedAsset,
      amount: exactAmount,
      walletAddress: canonicalWalletAddress,
      message: action === "deposit"
        ? `Deposited ${exactAmount} ${normalizedAsset} to ${canonicalWalletAddress}`
        : `Withdrew ${exactAmount} ${normalizedAsset} from ${canonicalWalletAddress}`,
    });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    const isInsufficient = err.message?.startsWith("INSUFFICIENT_FUNDS");
    res.status(isInsufficient ? 400 : 500).json({
      error: isInsufficient
        ? `Insufficient ${asset?.toUpperCase()} balance to withdraw that amount`
        : "Internal error — see server logs for details",
    });
  } finally {
    client.release();
  }
});

/**
 * GET /admin/ledger-wallets
 * Returns a paginated list of wallets with their total ledger balances (USD),
 * for the admin ledger overview table.
 * Query: ?limit=50&offset=0&search=0x...
 */
router.get("/ledger-wallets", requireAdminToken, async (req, res) => {
  const limit  = Math.min(parseInt(String(req.query.limit  ?? "50")), 200);
  const offset = parseInt(String(req.query.offset ?? "0"));
  const search = String(req.query.search ?? "").trim().toLowerCase();

  try {
    const { rows } = await pool.query(
      `SELECT
         wallet_address,
         COUNT(asset_symbol)                          AS asset_count,
         SUM(available::numeric + locked::numeric)   AS total_units,
         MAX(updated_at)                              AS last_activity
       FROM user_balances
       WHERE ($1 = '' OR LOWER(wallet_address) LIKE '%' || $1 || '%')
         AND (available::numeric + locked::numeric) > 0
       GROUP BY wallet_address
       ORDER BY last_activity DESC
       LIMIT $2 OFFSET $3`,
      [search, limit, offset]
    );
    const { rows: total } = await pool.query(
      `SELECT COUNT(DISTINCT wallet_address) AS cnt FROM user_balances
       WHERE ($1 = '' OR LOWER(wallet_address) LIKE '%' || $1 || '%')`,
      [search]
    );
    res.json({ wallets: rows, total: parseInt(total[0]?.cnt ?? "0") });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /admin/ledger-audit
 * Returns recent deposit/withdrawal adjustments made via the admin panel.
 */
router.get("/ledger-audit", requireAdminToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, action, asset, amount::text, wallet_address, note, created_at
       FROM mint_burn_log
       ORDER BY created_at DESC
       LIMIT 100`
    );
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /admin/ledger-stats ───────────────────────────────────────────────────
router.get("/ledger-stats", requireAdminToken, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COUNT(DISTINCT wallet_address) AS total_wallets,
        COUNT(*)                       AS total_rows,
        COALESCE(SUM(available::numeric + locked::numeric), 0) AS total_value_raw
      FROM user_balances
    `);
    const r = rows[0];
    res.json({
      totalWallets: parseInt(r.total_wallets ?? "0"),
      totalRows:    parseInt(r.total_rows ?? "0"),
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── DELETE /admin/ledger-wipe-all ─────────────────────────────────────────────
// Wipes ALL internal ledger balances. Requires confirmation token in body.
router.delete("/ledger-wipe-all", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const { confirm } = req.body as { confirm?: string };
  if (confirm !== "WIPE_ALL_BALANCES") {
    res.status(400).json({ error: "Send { confirm: 'WIPE_ALL_BALANCES' } to confirm." });
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensurePrivilegedLedgerAuditTable(client as any);
    const result = await client.query("DELETE FROM user_balances");
    // The wipe and its audit row commit together or not at all.
    await insertPrivilegedLedgerAudit(client as any, {
      action: "burn", asset: "ALL", amount: "0", walletAddress: "ALL_WALLETS",
      route: "DELETE /admin/ledger-wipe-all",
      reason: `${policy.reason!} (rowsDeleted=${result.rowCount ?? 0})`,
      reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    await client.query("COMMIT");
    req.log.warn({ rowsDeleted: result.rowCount }, "admin: ledger-wipe-all executed");
    res.json({ success: true, rowsDeleted: result.rowCount });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(500).json({ error: "Internal server error" });
  } finally {
    client.release();
  }
});

// ── GET /exchange-wallet ───────────────────────────────────────────────────────
// Returns the exchange hot wallet addresses and on-chain balances.
// These are the addresses the operator must fund to enable auto-withdrawals.
router.get("/exchange-wallet", requireAdminToken, async (req, res) => {
  try {
    const evmAddress = await getEvmHotWalletAddress();

    // Fetch native balances from each chain (non-blocking, best-effort)
    const fetchNative = async (rpcUrl: string, symbol: string) => {
      try {
        const r = await fetch(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [evmAddress, "latest"] }),
          signal: AbortSignal.timeout(6_000),
        });
        if (!r.ok) return null;
        const j = await r.json() as { result?: string };
        if (!j.result) return null;
        return (parseInt(j.result, 16) / 1e18).toFixed(6) + ` ${symbol}`;
      } catch { return null; }
    };

    const _alch2 = (host: string) => process.env.ALCHEMY_API_KEY ? `https://${host}/v2/${process.env.ALCHEMY_API_KEY}` : undefined;
    const _gb2   = (tok: string | undefined) => tok ? `https://go.getblock.io/${tok}/` : undefined;
    const [ethBal, bnbBal, maticBal] = await Promise.all([
      fetchNative(process.env.QN_ETH_ENDPOINT   ?? _alch2("eth-mainnet.g.alchemy.com")     ?? _gb2(process.env.GB_ETH_TOKEN)   ?? process.env.ETH_RPC_URL     ?? "https://ethereum-rpc.publicnode.com",    "ETH"),
      fetchNative(process.env.QN_BSC_ENDPOINT   ?? _alch2("bnb-mainnet.g.alchemy.com")     ?? _gb2(process.env.GB_BSC_TOKEN)   ?? process.env.BSC_RPC_URL     ?? "https://bsc-dataseed.binance.org",        "BNB"),
      fetchNative(process.env.QN_MATIC_ENDPOINT ?? _alch2("polygon-mainnet.g.alchemy.com") ?? _gb2(process.env.GB_MATIC_TOKEN) ?? process.env.POLYGON_RPC_URL ?? "https://polygon-bor-rpc.publicnode.com", "MATIC"),
    ]);

    const bsvWallet  = await getOrCreateWallet();
    const bsvBalance = await fetchWalletBalance(bsvWallet.address).catch(() => null);

    res.json({
      evm: {
        address:  evmAddress,
        note:     "Fund this address on each chain to enable automatic withdrawals",
        balances: { ETH: ethBal, BNB: bnbBal, MATIC: maticBal },
        explorers: {
          ethereum:  `https://etherscan.io/address/${evmAddress}`,
          bsc:       `https://bscscan.com/address/${evmAddress}`,
          polygon:   `https://polygonscan.com/address/${evmAddress}`,
          avalanche: `https://snowtrace.io/address/${evmAddress}`,
        },
      },
      bsv: {
        address:  bsvWallet.address,
        note:     "Fund this address with BSV to enable automatic BSV withdrawals",
        balance:  bsvBalance ? `${bsvBalance.bsv.toFixed(8)} BSV` : null,
        funded:   bsvBalance?.funded ?? false,
        explorer: `https://whatsonchain.com/address/${bsvWallet.address}`,
      },
    });
  } catch (err: any) {
    req.log.error({ err }, "admin/exchange-wallet: failed");
    res.status(500).json({ error: "Internal server error" });
  }
});


/**
 * GET /admin/db-health
 * Returns a comprehensive database integrity report.
 */
router.get("/db-health", requireAdminToken, async (req, res) => {
  try {
    const run = (sql: string, params: unknown[] = []): Promise<any[]> =>
      pool.query(sql, params).then(r => r.rows);

    const [
      totalWallets, walletsWithBalances, orphanBalanceWallets,
      orphanOrderWallets, orphanTradeWallets, totalOrders, openOrders,
      totalTrades, pendingWithdrawals, verifiedDeposits, depositAddresses,
      mintBurnLogs, walletsByNetwork, topBalanceWallets, recentMintBurn,
    ] = await Promise.all([
      run("SELECT COUNT(*) AS cnt FROM wallets"),
      run("SELECT COUNT(DISTINCT wallet_address) AS cnt FROM user_balances WHERE (available+locked) > 0"),
      run("SELECT COUNT(DISTINCT wallet_address) AS cnt FROM user_balances WHERE wallet_address NOT IN (SELECT address FROM wallets)"),
      run("SELECT COUNT(DISTINCT wallet_address) AS cnt FROM orders WHERE wallet_address IS NOT NULL AND wallet_address NOT IN (SELECT address FROM wallets)"),
      run("SELECT COUNT(DISTINCT wallet_address) AS cnt FROM trades WHERE wallet_address IS NOT NULL AND wallet_address NOT IN (SELECT address FROM wallets)"),
      run("SELECT COUNT(*) AS cnt FROM orders"),
      run("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'open'"),
      run("SELECT COUNT(*) AS cnt FROM trades"),
      run("SELECT COUNT(*) AS cnt FROM withdrawal_requests WHERE status = 'pending'"),
      run("SELECT COUNT(*) AS cnt FROM evm_deposits_verified"),
      run("SELECT COUNT(*) AS cnt FROM evm_deposit_addresses"),
      run("SELECT COUNT(*) AS cnt FROM mint_burn_log"),
      run("SELECT network_type, COUNT(*) AS cnt FROM wallets GROUP BY network_type ORDER BY cnt DESC"),
      run(`SELECT w.address, w.network_type, w.provider, w.last_seen,
              COUNT(DISTINCT ub.asset_symbol) AS asset_count,
              COALESCE(SUM(ub.available + ub.locked), 0) AS total_balance_units
           FROM wallets w
           LEFT JOIN user_balances ub ON ub.wallet_address = w.address
           GROUP BY w.address, w.network_type, w.provider, w.last_seen
           ORDER BY total_balance_units DESC NULLS LAST
           LIMIT 20`),
      run("SELECT action, asset, amount::text, wallet_address, note, created_at FROM mint_burn_log ORDER BY created_at DESC LIMIT 10"),
    ]);

    const orphanTotal = parseInt(orphanBalanceWallets[0]?.cnt ?? "0")
                      + parseInt(orphanOrderWallets[0]?.cnt ?? "0")
                      + parseInt(orphanTradeWallets[0]?.cnt ?? "0");
    const totalW = parseInt(totalWallets[0]?.cnt ?? "0");
    const coverageScore = totalW === 0 ? 0 : Math.round((totalW / Math.max(totalW + orphanTotal, 1)) * 100);

    res.json({
      summary: {
        totalWallets: totalW,
        walletsWithBalances:    parseInt(walletsWithBalances[0]?.cnt ?? "0"),
        orphanedBalanceWallets: parseInt(orphanBalanceWallets[0]?.cnt ?? "0"),
        orphanedOrderWallets:   parseInt(orphanOrderWallets[0]?.cnt ?? "0"),
        orphanedTradeWallets:   parseInt(orphanTradeWallets[0]?.cnt ?? "0"),
        totalOrders:            parseInt(totalOrders[0]?.cnt ?? "0"),
        openOrders:             parseInt(openOrders[0]?.cnt ?? "0"),
        totalTrades:            parseInt(totalTrades[0]?.cnt ?? "0"),
        pendingWithdrawals:     parseInt(pendingWithdrawals[0]?.cnt ?? "0"),
        verifiedDeposits:       parseInt(verifiedDeposits[0]?.cnt ?? "0"),
        depositAddresses:       parseInt(depositAddresses[0]?.cnt ?? "0"),
        mintBurnLogs:           parseInt(mintBurnLogs[0]?.cnt ?? "0"),
        coverageScore,
      },
      walletsByNetwork,
      topBalanceWallets,
      recentMintBurn,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * POST /admin/db-sync
 * Reconciles the wallets table against all other tables.
 */
router.post("/db-sync", requireAdminToken, async (req, res) => {
  try {
    const run = (sql: string) => pool.query(sql).then(r => r.rowCount ?? 0);

    const [fromBalances, fromOrders, fromTrades, fromDeposits] = await Promise.all([
      run(`INSERT INTO wallets (address, network_type, status, first_seen, last_seen)
           SELECT DISTINCT wallet_address, 'evm', 'active', NOW(), NOW()
           FROM user_balances
           WHERE wallet_address NOT IN (SELECT address FROM wallets)
           ON CONFLICT (address) DO UPDATE SET last_seen = NOW()`),
      run(`INSERT INTO wallets (address, network_type, status, first_seen, last_seen)
           SELECT DISTINCT wallet_address, 'evm', 'active', NOW(), NOW()
           FROM orders
           WHERE wallet_address IS NOT NULL AND wallet_address NOT IN (SELECT address FROM wallets)
           ON CONFLICT (address) DO UPDATE SET last_seen = NOW()`),
      run(`INSERT INTO wallets (address, network_type, status, first_seen, last_seen)
           SELECT DISTINCT wallet_address, 'evm', 'active', NOW(), NOW()
           FROM trades
           WHERE wallet_address IS NOT NULL AND wallet_address NOT IN (SELECT address FROM wallets)
           ON CONFLICT (address) DO UPDATE SET last_seen = NOW()`),
      run(`INSERT INTO wallets (address, network_type, status, first_seen, last_seen)
           SELECT DISTINCT user_wallet, 'evm', 'active', NOW(), NOW()
           FROM evm_deposit_addresses
           WHERE user_wallet NOT IN (SELECT address FROM wallets)
           ON CONFLICT (address) DO UPDATE SET last_seen = NOW()`),
    ]);

    const totalInserted = fromBalances + fromOrders + fromTrades + fromDeposits;
    const { rows: tw } = await pool.query("SELECT COUNT(*) AS cnt FROM wallets");

    res.json({
      success: true,
      inserted: { fromBalances, fromOrders, fromTrades, fromDeposits, total: totalInserted },
      totalWallets: parseInt(tw[0]?.cnt ?? "0"),
      message: `Reconciled ${totalInserted} wallet(s). Total registered: ${tw[0]?.cnt}`,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /admin/wallet-detail/:address
 * Returns full detail for one wallet: balances, orders, trades, deposits, withdrawals.
 */
router.get("/wallet-detail/:address", requireAdminToken, async (req, res) => {
  const addr = String(req.params.address ?? "").trim().toLowerCase();
  if (!addr) { res.status(400).json({ error: "address is required" }); return; }

  try {
    const [wallet, balances, recentOrders, recentTrades, deposits, withdrawals] = await Promise.all([
      pool.query("SELECT * FROM wallets WHERE address = $1", [addr]),
      pool.query(`SELECT asset_symbol, available::text, locked::text, updated_at
         FROM user_balances WHERE wallet_address = $1 AND (available+locked) > 0
         ORDER BY (available+locked) DESC`, [addr]),
      pool.query(`SELECT id, symbol, side, type, status, price::text, quantity::text,
                filled_quantity::text, fee::text, fee_asset, txid, created_at
         FROM orders WHERE wallet_address = $1 ORDER BY created_at DESC LIMIT 20`, [addr]),
      pool.query(`SELECT id, symbol, side, price::text, quantity::text, total::text,
                fee::text, txid, timestamp
         FROM trades WHERE wallet_address = $1 ORDER BY timestamp DESC LIMIT 20`, [addr]),
      pool.query(`SELECT tx_hash, chain_id, asset, amount::text, verified_at
         FROM evm_deposits_verified WHERE user_wallet = $1 ORDER BY verified_at DESC`, [addr]),
      pool.query(`SELECT id, asset, amount::text, network, status, txid, created_at
         FROM withdrawal_requests WHERE wallet_address = $1 ORDER BY created_at DESC LIMIT 20`, [addr]),
    ]);

    res.json({
      wallet: wallet.rows[0] ?? null,
      balances: balances.rows,
      recentOrders: recentOrders.rows,
      recentTrades: recentTrades.rows,
      deposits: deposits.rows,
      withdrawals: withdrawals.rows,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});


// ── POST /admin/rescue-evm-wallet ─────────────────────────────────────────────
// Sweeps ETH from a custodial internal EVM wallet back to a specified destination.
// Requires admin auth. Used when a user funded their internal EVM sub-wallet
// directly and needs funds returned to their main wallet.
router.post("/rescue-evm-wallet", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  let treasuryAuditId: number | null = null;
  const { toAddress, chainId: rawChainId } = req.body ?? {};

  if (!isAddress(toAddress ?? "")) {
    res.status(400).json({ error: "toAddress is required (must be a valid 0x address)" });
    return;
  }

  const chainId = parseInt(String(rawChainId ?? 8453), 10);
  const _alchemy = (host: string) => process.env.ALCHEMY_API_KEY ? `https://${host}/v2/${process.env.ALCHEMY_API_KEY}` : undefined;
  const _gb      = (tok: string | undefined) => tok ? `https://go.getblock.io/${tok}/` : undefined;
  const RPC_URLS: Record<number, string> = {
    1:     process.env.QN_ETH_ENDPOINT   ?? _alchemy("eth-mainnet.g.alchemy.com")     ?? _gb(process.env.GB_ETH_TOKEN)   ?? process.env.ETH_RPC_URL     ?? "https://ethereum.publicnode.com",
    8453:  process.env.QN_BASE_ENDPOINT  ?? _alchemy("base-mainnet.g.alchemy.com")    ?? _gb(process.env.GB_BASE_TOKEN)  ?? process.env.BASE_RPC_URL    ?? "https://base.publicnode.com",
    42161: process.env.QN_ARB_ENDPOINT   ?? _alchemy("arb-mainnet.g.alchemy.com")     ?? _gb(process.env.GB_ARB_TOKEN)   ?? process.env.ARB_RPC_URL     ?? "https://arbitrum-one.publicnode.com",
    10:    process.env.QN_OP_ENDPOINT    ?? _alchemy("opt-mainnet.g.alchemy.com")     ?? _gb(process.env.GB_OP_TOKEN)    ?? process.env.OP_RPC_URL      ?? "https://optimism.publicnode.com",
    56:    process.env.QN_BSC_ENDPOINT   ?? _alchemy("bnb-mainnet.g.alchemy.com")     ?? _gb(process.env.GB_BSC_TOKEN)   ?? process.env.BSC_RPC_URL     ?? "https://bsc.publicnode.com",
    137:   process.env.QN_MATIC_ENDPOINT ?? _alchemy("polygon-mainnet.g.alchemy.com") ?? _gb(process.env.GB_MATIC_TOKEN) ?? process.env.POLYGON_RPC_URL ?? "https://polygon-bor.publicnode.com",
  };
  const rpcUrl = RPC_URLS[chainId] ?? RPC_URLS[8453]!;

  try {
    // Use the exchange hot wallet key stored in platform_settings (not user wallets table)
    const hotWallet = await getOrCreateEvmHotWallet();
    const account   = privateKeyToAccount(hotWallet.privKeyHex);

    const publicClient = createPublicClient({ transport: viemHttp(rpcUrl) });
    const balanceWei   = await publicClient.getBalance({ address: account.address as `0x${string}` });

    if (balanceWei === 0n) {
      res.status(400).json({ error: "Hot wallet has zero balance on this chain — nothing to rescue." });
      return;
    }

    const gasPrice   = await publicClient.getGasPrice();
    const gasLimit   = 21000n;
    const gasCost    = gasPrice * gasLimit;
    const sendAmount = balanceWei - gasCost;

    if (sendAmount <= 0n) {
      res.status(400).json({ error: "Balance too small to cover gas cost." });
      return;
    }

    const ethSent = formatEther(sendAmount);
    treasuryAuditId = await insertPrivilegedTreasuryAudit(pool as any, {
      route: "POST /admin/rescue-evm-wallet", asset: "ETH",
      amount: ethSent, destination: toAddress,
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    const walletClient = createWalletClient({ account, transport: viemHttp(rpcUrl) });
    const txHash = await walletClient.sendTransaction({
      to:       toAddress as `0x${string}`,
      value:    sendAmount,
      gas:      gasLimit,
      gasPrice,
    } as any);

    await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "completed", txid: txHash }).catch(() => {});
    req.log.info({ from: account.address, toAddress, txHash, ethSent, chainId }, "admin: rescue-evm-wallet sent");

    res.json({ success: true, txHash, from: account.address, to: toAddress, ethSent, gasCostEth: formatEther(gasCost), chainId });
  } catch (err: any) {
    if (treasuryAuditId) {
      await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "uncertain", detail: "EVM rescue outcome uncertain; reconcile before retrying" }).catch(() => {});
    }
    req.log.error({ err: err?.message }, "admin: rescue-evm-wallet failed");
    res.status(500).json({ error: "Rescue failed" });
  }
});

/* ── POST /admin/retry-pending-withdrawals ────────────────────────────────────
   Retry all pending withdrawal requests. Useful after funding the hot wallet.
──────────────────────────────────────────────────────────────────────────────── */
router.post("/retry-pending-withdrawals", requireAdminToken, async (req, res) => {
  const gate = spotGateDecision("withdrawals", process.env);
  if (!gate.allowed) { res.status(503).json(gate); return; }
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  let treasuryAuditId: number | null = null;
  try {
    const { rows } = await pool.query<{
      id: string; asset: string; amount: string; network: string; recipient: string; wallet_address: string;
    }>(
      `SELECT id, asset, amount, network, recipient, wallet_address
         FROM withdrawal_requests
        WHERE status = 'pending' AND txid IS NULL
        ORDER BY created_at ASC
        LIMIT 50`,
    );

    if (rows.length === 0) {
      res.json({ message: "No pending withdrawals to retry.", processed: 0, succeeded: 0, failed: 0 });
      return;
    }

    treasuryAuditId = await insertPrivilegedTreasuryAudit(pool as any, {
      route: "POST /admin/retry-pending-withdrawals", asset: "ALL",
      amount: String(rows.length), destination: "pending-withdrawals",
      reason: policy.reason!, reference: policy.reference,
      principal: req.adminSession!.principal,
    });
    let succeeded = 0;
    let failed = 0;
    const results: { id: string; status: string; txid?: string; error?: string }[] = [];

    for (const row of rows) {
      // DW-12: per-item halt recheck; stop claiming new payouts when halted.
      const itemGate = spotGateDecision("withdrawals", process.env);
      if (!itemGate.allowed) {
        failed++;
        results.push({ id: row.id, status: "pending", error: `Halted (${itemGate.code}); not claimed.` });
        continue;
      }
      const normalizedAmount = normalizeWithdrawalAmount(row.asset, row.network, String(row.amount));
      if (!normalizedAmount) {
        failed++;
        results.push({ id: row.id, status: "pending", error: "Amount invalid for asset/network precision; not claimed." });
        continue;
      }
      // DW-R04: per-item atomic claim — row lock, current-day envelope
      // under advisory locks, journal reservation — in one transaction.
      // An item that no longer fits today's caps stays pending.
      let attemptId: string | null = null;
      const claimClient = await pool.connect();
      try {
        await claimClient.query("BEGIN");
        const { rows: locked } = await claimClient.query(
          `SELECT status, txid FROM withdrawal_requests WHERE id = $1 FOR UPDATE`, [row.id],
        );
        if (!locked.length || locked[0].status !== "pending" || locked[0].txid) {
          await claimClient.query("ROLLBACK");
          continue;
        }
        const usage = await lockAndDailyWithdrawalUsage(claimClient, row.wallet_address, row.asset);
        const envelope = withdrawalEnvelopeDecision(
          { walletAddress: row.wallet_address, amount: normalizedAmount.amount, ...usage },
          process.env,
        );
        if (!envelope.allowed) {
          await claimClient.query("ROLLBACK");
          failed++;
          results.push({ id: row.id, status: "pending", error: `Envelope refused (${envelope.code}); not claimed.` });
          continue;
        }
        await claimClient.query(
          `UPDATE withdrawal_requests
              SET status = 'processing', note = 'Bulk retry claimed',
                  attempt_journal_version = 1
            WHERE id = $1 AND status = 'pending' AND txid IS NULL`,
          [row.id],
        );
        attemptId = await reserveWithdrawalAttempt(claimClient, {
          withdrawalId: row.id, walletAddress: row.wallet_address,
          asset: row.asset, amount: normalizedAmount.amount,
        });
        await claimClient.query("COMMIT");
      } catch (claimErr: any) {
        await claimClient.query("ROLLBACK").catch(() => {});
        failed++;
        results.push({ id: row.id, status: "pending", error: `Claim failed; not broadcast. ${(claimErr?.message ?? "").slice(0, 120)}` });
        continue;
      } finally {
        claimClient.release();
      }

      try {
        const result = await processWithdrawal({
          asset: row.asset, amount: normalizedAmount.amount,
          network: row.network, recipient: row.recipient,
          guard: makeBroadcastGuard(pool as any, attemptId!),
        });
        // DW-R03: completed only on confirmed server evidence.
        const applied = await applyProcessResult(pool as any, {
          id: row.id, attemptId: attemptId!,
          row: { network: row.network, asset: row.asset, amount: normalizedAmount.amount, recipient: row.recipient },
          result, minConfirmations: dwMinConfirmations(row.network),
          completedNote: "Auto-retried by admin; confirmed evidence verified",
        });
        if (applied.status === "completed") {
          succeeded++;
          results.push({ id: row.id, status: "completed", txid: result.txid });
        } else {
          failed++;
          results.push({ id: row.id, status: applied.status, txid: result.txid, error: applied.note });
        }
      } catch (err: any) {
        await pool.query(
          `UPDATE withdrawal_requests SET status = 'processing', note = $1
           WHERE id = $2 AND status = 'processing'`,
          [`Retry outcome is uncertain; verify the chain before retrying or refunding. ${(err?.message ?? "Retry failed").toString().slice(0, 200)}`, row.id],
        ).catch(() => {});
        await markAttemptState(pool as any, attemptId!, "broadcasting").catch(() => {});
        failed++;
        results.push({ id: row.id, status: "processing", error: "On-chain reconciliation required before retry." });
      }
    }

    await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, {
      status: "completed",
      detail: `processed=${rows.length} succeeded=${succeeded} failed=${failed}`,
    }).catch(() => {});
    req.log.info({ total: rows.length, succeeded, failed }, "admin: retry-pending-withdrawals complete");
    res.json({ message: `Retried ${rows.length} withdrawal(s).`, processed: rows.length, succeeded, failed, results });
  } catch (err: any) {
    if (treasuryAuditId) {
      await updatePrivilegedTreasuryAudit(pool as any, treasuryAuditId, { status: "uncertain", detail: "bulk retry outcome uncertain; reconcile before retrying" }).catch(() => {});
    }
    req.log.error({ err: err?.message }, "admin: retry-pending-withdrawals error");
    res.status(500).json({ error: "Retry failed" });
  }
});

/* ── GET /admin/arb-bot ───────────────────────────────────────────────────────
   Returns arb bot status + profit stats.
──────────────────────────────────────────────────────────────────────────────── */
router.get("/arb-bot", requireAdminToken, async (req, res) => {
  try {
    const keys = [
      "arb_bot_enabled", "arb_bot_total_profit", "arb_bot_total_trades",
      "arb_bot_total_cycles", "arb_bot_last_run", "arb_bot_start_time",
      "arb_bot_last_cycle_profit", "arb_bot_last_opps_found",
    ];
    const { rows } = await pool.query(
      `SELECT key, value FROM platform_settings WHERE key = ANY($1)`,
      [keys],
    );
    const s: Record<string, string> = {};
    for (const r of rows) s[r.key] = r.value;

    res.json({
      enabled:          s["arb_bot_enabled"] === "true",
      totalProfitUSDT:  parseFloat(s["arb_bot_total_profit"]    ?? "0"),
      totalTrades:      parseInt(s["arb_bot_total_trades"]      ?? "0"),
      totalCycles:      parseInt(s["arb_bot_total_cycles"]      ?? "0"),
      lastRun:          s["arb_bot_last_run"]                   ?? null,
      startTime:        s["arb_bot_start_time"]                 ?? null,
      lastCycleProfit:  parseFloat(s["arb_bot_last_cycle_profit"] ?? "0"),
      lastOppsFound:    parseInt(s["arb_bot_last_opps_found"]   ?? "0"),
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── POST /admin/arb-bot/toggle ───────────────────────────────────────────────
   Enable or disable the arbitrage bot.
──────────────────────────────────────────────────────────────────────────────── */
router.post("/arb-bot/toggle", requireAdminToken, async (req, res) => {
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "Financial engine configuration is disabled during spot-only rollout." }); return; }
  try {
    const { enabled } = req.body ?? {};
    const val = enabled ? "true" : "false";
    await pool.query(
      `INSERT INTO platform_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      ["arb_bot_enabled", val],
    );
    req.log.info({ enabled }, "admin: arb-bot toggled");
    res.json({ success: true, enabled });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── POST /admin/arb-bot/reset-stats ─────────────────────────────────────────
   Reset accumulated profit counters to zero.
──────────────────────────────────────────────────────────────────────────────── */
router.post("/arb-bot/reset-stats", requireAdminToken, async (req, res) => {
  try {
    const keys = ["arb_bot_total_profit", "arb_bot_total_trades", "arb_bot_total_cycles",
                  "arb_bot_last_cycle_profit", "arb_bot_start_time", "arb_bot_last_run", "arb_bot_last_opps_found"];
    for (const key of keys) {
      const val = key === "arb_bot_start_time" || key === "arb_bot_last_run" ? new Date().toISOString()
                : key.includes("trades") || key.includes("cycles") || key.includes("opps") ? "0" : "0";
      await pool.query(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, val],
      );
    }
    req.log.info("admin: arb-bot stats reset");
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /admin/seeded-pool ───────────────────────────────────────────────────
   Returns the total seeded (platform-owned) balance across all user wallets,
   grouped by asset. This is money the platform controls — users can trade with
   it but cannot withdraw it.
──────────────────────────────────────────────────────────────────────────────── */
router.get("/seeded-pool", requireAdminToken, async (req, res) => {
  try {
    const { rows } = await pool.query<{
      asset_symbol: string;
      total_available: string;
      wallet_count: string;
    }>(
      `SELECT
         asset_symbol,
         SUM(COALESCE(seeded, 0)) AS total_available,
         COUNT(*)       AS wallet_count
       FROM user_balances
       WHERE COALESCE(seeded, 0) > 0
       GROUP BY asset_symbol
       ORDER BY total_available::numeric DESC`,
    );
    res.json({ pool: rows });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── GET /admin/seeded-pool/summary ──────────────────────────────────────────
   High-level counts for dashboard display.
──────────────────────────────────────────────────────────────────────────────── */
router.get("/seeded-pool/summary", requireAdminToken, async (req, res) => {
  try {
    const { rows } = await pool.query<{
      total_wallets: string;
      total_assets: string;
      total_available_usdt_equiv: string;
    }>(
      `SELECT
         COUNT(DISTINCT wallet_address) AS total_wallets,
         COUNT(DISTINCT asset_symbol)   AS total_assets,
         SUM(CASE WHEN asset_symbol IN ('USDT','USDC','DAI','BUSD') THEN COALESCE(seeded, 0) ELSE 0 END) AS total_available_usdt_equiv
       FROM user_balances
       WHERE COALESCE(seeded, 0) > 0`,
    );
    res.json(rows[0] ?? { total_wallets: "0", total_assets: "0", total_available_usdt_equiv: "0" });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── POST /admin/seeded-pool/reclaim ─────────────────────────────────────────
   Remove a specific seeded asset balance from all user wallets (platform
   reclaims). Supply { asset } to reclaim one asset, or leave blank for all.
   This reduces available by min(seeded, available) per row and reduces
   the seeded claim by the same amount; any seeded residual above
   available stays booked. Effectively the platform pulling back its
   liquidity, with a per-asset audit row in the same transaction.
──────────────────────────────────────────────────────────────────────────────── */
router.post("/seeded-pool/reclaim", requireAdminToken, async (req, res) => {
  const policy = requirePrivilegedLedgerPolicy(req, res);
  if (!policy) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensurePrivilegedLedgerAuditTable(client as any);
    const { asset } = req.body ?? {};
    const sym = asset ? String(asset).toUpperCase().slice(0, 20) : null;
    // Reclaim only what is actually there: per row, take
    // min(seeded, max(available, 0)) out of available and reduce the
    // seeded claim by the same amount. Any seeded residual above
    // available stays booked as seeded (it may be locked in orders)
    // instead of being silently cleared, and available never goes
    // negative. Previously this only touched updated_at while
    // reporting success — no balance ever moved.
    const result = await client.query<{ asset_symbol: string; rows_affected: string; total_reclaimed: string }>(
      `WITH target AS (
         SELECT wallet_address, asset_symbol,
                LEAST(COALESCE(seeded, 0), GREATEST(available, 0)) AS reclaim
           FROM user_balances
          WHERE COALESCE(seeded, 0) > 0
            AND ($1::text IS NULL OR asset_symbol = $1)
          FOR UPDATE
       ),
       updated AS (
         UPDATE user_balances ub
            SET available  = ub.available - t.reclaim,
                seeded     = COALESCE(ub.seeded, 0) - t.reclaim,
                updated_at = now()
           FROM target t
          WHERE ub.wallet_address = t.wallet_address
            AND ub.asset_symbol = t.asset_symbol
         RETURNING ub.asset_symbol, t.reclaim
       )
       SELECT asset_symbol,
              COUNT(*)::text AS rows_affected,
              COALESCE(SUM(reclaim), 0)::text AS total_reclaimed
         FROM updated
        GROUP BY asset_symbol
        ORDER BY asset_symbol`,
      [sym],
    );
    const rowsAffected = result.rows.reduce((n, r) => n + Number(r.rows_affected), 0);
    const reclaimed = result.rows.map((r) => ({
      asset: r.asset_symbol,
      rowsAffected: Number(r.rows_affected),
      totalReclaimed: r.total_reclaimed,
    }));
    if (reclaimed.length === 0) {
      await insertPrivilegedLedgerAudit(client as any, {
        action: "burn",
        asset: sym ?? "ALL",
        amount: "0", walletAddress: "SEEDED_POOL",
        route: "POST /admin/seeded-pool/reclaim",
        reason: `${policy.reason!} (rowsAffected=0)`,
        reference: policy.reference,
        principal: req.adminSession!.principal,
      });
    }
    for (const entry of reclaimed) {
      await insertPrivilegedLedgerAudit(client as any, {
        action: "burn",
        asset: entry.asset.slice(0, 20),
        amount: entry.totalReclaimed, walletAddress: "SEEDED_POOL",
        route: "POST /admin/seeded-pool/reclaim",
        reason: `${policy.reason!} (rowsAffected=${entry.rowsAffected})`,
        reference: policy.reference,
        principal: req.adminSession!.principal,
      });
    }
    await client.query("COMMIT");
    req.log.info({ asset: sym ?? "ALL", rowsAffected, reclaimed }, "admin: seeded pool reclaimed");
    res.json({ success: true, rowsAffected, reclaimed });
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    res.status(500).json({ error: "Internal server error" });
  } finally {
    client.release();
  }
});

/* ─── LE SWAP INCOME ─────────────────────────────────────────────────────── */

// GET /api/admin/le-income  – summary stats + recent swap list
router.get("/le-income", requireAdminToken, async (req, res) => {
  try {
    // Aggregate stats
    const statsResult = await db.execute<{
      total_swaps: string;
      finished_swaps: string;
      total_volume_usd: string;
      finished_volume_usd: string;
    }>(sql`
      SELECT
        COUNT(*)                                                    AS total_swaps,
        COUNT(*) FILTER (WHERE status = 'finished')                 AS finished_swaps,
        COALESCE(SUM(deposit_amount_usd), 0)                        AS total_volume_usd,
        COALESCE(SUM(deposit_amount_usd) FILTER (WHERE status = 'finished'), 0) AS finished_volume_usd
      FROM le_swaps
    `);
    const statsRow = statsResult.rows[0];

    // Top coins by volume
    const topCoinsResult = await db.execute<{ coin_from: string; coin_to: string; count: string; volume_usd: string }>(sql`
      SELECT coin_from, coin_to,
             COUNT(*)                      AS count,
             COALESCE(SUM(deposit_amount_usd), 0) AS volume_usd
      FROM le_swaps
      GROUP BY coin_from, coin_to
      ORDER BY volume_usd DESC
      LIMIT 10
    `);

    // Monthly breakdown
    const monthlyResult = await db.execute<{ month: string; count: string; volume_usd: string }>(sql`
      SELECT TO_CHAR(DATE_TRUNC('month', created_at), 'YYYY-MM') AS month,
             COUNT(*)                      AS count,
             COALESCE(SUM(deposit_amount_usd), 0) AS volume_usd
      FROM le_swaps
      GROUP BY month
      ORDER BY month DESC
      LIMIT 12
    `);

    // Recent swaps
    const recent = await db
      .select()
      .from(leSwapsTable)
      .orderBy(desc(leSwapsTable.createdAt))
      .limit(50);

    const totalVolumeUsd  = parseFloat(statsRow?.total_volume_usd   ?? "0");
    const finishedVolUsd  = parseFloat(statsRow?.finished_volume_usd ?? "0");
    // LetsExchange affiliate earns ~50% of their ~0.35% fee per swap
    const COMMISSION_RATE = 0.0017; // ~0.17% of volume (50% × 0.35%)

    res.json({
      summary: {
        totalSwaps:           Number(statsRow?.total_swaps   ?? 0),
        finishedSwaps:        Number(statsRow?.finished_swaps ?? 0),
        totalVolumeUsd:       totalVolumeUsd,
        finishedVolumeUsd:    finishedVolUsd,
        estimatedCommissionUsd: parseFloat((finishedVolUsd * COMMISSION_RATE).toFixed(2)),
        commissionRatePct:    (COMMISSION_RATE * 100).toFixed(2),
      },
      topPairs:   topCoinsResult.rows,
      monthly:    monthlyResult.rows,
      recent,
    });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /admin/routing-profiles ───────────────────────────────────────────────
// List all per-pair routing configs stored in the routing_profiles table.
router.get("/routing-profiles", requireAdminToken, async (_req, res) => {
  try {
    const rows = await db
      .select()
      .from(routingProfilesTable)
      .orderBy(routingProfilesTable.baseSymbol, routingProfilesTable.quoteSymbol);
    res.json({ profiles: rows, count: rows.length });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /admin/routing-profiles ──────────────────────────────────────────────
// Upsert a routing profile (insert or update on pair key conflict).
router.post("/routing-profiles", requireAdminToken, async (req, res) => {
  const { baseSymbol, quoteSymbol, maxSlippageBps, minFillFraction,
          maxInternalSize, oracleRequired, enabled, splitEnabled, notes } = req.body ?? {};
  if (!baseSymbol || !quoteSymbol) {
    res.status(400).json({ error: "baseSymbol and quoteSymbol are required" }); return;
  }
  try {
    const [row] = await db
      .insert(routingProfilesTable)
      .values({
        baseSymbol:      String(baseSymbol).toUpperCase(),
        quoteSymbol:     String(quoteSymbol).toUpperCase(),
        maxSlippageBps:  maxSlippageBps  != null ? Number(maxSlippageBps)    : 150,
        minFillFraction: minFillFraction != null ? String(minFillFraction)   : "0.9",
        maxInternalSize: maxInternalSize != null ? String(maxInternalSize)   : null,
        oracleRequired:  oracleRequired  != null ? Boolean(oracleRequired)   : true,
        enabled:         enabled         != null ? Boolean(enabled)          : true,
        splitEnabled:    splitEnabled    != null ? Boolean(splitEnabled)     : false,
        notes:           notes           != null ? String(notes)             : null,
      })
      .onConflictDoUpdate({
        target: [routingProfilesTable.baseSymbol, routingProfilesTable.quoteSymbol],
        set: {
          maxSlippageBps:  sql`excluded.max_slippage_bps`,
          minFillFraction: sql`excluded.min_fill_fraction`,
          maxInternalSize: sql`excluded.max_internal_size`,
          oracleRequired:  sql`excluded.oracle_required`,
          enabled:         sql`excluded.enabled`,
          splitEnabled:    sql`excluded.split_enabled`,
          notes:           sql`excluded.notes`,
          updatedAt:       sql`NOW()`,
        },
      })
      .returning();

    invalidatePairConfigCache(
      String(baseSymbol).toUpperCase(),
      String(quoteSymbol).toUpperCase(),
    );
    res.status(201).json({ profile: row });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── PUT /admin/routing-profiles/:id ──────────────────────────────────────────
// Partial update of a routing profile by its UUID.
router.put("/routing-profiles/:id", requireAdminToken, async (req, res) => {
  const id = String(req.params.id);
  const {
    maxSlippageBps, minFillFraction, maxInternalSize,
    oracleRequired, enabled, splitEnabled, notes,
  } = req.body ?? {};

  const patch: Record<string, unknown> = { updatedAt: sql`NOW()` };
  if (maxSlippageBps  != null) patch.maxSlippageBps  = Number(maxSlippageBps);
  if (minFillFraction != null) patch.minFillFraction  = String(minFillFraction);
  if (maxInternalSize !== undefined) patch.maxInternalSize = maxInternalSize != null ? String(maxInternalSize) : null;
  if (oracleRequired  != null) patch.oracleRequired  = Boolean(oracleRequired);
  if (enabled         != null) patch.enabled         = Boolean(enabled);
  if (splitEnabled    != null) patch.splitEnabled    = Boolean(splitEnabled);
  if (notes           !== undefined) patch.notes     = notes != null ? String(notes) : null;

  if (Object.keys(patch).length === 1) {
    res.status(400).json({ error: "No updatable fields provided" }); return;
  }

  try {
    const [row] = await db
      .update(routingProfilesTable)
      .set(patch as any)
      .where(eq(routingProfilesTable.id, id))
      .returning();

    if (!row) { res.status(404).json({ error: "Profile not found" }); return; }
    // Invalidate cache for this pair
    invalidatePairConfigCache(row.baseSymbol, row.quoteSymbol);
    res.json({ profile: row });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── EVM webhook & RPC configuration info ──────────────────────────────────────
// GET  /api/admin/evm/topics       — display computed event topic hashes
// GET  /api/admin/evm/webhook-info — show webhook URL and env var status
// GET  /api/admin/evm/rpc-config   — show which RPC endpoints are configured
// GET  /api/admin/evm/filter-fn    — generate a filter function for a webhook provider
// GET  /api/admin/security-vault/evm-orderbook-relayer-preflight — read-only signer check

// Also kept under /quicknode/ paths for backwards compatibility with any
// existing admin tooling or bookmarks.

router.get(["/evm/topics", "/quicknode/topics"], (_req, res) => {
  logTopics();
  res.json({
    TOPIC_HTLC_LOCKED,
    TOPIC_HTLC_REVEALED,
    TOPIC_HTLC_REFUNDED,
    TOPIC_ESCROW_RELEASED,
    watchedContracts: WATCHED_CONTRACTS,
    note: "These are the keccak256(ABI event signature) values used to filter EVM log webhooks.",
  });
});

router.get(["/evm/webhook-info", "/quicknode/webhook-info"], (req, res) => {
  const domain = process.env["REPLIT_DEV_DOMAIN"] ?? null;
  const primaryUrl = domain
    ? `https://${domain}/api/webhooks/evm`
    : null;
  const legacyUrl = domain
    ? `https://${domain}/api/webhooks/quicknode`
    : null;

  res.json({
    webhookUrls: {
      primary: primaryUrl,
      legacy:  legacyUrl,
      note:    "Register the primary URL with your EVM log provider (Alchemy, Infura, Tenderly, etc.).",
    },
    hmacSecret: {
      configured: !!(process.env["EVM_WEBHOOK_SECRET"] ?? process.env["QUICKNODE_WEBHOOK_SECRET"]),
      envVar:     "EVM_WEBHOOK_SECRET",
      fallbackVar: "QUICKNODE_WEBHOOK_SECRET (accepted for backwards compat)",
      note: "Set EVM_WEBHOOK_SECRET to the HMAC secret configured in your provider dashboard.",
    },
    extraContracts: {
      envVar: "EVM_WATCHED_CONTRACTS",
      current: (process.env["EVM_WATCHED_CONTRACTS"] ?? "").split(",").filter(Boolean),
      note: "Comma-separated extra contract addresses to accept events from.",
    },
    filterFunction: buildFilterFunction(WATCHED_CONTRACTS),
  });
});

router.get(["/evm/rpc-config", "/quicknode/rpc-config"], (_req, res) => {
  const chains: Record<string, { envVar: string; configured: boolean; url?: string }> = {
    ethereum: {
      envVar:     "ETH_RPC_URL",
      configured: !!process.env["ETH_RPC_URL"],
      url:        process.env["ETH_RPC_URL"] ? "(set)" : undefined,
    },
    "ethereum-ws": {
      envVar:     "ETH_WS_URL",
      configured: !!process.env["ETH_WS_URL"],
      url:        process.env["ETH_WS_URL"] ? "(set)" : undefined,
    },
    sepolia: {
      envVar:     "SEPOLIA_RPC_URL",
      configured: !!process.env["SEPOLIA_RPC_URL"],
    },
    base: {
      envVar:     "BASE_RPC_URL",
      configured: !!process.env["BASE_RPC_URL"],
    },
    arbitrum: {
      envVar:     "ARB_RPC_URL",
      configured: !!process.env["ARB_RPC_URL"],
    },
    optimism: {
      envVar:     "OP_RPC_URL",
      configured: !!process.env["OP_RPC_URL"],
    },
    bnb: {
      envVar:     "BSC_RPC_URL",
      configured: !!process.env["BSC_RPC_URL"],
    },
    polygon: {
      envVar:     "POLYGON_RPC_URL",
      configured: !!process.env["POLYGON_RPC_URL"],
    },
    avalanche: {
      envVar:     "AVAX_RPC_URL",
      configured: !!process.env["AVAX_RPC_URL"],
    },
  };

  const totalChains    = Object.keys(chains).length;
  const configuredCount = Object.values(chains).filter(c => c.configured).length;

  res.json({
    summary: `${configuredCount}/${totalChains} chains have custom RPC URLs configured.`,
    note: "Chains without a custom URL fall back to public nodes. Set env vars to use your own nodes.",
    chains,
  });
});

router.get("/security-vault/evm-orderbook-relayer-preflight", async (_req, res) => {
  try {
    res.json(await getEvmOrderbookRelayerPreflight());
  } catch {
    res.status(503).json({ error: "Relayer preflight is temporarily unavailable." });
  }
});

router.get("/security-vault/evm-orderbook-readiness", requireAdminToken, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json(await getEvmOrderbookLockReadinessDiagnostic());
  } catch {
    res.status(503).json({
      error: "Orderbook readiness diagnostics are temporarily unavailable.",
      transactionSent: false,
    });
  }
});

const EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX = "admin_evm_orderbook_rollout::";
const EVM_ORDERBOOK_ROLLOUT_GATES = [
  {
    id: "preview_diagnostic",
    label: "Check preview diagnostics",
    description: "Review matcher, escrow, Mainnet RPC, and escrow-interface checks. Preview signer checks remain skipped.",
    prerequisite: null,
  },
  {
    id: "diagnostic_published",
    label: "Publish the diagnostic",
    description: "Publish the read-only diagnostic endpoint. This does not enable order matching.",
    prerequisite: "preview_diagnostic",
  },
  {
    id: "production_preflight",
    label: "Pass production preflight",
    description: "Confirm production relayer, Mainnet RPC, escrow, and minimum gas-reserve checks before activation.",
    prerequisite: "diagnostic_published",
  },
  {
    id: "matcher_activation",
    label: "Approve and activate matching",
    description: "Requires separate approval to enable the production matcher flag. This tracker never changes that flag.",
    prerequisite: "production_preflight",
  },
  {
    id: "a8_route_ready",
    label: "Verify the A8/ETH route",
    description: "Confirm A8/ETH is eligible and available in the published route-readiness response.",
    prerequisite: "matcher_activation",
  },
  {
    id: "first_order_lifecycle",
    label: "Verify the first order lifecycle",
    description: "After separate approval, verify a small mainnet order through fill or cancellation and confirmed refund/recovery.",
    prerequisite: "a8_route_ready",
  },
  {
    id: "expand_pairs",
    label: "Review additional pairs",
    description: "Only after A8/ETH lifecycle checks pass; verify every pair's assets, settlement, refund, and liquidity separately.",
    prerequisite: "first_order_lifecycle",
  },
] as const;
type EvmOrderbookRolloutGateId = typeof EVM_ORDERBOOK_ROLLOUT_GATES[number]["id"];
type EvmOrderbookRolloutStatus = "not_started" | "verified" | "blocked";

function parseEvmOrderbookRolloutStatus(value: string | undefined): EvmOrderbookRolloutStatus {
  if (!value) return "not_started";
  try {
    const parsed = JSON.parse(value);
    return parsed?.status === "verified" || parsed?.status === "blocked"
      ? parsed.status
      : "not_started";
  } catch {
    return "not_started";
  }
}

function isEvmOrderbookRolloutDescendant(
  candidateId: EvmOrderbookRolloutGateId,
  ancestorId: EvmOrderbookRolloutGateId,
): boolean {
  let prerequisite = EVM_ORDERBOOK_ROLLOUT_GATES.find(gate => gate.id === candidateId)?.prerequisite;
  while (prerequisite) {
    if (prerequisite === ancestorId) return true;
    prerequisite = EVM_ORDERBOOK_ROLLOUT_GATES.find(gate => gate.id === prerequisite)?.prerequisite ?? null;
  }
  return false;
}

router.get("/security-vault/evm-orderbook-rollout", requireAdminToken, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const settingKeys = EVM_ORDERBOOK_ROLLOUT_GATES.map(
      gate => `${EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX}${gate.id}`,
    );
    const rows = await db.select().from(platformSettingsTable)
      .where(inArray(platformSettingsTable.key, settingKeys));
    const rowByKey = new Map(rows.map(row => [row.key, row]));
    const statusById = new Map<EvmOrderbookRolloutGateId, EvmOrderbookRolloutStatus>();
    for (const gate of EVM_ORDERBOOK_ROLLOUT_GATES) {
      const row = rowByKey.get(`${EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX}${gate.id}`);
      statusById.set(gate.id, parseEvmOrderbookRolloutStatus(row?.value));
    }
    res.json({
      environment: process.env.NODE_ENV === "production" ? "production" : "preview",
      gates: EVM_ORDERBOOK_ROLLOUT_GATES.map(gate => {
        const row = rowByKey.get(`${EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX}${gate.id}`);
        return {
          ...gate,
          status: statusById.get(gate.id) ?? "not_started",
          updatedAt: row?.updatedAt?.toISOString() ?? null,
          canVerify: gate.prerequisite == null || statusById.get(gate.prerequisite) === "verified",
          canReset: !EVM_ORDERBOOK_ROLLOUT_GATES.some(item =>
            isEvmOrderbookRolloutDescendant(item.id, gate.id) &&
            statusById.get(item.id) === "verified",
          ),
        };
      }),
      trackerOnly: true,
      changesTradingSettings: false,
    });
  } catch {
    res.status(500).json({ error: "Could not load the rollout tracker." });
  }
});

router.put("/security-vault/evm-orderbook-rollout/gates/:gateId", requireAdminToken, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const gate = EVM_ORDERBOOK_ROLLOUT_GATES.find(
    item => item.id === req.params.gateId,
  );
  if (!gate) {
    res.status(404).json({ error: "Unknown rollout gate." });
    return;
  }

  const status = req.body?.status;
  if (status !== "not_started" && status !== "verified" && status !== "blocked") {
    res.status(400).json({ error: "Status must be not_started, verified, or blocked." });
    return;
  }

  try {
    const settingKeys = EVM_ORDERBOOK_ROLLOUT_GATES.map(
      item => `${EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX}${item.id}`,
    );
    const rows = await db.select().from(platformSettingsTable)
      .where(inArray(platformSettingsTable.key, settingKeys));
    const rowByKey = new Map(rows.map(row => [row.key, row]));
    const statusById = new Map<EvmOrderbookRolloutGateId, EvmOrderbookRolloutStatus>();
    for (const item of EVM_ORDERBOOK_ROLLOUT_GATES) {
      const row = rowByKey.get(`${EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX}${item.id}`);
      statusById.set(item.id, parseEvmOrderbookRolloutStatus(row?.value));
    }

    if (status === "verified" && gate.prerequisite && statusById.get(gate.prerequisite) !== "verified") {
      const prerequisiteLabel = EVM_ORDERBOOK_ROLLOUT_GATES.find(
        item => item.id === gate.prerequisite,
      )?.label;
      res.status(409).json({
        error: `Verify "${prerequisiteLabel}" before marking this gate verified.`,
      });
      return;
    }
    if (status !== "verified") {
      const verifiedDescendant = EVM_ORDERBOOK_ROLLOUT_GATES.find(
        item => isEvmOrderbookRolloutDescendant(item.id, gate.id) &&
          statusById.get(item.id) === "verified",
      );
      if (verifiedDescendant) {
        res.status(409).json({
          error: `Reset "${verifiedDescendant.label}" first to keep the rollout sequence accurate.`,
        });
        return;
      }
    }

    const settingKey = `${EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX}${gate.id}`;
    const updatedAt = new Date();
    const value = JSON.stringify({ status });
    await db.insert(platformSettingsTable)
      .values({ key: settingKey, value, updatedAt })
      .onConflictDoUpdate({
        target: platformSettingsTable.key,
        set: { value, updatedAt },
      });

    res.json({ gate: { ...gate, status, updatedAt: updatedAt.toISOString() } });
  } catch {
    res.status(500).json({ error: "Could not update the rollout tracker." });
  }
});

router.get(["/evm/filter-fn", "/quicknode/filter-fn"], (req, res) => {
  const extra = ((req.query["contracts"] as string) ?? "")
    .split(",")
    .map(s => s.trim().toLowerCase())
    .filter(s => /^0x[0-9a-f]{40}$/.test(s));

  const contracts = [...WATCHED_CONTRACTS, ...extra];
  const filterFn  = buildFilterFunction(contracts);

  res.json({
    contracts,
    filterFunction: filterFn,
    note: "Paste this filter function into your EVM log webhook provider's filter field. Add extra contract addresses via the ?contracts= query param.",
  });
});

/* ─── BSV INTENT SESSIONS (admin) ────────────────────────────────────────── */

import { bsvIntentSessionsTable } from "@workspace/db/schema";

const STATUS_GROUPS = {
  active:   ["PENDING_FUNDING", "FUNDED", "CONFIRMED", "FILLED", "CLAIMING"],
  terminal: ["CLAIMED", "REFUNDED", "CANCELLED"],
  stuck:    ["EXPIRED", "REFUNDING"],
};

router.get("/bsv-intents", requireAdminToken, async (req, res) => {
  try {
    const {
      status,
      userAddress,
      limit = "50",
      offset = "0",
      group,
    } = req.query as Record<string, string>;

    const take = Math.min(parseInt(limit, 10) || 50, 500);
    const skip = parseInt(offset, 10) || 0;

    let rows = await db
      .select()
      .from(bsvIntentSessionsTable)
      .orderBy(desc(bsvIntentSessionsTable.createdAt))
      .limit(take + skip);

    rows = rows.slice(skip);

    if (status)      rows = rows.filter(r => r.status === status);
    if (userAddress) rows = rows.filter(r => r.userAddress.toLowerCase().includes(userAddress.toLowerCase()));
    if (group && group in STATUS_GROUPS) {
      const allowed = STATUS_GROUPS[group as keyof typeof STATUS_GROUPS];
      rows = rows.filter(r => allowed.includes(r.status));
    }

    const all = await db.select().from(bsvIntentSessionsTable);
    const byStatus: Record<string, number> = {};
    for (const r of all) {
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    }

    const safe = rows.map(r => ({
      id:                 r.id,
      intentHash:         r.intentHash,
      nonce:              r.nonce,
      userAddress:        r.userAddress,
      solverAddress:      r.solverAddress,
      tokenIn:            r.tokenIn,
      tokenOut:           r.tokenOut,
      amountInSat:        r.amountInSat,
      minAmountOut:       r.minAmountOut,
      destinationChain:   r.destinationChain,
      destinationAddress: r.destinationAddress,
      deadlineTs:         r.deadlineTs,
      deadlineBlocks:     r.deadlineBlocks,
      htlcAddress:        r.htlcAddress,
      fundingTxid:        r.fundingTxid,
      fundingVout:        r.fundingVout,
      fundingConfirmed:   r.fundingConfirmed,
      confirmations:      r.confirmations,
      solverPaymentTxid:  r.solverPaymentTxid,
      fillNote:           r.fillNote,
      claimTxid:          r.claimTxid,
      refundTxid:         r.refundTxid,
      auditTxid:          r.auditTxid,
      status:             r.status,
      terminalAt:         r.terminalAt,
      createdAt:          r.createdAt,
      updatedAt:          r.updatedAt,
      expiresAt:          r.expiresAt,
    }));

    return res.json({ intents: safe, total: all.length, byStatus });
  } catch (err) {
    logger.error({ err }, "admin: bsv-intents list failed");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.post("/bsv-intents/:id/force-expire", requireAdminToken, async (req, res) => {
  try {
    const id = String(req.params.id ?? "");
    const rows = await db.select().from(bsvIntentSessionsTable).where(eq(bsvIntentSessionsTable.id, id));
    if (!rows.length) return res.status(404).json({ error: "Intent not found" });
    const intent = rows[0]!;
    const TERMINAL = new Set(["CLAIMED", "REFUNDED", "CANCELLED"]);
    if (TERMINAL.has(intent.status)) {
      return res.status(409).json({ error: `Intent already terminal: ${intent.status}` });
    }
    await db.update(bsvIntentSessionsTable)
      .set({ status: "EXPIRED", updatedAt: new Date() })
      .where(eq(bsvIntentSessionsTable.id, id));
    logger.info({ intentId: id, prevStatus: intent.status }, "admin: force-expired BSV intent");
    return res.json({ status: "EXPIRED", prevStatus: intent.status });
  } catch (err) {
    logger.error({ err }, "admin: bsv-intent force-expire failed");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

/* ─── EVM CHAIN REGISTRY ─────────────────────────────────────────────────── */

// GET /admin/chains — list all EVM chains (hardcoded + custom)
router.get("/chains", requireAdminToken, async (_req, res) => {
  try {
    const chains = await getAllChains();
    res.json([...chains.values()]);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to load chains" });
  }
});

// POST /admin/chains — add a new EVM chain
router.post("/chains", requireAdminToken, async (req, res) => {
  try {
    const { chainId, name, rpcUrl, nativeSymbol, blockExplorer, usdtAddress, usdcAddress, escrowAddress } = req.body;

    // Validate required fields
    if (!chainId || !name || !rpcUrl || !nativeSymbol || !blockExplorer) {
      res.status(400).json({ error: "chainId, name, rpcUrl, nativeSymbol, blockExplorer are required" });
      return;
    }
    const parsedChainId = parseInt(chainId);
    if (isNaN(parsedChainId)) {
      res.status(400).json({ error: "chainId must be a number" });
      return;
    }

    // Validate EVM address formats if provided
    const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
    for (const [field, val] of [["usdtAddress", usdtAddress], ["usdcAddress", usdcAddress], ["escrowAddress", escrowAddress]] as [string, unknown][]) {
      if (val && !EVM_ADDR.test(val as string)) {
        res.status(400).json({ error: `Invalid ${field} format` });
        return;
      }
    }

    await saveCustomChain({
      chainId:       parsedChainId,
      name,
      rpcUrl,
      nativeSymbol,
      blockExplorer,
      usdtAddress:   usdtAddress   || undefined,
      usdcAddress:   usdcAddress   || undefined,
      escrowAddress: escrowAddress || undefined,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to save chain" });
  }
});

// DELETE /admin/chains/:chainId — remove a custom chain
router.delete("/chains/:chainId", requireAdminToken, async (req, res) => {
  try {
    const chainId = parseInt(String(req.params.chainId));
    if (isNaN(chainId)) {
      res.status(400).json({ error: "Invalid chainId" });
      return;
    }
    await removeCustomChain(chainId);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to remove chain" });
  }
});

/* ── Overlay Stats ─────────────────────────────────────────────────────────── */

/**
 * GET /admin/overlay/stats
 * Returns total indexed overlay records, latest block scanned, and recent records.
 */
router.get("/overlay/stats", requireAdminToken, async (_req, res) => {
  try {
    const { getOverlayStats } = await import("../lib/overlayScanner.js");
    const stats = await getOverlayStats();
    res.json(stats);
  } catch (err: any) {
    logger.warn({ err }, "GET /admin/overlay/stats error");
    res.status(500).json({ error: "Failed to fetch overlay stats" });
  }
});

// ── GET /api/admin/profits ────────────────────────────────────────────────────
// Revenue stays grouped by its actual asset; bridge commissions are estimates,
// not recorded fees.
router.get("/profits", requireAdminToken, async (req, res) => {
  try {
    const period = typeof req.query.period === "string" ? req.query.period : "30d";
    const periodDays: Record<string, number | null> = { "24h": 1, "7d": 7, "30d": 30, all: null };
    if (!(period in periodDays)) {
      res.status(400).json({ error: "Invalid period" });
      return;
    }
    const source = typeof req.query.source === "string" ? req.query.source : "all";
    const asset = typeof req.query.asset === "string" ? req.query.asset.trim().toUpperCase() : "all";
    const periodStart = periodDays[period] === null
      ? null
      : new Date(Date.now() - periodDays[period]! * 24 * 60 * 60 * 1000);
    const feeConditions = [eq(keeperEarningsTable.walletAddress, "EXCHANGE_TREASURY")];
    const tradeConditions = [gt(tradesTable.fee, "0")];
    if (periodStart) {
      feeConditions.push(gte(keeperEarningsTable.earnedAt, periodStart));
      tradeConditions.push(gte(tradesTable.timestamp, periodStart));
    }
    if (asset !== "ALL") {
      feeConditions.push(eq(keeperEarningsTable.asset, asset));
      tradeConditions.push(eq(tradesTable.feeAsset, asset));
    }
    if (source === "historical_trade" || source === "bridge") {
      feeConditions.push(eq(keeperEarningsTable.source, "__no_match__"));
    } else if (source !== "all") {
      feeConditions.push(eq(keeperEarningsTable.source, source));
    } else if (source === "all") {
      // This source is an affiliate estimate, not realized treasury revenue.
      feeConditions.push(ne(keeperEarningsTable.source, "bridge"));
    }
    if (source === "bridge" || (source !== "all" && source !== "historical_trade")) {
      tradeConditions.push(eq(tradesTable.id, "__no_match__"));
    }

    const feeWhere = and(...feeConditions);
    const tradeWhere = and(...tradeConditions);
    const day = sql<Date>`date_trunc('day', ${keeperEarningsTable.earnedAt})`;
    const tradeDay = sql<Date>`date_trunc('day', ${tradesTable.timestamp})`;
    const [
      feeTotals,
      tradeTotals,
      feeRows,
      tradeRows,
      feeTrend,
      tradeTrend,
      feeAssets,
      tradeAssets,
      leStats,
    ] = await Promise.all([
      db.select({
        source: keeperEarningsTable.source,
        asset: keeperEarningsTable.asset,
        amount: sum(keeperEarningsTable.amount),
      }).from(keeperEarningsTable).where(feeWhere)
        .groupBy(keeperEarningsTable.source, keeperEarningsTable.asset),
      db.select({
        source: sql<string>`'historical_trade'`,
        asset: tradesTable.feeAsset,
        amount: sum(tradesTable.fee),
      }).from(tradesTable).where(tradeWhere).groupBy(tradesTable.feeAsset),
      source === "historical_trade" ? Promise.resolve([]) : db.select({
        id: keeperEarningsTable.id,
        date: keeperEarningsTable.earnedAt,
        source: keeperEarningsTable.source,
        asset: keeperEarningsTable.asset,
        amount: keeperEarningsTable.amount,
        reference: keeperEarningsTable.txRef,
      }).from(keeperEarningsTable).where(feeWhere)
        .orderBy(desc(keeperEarningsTable.earnedAt)).limit(501),
      source !== "all" && source !== "historical_trade" ? Promise.resolve([]) : db.select({
        id: tradesTable.id,
        date: tradesTable.timestamp,
        asset: tradesTable.feeAsset,
        amount: tradesTable.fee,
        reference: tradesTable.txid,
      }).from(tradesTable).where(tradeWhere)
        .orderBy(desc(tradesTable.timestamp)).limit(501),
      source === "historical_trade" ? Promise.resolve([]) : db.select({
        date: day,
        source: keeperEarningsTable.source,
        asset: keeperEarningsTable.asset,
        amount: sum(keeperEarningsTable.amount),
      }).from(keeperEarningsTable).where(feeWhere)
        .groupBy(day, keeperEarningsTable.source, keeperEarningsTable.asset)
        .orderBy(day),
      source !== "all" && source !== "historical_trade" ? Promise.resolve([]) : db.select({
        date: tradeDay,
        source: sql<string>`'historical_trade'`,
        asset: tradesTable.feeAsset,
        amount: sum(tradesTable.fee),
      }).from(tradesTable).where(tradeWhere)
        .groupBy(tradeDay, tradesTable.feeAsset).orderBy(tradeDay),
      db.selectDistinct({ asset: keeperEarningsTable.asset }).from(keeperEarningsTable)
        .where(eq(keeperEarningsTable.walletAddress, "EXCHANGE_TREASURY")),
      db.selectDistinct({ asset: tradesTable.feeAsset }).from(tradesTable).where(gt(tradesTable.fee, "0")),
      db.select({
        total: sql<string>`count(*)`,
        finished: sql<string>`count(*) filter (where status = 'finished')`,
        finishedMissingUsd: sql<string>`count(*) filter (where status = 'finished' and deposit_amount_usd is null)`,
        volUsd: sum(leSwapsTable.depositAmountUsd),
        finUsd: sql<string>`sum(deposit_amount_usd::numeric) filter (where status = 'finished')`,
      }).from(leSwapsTable),
    ]);

    const normalizedFees = feeRows.slice(0, 500).map((row) => ({
      ...row, id: String(row.id), source: row.source, type: "recorded" as const,
    }));
    const normalizedTrades = tradeRows.slice(0, 500).map((row) => ({
      ...row, id: String(row.id), source: "historical_trade", type: "historical" as const,
      reference: row.reference || row.id,
    }));
    const finishedSwaps = Number(leStats[0]?.finished ?? 0);
    const finishedSwapsWithoutUsd = Number(leStats[0]?.finishedMissingUsd ?? 0);
    const finishedVolumeUsd = finishedSwaps === 0
      ? 0
      : finishedSwapsWithoutUsd > 0 || leStats[0]?.finUsd == null
        ? null
        : Number(leStats[0].finUsd);
    const totalVolumeUsd = leStats[0]?.volUsd == null ? null : Number(leStats[0].volUsd);

    res.json({
      period,
      filters: {
        sources: [...new Set([
          ...feeTotals.map((row) => row.source),
          ...(tradeTotals.length ? ["historical_trade"] : []),
        ])].sort(),
        assets: [...new Set([
          ...feeAssets.map((row) => row.asset),
          ...tradeAssets.map((row) => row.asset),
        ])].sort(),
      },
      recorded: {
        totals: feeTotals.map((row) => ({ ...row, amount: row.amount ?? "0" })),
        rows: normalizedFees,
        hasMore: feeRows.length > 500,
      },
      historical: {
        totals: tradeTotals.map((row) => ({ ...row, amount: row.amount ?? "0" })),
        rows: normalizedTrades,
        hasMore: tradeRows.length > 500,
      },
      trends: [...feeTrend, ...tradeTrend].map((row) => ({
        ...row, date: row.date, amount: Number(row.amount ?? 0),
      })),
      bridge: {
        totalSwaps: Number(leStats[0]?.total ?? 0),
        finishedSwaps,
        finishedSwapsWithoutUsd,
        totalVolumeUsd,
        finishedVolumeUsd,
        estimatedCommissionUsd: finishedVolumeUsd === null ? null : finishedVolumeUsd * 0.003,
        commissionRatePct: "0.30",
      },
      note: "Only USD-denominated fees are shown as USD. Other assets retain their original units. Bridge affiliate commission is an estimate, not recorded treasury revenue.",
    });
  } catch (err: any) {
    logger.warn({ err }, "GET /admin/profits error");
    res.status(500).json({ error: "Failed to aggregate profits" });
  }
});

// ── GET /admin/finance-history ────────────────────────────────────────────
// One paginated view over the financial records the app actually stores.
// Stored references are not treated as independently confirmed chain receipts.
router.get("/finance-history", requireAdminToken, async (req, res) => {
  const category = typeof req.query.category === "string" ? req.query.category : "all";
  const allowedCategories = new Set(["all", "fees", "funds"]);
  if (!allowedCategories.has(category)) {
    res.status(400).json({ error: "Invalid category" });
    return;
  }

  const rawPage = Number.parseInt(String(req.query.page ?? "1"), 10);
  const rawLimit = Number.parseInt(String(req.query.limit ?? "50"), 10);
  const page = Number.isFinite(rawPage) ? Math.max(1, Math.min(rawPage, 100_000)) : 1;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 50;
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 160) : "";
  const asset = typeof req.query.asset === "string" ? req.query.asset.trim().slice(0, 40) : "";
  const from = typeof req.query.from === "string" ? req.query.from : "";
  const to = typeof req.query.to === "string" ? req.query.to : "";
  const isDateOnly = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  if ((from && !isDateOnly(from)) || (to && !isDateOnly(to))) {
    res.status(400).json({ error: "Dates must use YYYY-MM-DD format" });
    return;
  }

  const eventsSql = `
    WITH finance_events AS (
      SELECT
        ('fee:' || id::text) AS id,
        'fee'::text AS category,
        'platform_fee'::text AS type,
        CASE
          WHEN source IN ('bridge', 'bridge_pending') THEN 'estimate_or_pending'
          WHEN swept_tx ~* '^(0x)?[0-9a-f]{64}$' THEN 'sweep_reference_recorded'
          ELSE 'fee_recorded'
        END AS status,
        earned_at AS occurred_at,
        source::text AS source,
        asset::text AS asset,
        amount::text AS amount,
        wallet_address::text AS wallet_address,
        NULLIF(tx_ref, '')::text AS reference,
        CASE WHEN swept_tx ~* '^(0x)?[0-9a-f]{64}$' THEN swept_tx ELSE NULL END::text AS tx_hash,
        NULL::text AS network,
        CASE
          WHEN source IN ('bridge', 'bridge_pending') THEN 'Commission is estimated or pending; not confirmed treasury income.'
          WHEN NULLIF(swept_tx, '') IS NOT NULL THEN 'A sweep transaction reference is stored; chain confirmation is not independently checked here.'
          ELSE 'Fee accrual record; this does not prove a wallet transfer.'
        END::text AS note,
        jsonb_build_object(
          'venue', venue,
          'feeReference', NULLIF(tx_ref, ''),
          'sweepTransactionReference', NULLIF(swept_tx, ''),
          'onChainVerified', false
        ) AS details
      FROM keeper_earnings
      WHERE wallet_address = 'EXCHANGE_TREASURY'
        AND amount::numeric > 0

      UNION ALL

      SELECT
        ('trade-fee:' || id::text),
        'fee'::text,
        'historical_trade_fee'::text,
        CASE WHEN txid ~* '^(0x)?[0-9a-f]{64}$' THEN 'transaction_reference_recorded' ELSE 'trade_recorded' END,
        timestamp,
        'historical_trade'::text,
        fee_asset::text,
        fee::text,
        wallet_address::text,
        id::text,
        CASE WHEN txid ~* '^(0x)?[0-9a-f]{64}$' THEN txid ELSE NULL END::text,
        NULL::text,
        'Historical fee stored with the trade; a saved transaction reference is not independently confirmed here.'::text,
        jsonb_build_object(
          'tradeId', id,
          'symbol', symbol,
          'side', side,
          'quantity', quantity::text,
          'price', price::text,
          'storedTransactionReference', NULLIF(txid, ''),
          'onChainVerified', false
        )
      FROM trades
      WHERE fee::numeric > 0

      UNION ALL

      SELECT
        ('withdrawal:' || id::text),
        'fund'::text,
        'withdrawal'::text,
        CASE
          WHEN lower(status) = 'completed'
            AND (txid ~* '^(0x)?[0-9a-f]{64}$' OR arc_txid ~* '^(0x)?[0-9a-f]{64}$')
            THEN 'completed_reference_recorded'
          WHEN lower(status) = 'completed' THEN 'completed_without_hash'
          ELSE lower(status)
        END,
        created_at,
        network::text,
        asset::text,
        amount::text,
        wallet_address::text,
        id::text,
        CASE
          WHEN txid ~* '^(0x)?[0-9a-f]{64}$' THEN txid
          WHEN arc_txid ~* '^(0x)?[0-9a-f]{64}$' THEN arc_txid
          ELSE NULL
        END::text,
        network::text,
        COALESCE(note, 'Withdrawal request record; transaction status is the application status.'),
        jsonb_build_object(
          'recipient', recipient,
          'fee', fee,
          'applicationStatus', status,
          'processedAt', processed_at,
          'arcTransactionReference', NULLIF(arc_txid, ''),
          'arcStatus', arc_status,
          'onChainVerified', false
        )
      FROM withdrawal_requests

      UNION ALL

      SELECT
        ('ledger-adjustment:' || id::text),
        'fund'::text,
        'internal_ledger_adjustment'::text,
        lower(action)::text,
        created_at,
        'internal_ledger'::text,
        asset::text,
        amount::text,
        wallet_address::text,
        NULLIF(admin_ref, '')::text,
        NULL::text,
        'Internal ledger'::text,
        COALESCE(note, 'Internal ledger adjustment; not an on-chain transfer.'),
        jsonb_build_object(
          'action', action,
          'adminReference', NULLIF(admin_ref, ''),
          'ledgerOnly', true
        )
      FROM mint_burn_log

      UNION ALL

      SELECT
        ('bsv-htlc-event:' || id::text),
        'fund'::text,
        'bsv_htlc_event'::text,
        lower(to_status)::text,
        created_at,
        'bsv_htlc'::text,
        pair::text,
        NULL::text,
        htlc_address::text,
        trade_id::text,
        CASE
          WHEN spend_txid ~* '^(0x)?[0-9a-f]{64}$' THEN spend_txid
          WHEN settlement_txid ~* '^(0x)?[0-9a-f]{64}$' THEN settlement_txid
          ELSE NULL
        END::text,
        'BSV'::text,
        'HTLC lifecycle event; this event row does not store the transferred amount.'::text,
        jsonb_build_object(
          'tradeId', trade_id,
          'fromStatus', from_status,
          'toStatus', to_status,
          'blockHeight', block_height,
          'htlcAddress', htlc_address,
          'settlementTransactionReference', settlement_txid,
          'spendTransactionReference', spend_txid
        )
      FROM htlc_events

      UNION ALL

      SELECT
        ('evm-htlc-session:' || id::text),
        'fund'::text,
        'evm_htlc_session'::text,
        lower(status)::text,
        updated_at,
        'evm_htlc'::text,
        (seller_asset || ' / ' || buyer_asset)::text,
        NULL::text,
        seller_address::text,
        trade_id::text,
        CASE
          WHEN reveal_buyer_txid ~* '^(0x)?[0-9a-f]{64}$' THEN reveal_buyer_txid
          WHEN reveal_seller_txid ~* '^(0x)?[0-9a-f]{64}$' THEN reveal_seller_txid
          WHEN buyer_lock_txid ~* '^(0x)?[0-9a-f]{64}$' THEN buyer_lock_txid
          WHEN seller_lock_txid ~* '^(0x)?[0-9a-f]{64}$' THEN seller_lock_txid
          ELSE NULL
        END::text,
        CASE chain_id
          WHEN 1 THEN 'Ethereum'
          WHEN 56 THEN 'BNB Chain'
          WHEN 137 THEN 'Polygon'
          WHEN 42161 THEN 'Arbitrum'
          WHEN 10 THEN 'Optimism'
          WHEN 8453 THEN 'Base'
          WHEN 43114 THEN 'Avalanche'
          WHEN 11155111 THEN 'Sepolia'
          ELSE 'EVM chain ' || chain_id::text
        END::text,
        'User-wallet contract settlement session; OrahDEX does not hold these locked assets.'::text,
        jsonb_build_object(
          'tradeId', trade_id,
          'chainId', chain_id,
          'contractAddress', contract_address,
          'sellerAddress', seller_address,
          'sellerAsset', seller_asset,
          'sellerAmount', seller_amount,
          'sellerToken', seller_token,
          'sellerLockTransactionReference', seller_lock_txid,
          'sellerRevealTransactionReference', reveal_seller_txid,
          'buyerAddress', buyer_address,
          'buyerAsset', buyer_asset,
          'buyerAmount', buyer_amount,
          'buyerToken', buyer_token,
          'buyerLockTransactionReference', buyer_lock_txid,
          'buyerRevealTransactionReference', reveal_buyer_txid,
          'expiresAt', expires_at,
          'custodiedByOrahDEX', false
        )
      FROM evm_htlc_sessions
    )
  `;

  try {
    // Keep the historical admin audit table available even on older installs.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS mint_burn_log (
        id SERIAL PRIMARY KEY,
        action VARCHAR(4) NOT NULL CHECK (action IN ('mint','burn')),
        asset VARCHAR(20) NOT NULL,
        amount NUMERIC(36,18) NOT NULL,
        wallet_address TEXT NOT NULL,
        note TEXT,
        admin_ref TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const conditions: string[] = [];
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (category !== "all") conditions.push(`category = ${bind(category === "fees" ? "fee" : "fund")}`);
    if (asset) conditions.push(`upper(asset) = upper(${bind(asset)})`);
    if (from) conditions.push(`occurred_at >= ${bind(`${from}T00:00:00.000Z`)}`);
    if (to) {
      const dayAfter = new Date(`${to}T00:00:00.000Z`);
      dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
      conditions.push(`occurred_at < ${bind(dayAfter.toISOString())}`);
    }
    if (search) conditions.push(`concat_ws(' ', id, category, type, status, source, asset, wallet_address, reference, tx_hash, network, note, details::text) ILIKE ${bind(`%${search}%`)}`);
    const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const offset = (page - 1) * limit;
    const rowValues = [...values, limit, offset];

    const [countResult, rowResult] = await Promise.all([
      pool.query<{ total: string }>(`${eventsSql} SELECT COUNT(*)::text AS total FROM finance_events ${whereSql}`, values),
      pool.query(
        `${eventsSql}
         SELECT id, category, type, status, occurred_at AS "occurredAt",
                source, asset, amount, wallet_address AS "walletAddress",
                reference, tx_hash AS "txHash", network, note, details
         FROM finance_events ${whereSql}
         ORDER BY occurred_at DESC, id DESC
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        rowValues,
      ),
    ]);
    const total = Number(countResult.rows[0]?.total ?? 0);
    res.json({
      rows: rowResult.rows,
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      note: "This view combines stored fee and fund records. Fee accruals, application statuses, and saved transaction hashes are not independently verified chain receipts. The app does not index every fee-recipient wallet or AMM contract transfer.",
    });
  } catch (err) {
    req.log.error({ err }, "admin: finance history query failed");
    res.status(500).json({ error: "Failed to load finance history" });
  }
});

// ── GET /admin/error-watcher ──────────────────────────────────────────────
// Returns the live state of every error-pattern the error watcher tracks:
// hit counts, remediation counts, circuit-breaker status, last outcome.

/* ── Coin metadata import ──────────────────────────────────────────────────── */
router.get("/coins-import/status", requireAdminToken, async (_req, res) => {
  try {
    const [{ getImporterStatus }, { getPaprikaStatus }] = await Promise.all([
      import("../lib/coinGeckoImporter.js"),
      import("../lib/coinPaprikaImporter.js"),
    ]);
    const cg = getImporterStatus();
    const cp = getPaprikaStatus();
    const [metaCount, withImage, detailed] = await Promise.all([
      pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM coin_metadata`).catch(() => ({ rows: [{ n: 0 }] })),
      pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM coin_metadata WHERE image_url IS NOT NULL`).catch(() => ({ rows: [{ n: 0 }] })),
      pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM coin_metadata WHERE details_fetched = true`).catch(() => ({ rows: [{ n: 0 }] })),
    ]);
    res.json({
      totalInDb:   metaCount.rows[0].n,
      withImage:   withImage.rows[0].n,
      withDetails: detailed.rows[0].n,
      coinGecko:   cg,
      coinPaprika: cp,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "Failed" });
  }
});

/* Trigger CoinPaprika bulk logo import (fast — single HTTP call, ~9 000 coins) */
router.post("/coins-import/paprika", requireAdminToken, async (_req, res) => {
  try {
    const { runCoinPaprikaImport, getPaprikaStatus, } = await import("../lib/coinPaprikaImporter.js");
    const { ensureCoinMetadataTable }                 = await import("../lib/coinGeckoImporter.js");
    const { clearCoinsCache }                         = await import("../routes/dex.js");
    const st = getPaprikaStatus();
    if (st.running) {
      res.status(409).json({ error: "CoinPaprika import already running", status: st });
      return;
    }
    await ensureCoinMetadataTable();
    runCoinPaprikaImport()
      .then(r => { clearCoinsCache(); logger.info(r, "coinMeta: admin CoinPaprika import done"); })
      .catch(e => logger.warn({ err: e }, "coinMeta: admin CoinPaprika import failed"));
    res.json({ started: true, source: "coinpaprika" });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "Failed to start CoinPaprika import" });
  }
});

/* Trigger CoinGecko detail import (slower — rate-limited) */
router.post("/coins-import", requireAdminToken, async (req, res) => {
  try {
    const { runCoinGeckoImport, ensureCoinMetadataTable, getImporterStatus } = await import("../lib/coinGeckoImporter.js");
    const { clearCoinsCache } = await import("../routes/dex.js");
    const st = getImporterStatus();
    if (st.running) {
      res.status(409).json({ error: "CoinGecko import already running", status: st });
      return;
    }
    const maxBulkPages   = Math.min(40, Math.max(1, parseInt(req.body?.maxBulkPages   ?? "8",  10) || 8));
    const maxDetailCoins = Math.min(2000, Math.max(0, parseInt(req.body?.maxDetailCoins ?? "100", 10) || 100));
    await ensureCoinMetadataTable();
    runCoinGeckoImport({ maxBulkPages, maxDetailCoins })
      .then(r => { clearCoinsCache(); logger.info(r, "coinMeta: admin CoinGecko import complete"); })
      .catch(e => logger.warn({ err: e }, "coinMeta: admin CoinGecko import failed"));
    res.json({ started: true, maxBulkPages, maxDetailCoins });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "Failed to start import" });
  }
});

router.get("/error-watcher", requireAdminToken, (_req, res) => {
  try {
    res.json({
      summary:  getWatcherSummary(),
      patterns: getWatcherState(),
    });
  } catch (err: any) {
    logger.warn({ err }, "GET /admin/error-watcher error");
    res.status(500).json({ error: "Failed to retrieve error watcher state" });
  }
});

export default router;

