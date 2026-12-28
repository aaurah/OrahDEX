import { Router } from "express";
import { logger } from "../lib/logger.js";
import { getHandCashCredentials } from "../lib/handcashCredentials.js";
import { handCashConnectionError, handCashPermissionMissingError, handCashPermissionsIncludeProfile } from "../lib/handcashConnectionError.js";
import { rejectUnverifiedMoneyPath } from "../lib/unverifiedMoneyPaths.mjs";

const router = Router();

let sdkInstance: any        = null;
let sdkInstanceKey          = "";
let sdkImportFailed         = false;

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
  if (sdkImportFailed) return null;
  // Key the cached client on the credentials so a rotated app ID or secret is
  // never served from a stale instance when a supervisor injects a new env into
  // the running process.
  const key = `${appId}:${appSecret}`;
  if (sdkInstance && sdkInstanceKey === key) return sdkInstance;
  try {
    const { getInstance } = await import("@handcash/sdk");
    sdkInstance    = getInstance({ appId, appSecret });
    sdkInstanceKey = key;
    return sdkInstance;
  } catch (err) {
    sdkImportFailed = true;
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
router.get("/handcash/auth-url", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const sdk = await getSDK();
    if (!sdk) return sendHandCashUnavailable(res);
    const url = sdk.getRedirectionUrl();
    res.json({ url });
  } catch (err: any) {
    logger.error({ err }, "HandCash auth-url error");
    res.status(500).json({ error: err?.message ?? "Failed to get auth URL" });
  }
});

// ─── GET /api/handcash/profile?authToken=... ─────────────────────────────────
// Returns the connected user's profile (handle, displayName, avatarUrl).
router.route("/handcash/profile").all(async (req, res, next) => {
  if (req.method !== "GET" && req.method !== "POST") return next();
  res.setHeader("Cache-Control", "no-store");
  const authToken = req.method === "POST" ? req.body?.authToken : req.query.authToken;
  if (!authToken || typeof authToken !== "string") {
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
    const pub     = (result as any)?.data?.publicProfile;
    if (!pub || typeof pub.handle !== "string" || !pub.handle.trim()) {
      throw new Error("Invalid HandCash profile");
    }
    res.json({
      handle:      pub.handle      ?? "",
      displayName: pub.displayName ?? pub.handle ?? "",
      avatarUrl:   pub.avatarUrl   ?? null,
      paymail:     pub.paymail ?? `${pub.handle}@handcash.io`,
    });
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
router.route("/handcash/balance").all(async (req, res, next) => {
  if (req.method !== "GET" && req.method !== "POST") return next();
  res.setHeader("Cache-Control", "no-store");
  const authToken = req.method === "POST" ? req.body?.authToken : req.query.authToken;
  if (!authToken || typeof authToken !== "string") {
    return void res.status(400).json({ error: "authToken required" });
  }
  try {
    const sdk = await getSDK();
    if (!sdk) return sendHandCashUnavailable(res);
    const { Connect } = await import("@handcash/sdk");
    const client  = sdk.getAccountClient(authToken);
    const result  = await Connect.getSpendableBalances({ client, throwOnError: true });
    const items   = (result as any)?.data?.items;
    if (!Array.isArray(items)) throw new Error("Invalid HandCash balances");
    const bsvItem = items.find((i: any) => i.currencyCode === "BSV");
    const bsv = bsvItem?.spendableBalance;
    if (typeof bsv !== "number" || !Number.isFinite(bsv) || bsv < 0) {
      throw new Error("BSV spendable balance unavailable");
    }
    res.json({ bsv, items });
  } catch {
    logger.warn("HandCash balance request failed");
    res.status(400).json({ error: "Could not read HandCash spendable BSV balance. Check balance permissions in HandCash." });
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
router.get("/handcash/resolve-handle", async (req, res) => {
  const { handle } = req.query;
  if (!handle || typeof handle !== "string") {
    return void res.status(400).json({ error: "handle required" });
  }
  const raw = handle.trim().replace(/^\$/, "");
  try {
    const apiRes = await fetch(
      `https://api.handcash.io/api/users/public-data?alias=${encodeURIComponent(raw)}`,
      { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(6_000) },
    );
    if (!apiRes.ok) {
      return void res.status(404).json({ error: `Handle $${raw} not found` });
    }
    const data: any    = await apiRes.json();
    const pub          = data?.publicProfile ?? {};
    res.json({
      handle:      raw,
      address:     pub.receivingAddress ?? null,
      paymail:     pub.paymail          ?? `${raw}@handcash.io`,
      avatarUrl:   pub.avatarUrl        ?? null,
      displayName: pub.displayName      ?? raw,
    });
  } catch (err: any) {
    logger.error({ err }, "HandCash resolve-handle error");
    res.status(500).json({ error: err?.message ?? "Resolution failed" });
  }
});

export default router;
