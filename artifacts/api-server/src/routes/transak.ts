import { Router, type Request, type Response } from "express";
import crypto from "node:crypto";
import { isIP } from "node:net";
import { rateLimit } from "express-rate-limit";
import { pool } from "@workspace/db";
import { decryptPlatformSecret, encryptPlatformSecret } from "../lib/platformSecrets.js";
import {
  buildTransakWidgetParams,
  getTransakApiHosts,
  isValidTransakWidgetUrl,
  normalizeTransakEnvironment,
  validateTransakPurchase,
} from "../lib/transakCheckout.mjs";

const router = Router();
const CACHE_KEY = "transak_partner_access_token_cache";
const ACCESS_TOKEN_TTL_MS = 6 * 24 * 60 * 60 * 1000;

type TransakSettings = {
  apiKey: string;
  apiSecret: string;
  environment: "STAGING" | "PRODUCTION";
  referrerDomain: string;
};

type TokenCache = {
  token: string;
  expiresAt: number;
  environment: string;
  credentialFingerprint: string;
};

let tokenRefreshInFlight: Promise<string> | null = null;

async function readSettings(): Promise<TransakSettings> {
  const { rows } = await pool.query<{ key: string; value: string }>(
    "SELECT key, value FROM platform_settings WHERE key = ANY($1)",
    [["transak_api_key", "transak_api_secret", "transak_environment", "transak_referrer_domain"]],
  );
  const values = new Map(rows.map(row => [row.key, row.value]));
  return {
    apiKey: decryptPlatformSecret("transak_api_key", values.get("transak_api_key") ?? "").trim(),
    apiSecret: decryptPlatformSecret("transak_api_secret", values.get("transak_api_secret") ?? "").trim(),
    environment: normalizeTransakEnvironment(values.get("transak_environment")?.trim()),
    referrerDomain: (values.get("transak_referrer_domain") ?? "orahdex.com").trim().toLowerCase(),
  };
}

function normalizeDomain(value: string): string | null {
  try {
    const candidate = value.includes("://") ? value : `https://${value}`;
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function getRequestOriginHost(req: Request): string | null {
  const origin = req.get("origin");
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:" ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function readTokenCache(): Promise<TokenCache | null> {
  const { rows } = await pool.query<{ value: string }>(
    "SELECT value FROM platform_settings WHERE key = $1",
    [CACHE_KEY],
  );
  if (!rows[0]) return null;
  try {
    // Envelope-encrypted at rest; legacy plaintext JSON is migrated on read.
    return JSON.parse(decryptPlatformSecret(CACHE_KEY, rows[0].value)) as TokenCache;
  } catch {
    return null;
  }
}

async function saveTokenCache(cache: TokenCache): Promise<void> {
  await pool.query(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [CACHE_KEY, encryptPlatformSecret(CACHE_KEY, JSON.stringify(cache))],
  );
}

async function getPartnerAccessToken(settings: TransakSettings): Promise<string> {
  const credentialFingerprint = crypto
    .createHash("sha256")
    .update(`${settings.environment}\0${settings.apiKey}\0${settings.apiSecret}`)
    .digest("hex");
  const cached = await readTokenCache();
  if (
    cached?.token &&
    cached.expiresAt > Date.now() &&
    cached.environment === settings.environment &&
    cached.credentialFingerprint === credentialFingerprint
  ) {
    return cached.token;
  }

  if (tokenRefreshInFlight) return tokenRefreshInFlight;
  tokenRefreshInFlight = (async () => {
    const hosts = getTransakApiHosts(settings.environment);
    const response = await fetch(hosts.token, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": settings.apiKey,
        "api-secret": settings.apiSecret,
      },
      body: JSON.stringify({ apiKey: settings.apiKey }),
      signal: AbortSignal.timeout(12_000),
    });
    const payload = await response.json().catch(() => null) as
      | { data?: { accessToken?: string }; accessToken?: string }
      | null;
    const token = payload?.data?.accessToken ?? payload?.accessToken;
    if (!response.ok || typeof token !== "string" || !token) {
      throw new Error("Transak access could not be verified. Check the saved API key, secret, and environment.");
    }
    await saveTokenCache({
      token,
      expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS,
      environment: settings.environment,
      credentialFingerprint,
    });
    return token;
  })();

  try {
    return await tokenRefreshInFlight;
  } finally {
    tokenRefreshInFlight = null;
  }
}

function renderCheckoutError(res: Response, status: number, message: string): void {
  const escapedMessage = message.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);
  res.status(status).type("html").send(`<!doctype html>
    <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Transak checkout unavailable</title>
    <style>
      body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090d14;color:#e5e7eb;font:16px system-ui,sans-serif}
      main{max-width:440px;margin:24px;padding:28px;border:1px solid #283244;border-radius:20px;background:#111827}
      h1{font-size:20px;margin:0 0 12px}p{color:#aab4c4;line-height:1.55}a{color:#7dd3fc}
    </style></head><body><main><h1>Transak checkout is unavailable</h1><p>${escapedMessage}</p><p><a href="/">Return to OrahDEX</a></p></main></body></html>`);
}

router.post("/transak/config", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const settings = await readSettings();
    const originHost = getRequestOriginHost(req);
    const configuredDomain = normalizeDomain(settings.referrerDomain);
    const hasCredentials = Boolean(settings.apiKey && settings.apiSecret);
    const domainMatches = Boolean(originHost && configuredDomain && originHost === configuredDomain);
    res.json({
      configured: hasCredentials,
      environment: settings.environment,
      referrerDomain: configuredDomain,
      domainMatches,
    });
  } catch {
    res.status(503).json({
      configured: false,
      environment: "STAGING",
      referrerDomain: null,
      domainMatches: false,
      error: "Transak setup could not be checked. Try again shortly.",
    });
  }
});

const widgetSessionLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler: (_req, res) => renderCheckoutError(res, 429, "Too many checkout attempts. Wait a minute and try again."),
});

router.post("/transak/widget-session", widgetSessionLimiter, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const validation = validateTransakPurchase(req.body);
  if (!validation.ok) {
    renderCheckoutError(res, 400, validation.error);
    return;
  }

  try {
    const settings = await readSettings();
    if (!settings.apiKey || !settings.apiSecret) {
      renderCheckoutError(res, 503, "Transak is not configured yet. Ask an OrahDEX administrator to add the Transak API key and secret in Admin → Integrations.");
      return;
    }

    const referrerDomain = normalizeDomain(settings.referrerDomain);
    const originHost = getRequestOriginHost(req);
    if (!referrerDomain || !originHost || originHost !== referrerDomain) {
      renderCheckoutError(res, 403, "This site address is not the approved Transak domain. Ask an OrahDEX administrator to match the Transak domain setting to this site.");
      return;
    }

    const userIp = req.ip;
    if (!userIp || !isIP(userIp)) {
      renderCheckoutError(res, 400, "Transak could not verify your connection address. Reload OrahDEX and try again.");
      return;
    }

    const token = await getPartnerAccessToken(settings);
    const hosts = getTransakApiHosts(settings.environment);
    const response = await fetch(hosts.widget, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": settings.apiKey,
        "access-token": token,
        "x-user-ip": userIp,
      },
      body: JSON.stringify({
        widgetParams: buildTransakWidgetParams(validation.value, {
          apiKey: settings.apiKey,
          environment: settings.environment,
          referrerDomain,
        }),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const payload = await response.json().catch(() => null) as
      | { data?: { widgetUrl?: string }; widgetUrl?: string }
      | null;
    const widgetUrl = payload?.data?.widgetUrl ?? payload?.widgetUrl;
    if (!response.ok || typeof widgetUrl !== "string" || !isValidTransakWidgetUrl(widgetUrl)) {
      renderCheckoutError(res, 502, "Transak did not create a valid checkout session. Check that the selected asset, fiat, payment method, and approved domain are enabled for this account.");
      return;
    }

    res.redirect(303, widgetUrl);
  } catch {
    renderCheckoutError(res, 502, "Transak could not create a checkout session. Check the saved credentials and environment, then try again.");
  }
});

export default router;
