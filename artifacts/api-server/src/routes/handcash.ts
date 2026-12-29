import { Router } from "express";
import rateLimit from "express-rate-limit";
import { createHash } from "node:crypto";
import { logger } from "../lib/logger.js";
import {
  isAllowedHandCashAuthUrl,
  isValidHandCashAuthToken,
  normalizeHandCashHandle,
  sanitizeHandCashBalances,
  sanitizeHandCashProfile,
  sanitizeHandCashResolve,
} from "../lib/handcashValidation.js";
import { getHandCashCredentials } from "../lib/handcashCredentials.js";
import { handCashConnectionError, handCashPermissionMissingError, handCashPermissionsIncludeProfile } from "../lib/handcashConnectionError.js";
import { rejectUnverifiedMoneyPath } from "../lib/unverifiedMoneyPaths.mjs";

const router = Router();

let sdkInstance: any        = null;
let sdkInstanceKey          = "";
let sdkImportFailedAt       = 0;
/** HC-R06: a transient SDK import failure must not latch forever. */
const SDK_IMPORT_RETRY_MS = 60_000;

/** HC-R03: these routes are unauthenticated provider proxies; bound them. */
const handCashAuthUrlLimiter = rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false,
});
const handCashAccountLimiter = rateLimit({
  windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false,
});
const handCashResolveLimiter = rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false,
});

async function getSDK(): Promise<any> {
  /* Credentials come from the environment first, then the admin panel, and are
     read at call time rather than module load. The "not configured" case is
     never cached: a process that answered 503 once must not stay broken after
     the operator saves the values. */
  const { appId, appSecret } = await getHandCashCredentials();
  if (!appId || !appSecret) {
    logger.warn("HandCash: app ID / secret not configured (admin panel or environment)");
    return null;
  }
  if (sdkImportFailedAt && Date.now() - sdkImportFailedAt < SDK_IMPORT_RETRY_MS) return null;
  // Key the cached client on a hash of the credentials so a rotated app
  // ID or secret is never served from a stale instance, without keeping
  // the secret itself in a long-lived module string (HC-R06).
  const key = createHash("sha256").update(`${appId}:${appSecret}`).digest("hex");
  if (sdkInstance && sdkInstanceKey === key) return sdkInstance;
  try {
    const { getInstance } = await import("@handcash/sdk");
    sdkInstance    = getInstance({ appId, appSecret });
    sdkInstanceKey = key;
    sdkImportFailedAt = 0;
    return sdkInstance;
  } catch (err) {
    sdkImportFailedAt = Date.now();
    logger.warn({ err }, "HandCash SDK import failed — is @handcash/sdk installed?");
    return null;
  }
}

/* Which credential is missing, so an operator sees the exact field instead of a
   generic "not configured". */
async function missingHandCashCredentials(): Promise<string[]> {
  const { appId, appSecret } = await getHandCashCredentials();
  const missing: string[] = [];
  if (!appId)     missing.push("the HandCash App ID");
  if (!appSecret) missing.push("the HandCash App Secret");
  return missing;
}

/* 503 body for an unusable HandCash client. It names what is missing and both
   ways to fix it: the admin panel applies immediately, while environment
   secrets are only read at process start. */
async function sendHandCashUnavailable(res: any) {
  const { appId, appSecret, diagnostic } = await getHandCashCredentials();
  if (diagnostic?.mixedPairPrevented) {
    return void res.status(503).json({
      code: "HANDCASH_CREDENTIAL_PAIR_INCOMPLETE",
      error: "HandCash is not configured: the App ID and App Secret are split across the server environment and Admin \u2192 Integrations, so no complete credential pair exists. Set both values from the same HandCash app in one place only.",
    });
  }
  if (appId && appSecret) {
    return void res.status(503).json({
      error:
        "HandCash SDK failed to load on this server (@handcash/sdk import error); the app ID and secret are set.",
    });
  }
  const missing = await missingHandCashCredentials();
  const names = missing.join(" and ");
  return void res.status(503).json({
    error:
      `HandCash is not configured: ${names} ${missing.length > 1 ? "are" : "is"} missing. ` +
      `Set ${missing.length > 1 ? "them" : "it"} in Admin → Integrations, which applies immediately, ` +
      "or in the server environment (HANDCASH_APP_ID / HANDCASH_APP_SECRET), which needs an API restart.",
  });
}

// ─── GET /api/handcash/auth-url ───────────────────────────────────────────────
// Returns the HandCash OAuth redirect URL for this app.
router.get("/handcash/auth-url", handCashAuthUrlLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    // HC-01 (Copilot PR190): the browser supplies an unpredictable
    // single-use OAuth state; it is forwarded to HandCash so the
    // callback can be bound to this exact connect attempt. A missing
    // or malformed state fails closed — no unbound auth URL is issued.
    const state = typeof req.query.state === "string" ? req.query.state : "";
    if (!/^[A-Za-z0-9_-]{43,64}$/.test(state)) {
      return void res.status(400).json({ error: "A valid HandCash connection state is required." });
    }
    const sdk = await getSDK();
    if (!sdk) return sendHandCashUnavailable(res);
    const url = sdk.getRedirectionUrl({ state });
    if (!isAllowedHandCashAuthUrl(url)) {
      logger.warn("HandCash auth-url returned an unexpected redirect host");
      return void res.status(502).json({ error: "HandCash returned an unexpected authorization URL." });
    }
    res.json({ url });
  } catch {
    logger.warn("HandCash auth-url error");
    res.status(502).json({ error: "Failed to get HandCash authorization URL." });
  }
});

// ─── GET /api/handcash/profile?authToken=... ─────────────────────────────────
// Returns the connected user's profile (handle, displayName, avatarUrl).
router.route("/handcash/profile").all(handCashAccountLimiter, async (req, res, next) => {
  // HC-R01: auth tokens are POST-body only; a query-string token leaks
  // into access logs, proxies and browser history.
  if (req.method !== "POST") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Allow", "POST");
    return void res.status(405).json({ error: "Use POST with the authToken in the request body." });
  }
  res.setHeader("Cache-Control", "no-store");
  const authToken = req.body?.authToken;
  if (!isValidHandCashAuthToken(authToken)) {
    return void res.status(400).json({ error: "authToken required" });
  }
  let upstreamStatus: number | undefined;
  try {
    const sdk = await getSDK();
    if (!sdk) return sendHandCashUnavailable(res);
    const { Connect } = await import("@handcash/sdk");
    const client  = sdk.getAccountClient(authToken);
    // Capture only the HTTP status, never request URLs, headers or provider bodies.
    // The SDK otherwise throws the body alone, discarding the response status.
    client.interceptors.response.use((response: Response) => {
      upstreamStatus = response.status;
      return response;
    });
    const timedFetch: typeof fetch = (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(15_000) });
    client.setConfig({ fetch: timedFetch });
    const result  = await Connect.getCurrentUserProfile({ client, throwOnError: true });
    const profile = sanitizeHandCashProfile((result as any)?.data?.publicProfile);
    if (!profile) throw new Error("Invalid HandCash profile");
    res.json(profile);
  } catch {
    // 401/403 alone cannot separate bad credentials from a missing
    // USER_PUBLIC_PROFILE grant. A successful signed getPermissions call
    // proves credentials/auth were accepted (docs.handcash.io v3 Connect).
    if (upstreamStatus === 401 || upstreamStatus === 403) {
      try {
        const sdk = await getSDK();
        if (sdk) {
          const { Connect } = await import("@handcash/sdk");
          const client = sdk.getAccountClient(authToken);
          const timedFetch: typeof fetch = (input, init) =>
            fetch(input, { ...init, signal: AbortSignal.timeout(15_000) });
          client.setConfig?.({ fetch: timedFetch });
          const permissions = await Connect.getPermissions({ client, throwOnError: true });
          if (handCashPermissionsIncludeProfile(permissions) === false) {
            const denied = handCashPermissionMissingError();
            logger.warn({ code: denied.code, upstreamStatus }, "HandCash profile permission missing");
            return void res.status(denied.status).json({ code: denied.code, error: denied.error });
          }
        }
      } catch { /* fall through to the credential/auth diagnostic */ }
    }
    const diagnostic = handCashConnectionError(upstreamStatus);
    logger.warn({ code: diagnostic.code, upstreamStatus }, "HandCash profile connection failed");
    res.status(diagnostic.status).json({ code: diagnostic.code, error: diagnostic.error });
  }
});

// ─── GET /api/handcash/balance?authToken=... ─────────────────────────────────
// Returns the user's spendable BSV balance.
router.route("/handcash/balance").all(handCashAccountLimiter, async (req, res, next) => {
  if (req.method !== "POST") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Allow", "POST");
    return void res.status(405).json({ error: "Use POST with the authToken in the request body." });
  }
  res.setHeader("Cache-Control", "no-store");
  const authToken = req.body?.authToken;
  if (!isValidHandCashAuthToken(authToken)) {
    return void res.status(400).json({ error: "authToken required" });
  }
  let upstreamStatus: number | undefined;
  try {
    const sdk = await getSDK();
    if (!sdk) return sendHandCashUnavailable(res);
    const { Connect } = await import("@handcash/sdk");
    const client  = sdk.getAccountClient(authToken);
    client.interceptors.response.use((response: Response) => {
      upstreamStatus = response.status;
      return response;
    });
    const timedFetch: typeof fetch = (input, init) =>
      fetch(input, { ...init, signal: AbortSignal.timeout(15_000) });
    client.setConfig({ fetch: timedFetch });
    const result  = await Connect.getSpendableBalances({ client, throwOnError: true });
    const balance = sanitizeHandCashBalances((result as any)?.data?.items);
    if (!balance) throw new Error("BSV spendable balance unavailable");
    res.json(balance);
  } catch {
    // HC-R04: same sanitized status mapping as profile; a rejected or
    // rate-limited token is not a generic 400, and raw provider items
    // never pass through.
    const diagnostic = handCashConnectionError(upstreamStatus);
    logger.warn({ code: diagnostic.code, upstreamStatus }, "HandCash balance request failed");
    res.status(diagnostic.status).json({
      code: diagnostic.code,
      error: "Could not read HandCash spendable BSV balance. Check balance permissions in HandCash.",
    });
  }
});

// ─── POST /api/handcash/pay ───────────────────────────────────────────────────
// Send BSV from the connected HandCash wallet to any handle or BSV address.
// Body: { authToken, destination, amount, currencyCode? }
router.post("/handcash/pay", async (req, res) => {
  // F-03: hard-disabled before token use / provider call.
  if (rejectUnverifiedMoneyPath(res, "handcash-pay")) return;
  const { authToken, destination, amount, currencyCode = "BSV" } = req.body ?? {};
  if (!authToken || !destination || !amount) {
    return void res.status(400).json({ error: "authToken, destination, and amount are required" });
  }
  const parsedAmt = parseFloat(amount);
  if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
    return void res.status(400).json({ error: "amount must be a positive number" });
  }
  try {
    const sdk = await getSDK();
    if (!sdk) return sendHandCashUnavailable(res);
    const { Connect } = await import("@handcash/sdk");
    const client = sdk.getAccountClient(authToken);
    const result = await Connect.pay({
      client,
      body: {
        instrumentCurrencyCode:     "BSV",
        denominationCurrencyCode:   currencyCode,
        receivers: [{ sendAmount: parsedAmt, destination }],
      },
    } as any);
    const txid = (result as any)?.data?.transactionId ?? "submitted";
    res.json({ txid, status: "success" });
  } catch (err: any) {
    logger.error({ err }, "HandCash pay error");
    res.status(400).json({ error: err?.message ?? "Payment failed" });
  }
});

// ─── GET /api/handcash/resolve-handle?handle=... ─────────────────────────────
// Resolve a $handle to its public BSV address (no auth required).
router.get("/handcash/resolve-handle", handCashResolveLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const raw = normalizeHandCashHandle(req.query.handle);
  if (!raw) {
    return void res.status(400).json({ error: "A valid HandCash handle is required" });
  }
  try {
    const apiRes = await fetch(
      `https://api.handcash.io/api/users/public-data?alias=${encodeURIComponent(raw)}`,
      { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(6_000), redirect: "error" },
    );
    if (!apiRes.ok) {
      // HC-R05: only a provider 404 means "not found"; rate limits and
      // provider outages must not masquerade as a missing handle.
      if (apiRes.status === 404) {
        return void res.status(404).json({ error: `Handle $${raw} not found` });
      }
      const diagnostic = handCashConnectionError(apiRes.status);
      return void res.status(diagnostic.status).json({ code: diagnostic.code, error: diagnostic.error });
    }
    const data: any = await apiRes.json().catch(() => null);
    const resolved = sanitizeHandCashResolve(raw, data?.publicProfile);
    if (!resolved) {
      return void res.status(502).json({
        code: "HANDCASH_PROFILE_INVALID",
        error: "HandCash returned an unexpected public profile for that handle.",
      });
    }
    res.json(resolved);
  } catch {
    logger.warn("HandCash resolve-handle error");
    res.status(502).json({
      code: "HANDCASH_CONNECTION_FAILED",
      error: "The server could not resolve that HandCash handle. Please try again shortly.",
    });
  }
});

export default router;
