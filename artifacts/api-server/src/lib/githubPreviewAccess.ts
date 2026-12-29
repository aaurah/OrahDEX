import cors from "cors";
import type { RequestHandler } from "express";

export const GITHUB_PREVIEW_ORIGIN = "https://aaurah.github.io";
const publicPaths = new Set([
  "/api/health", "/api/healthz", "/api/bsv-status",
  "/api/markets", "/api/markets/count", "/api/markets/search", "/api/markets/catalog",
  "/api/prices", "/api/prices-full", "/api/trading/readiness", "/api/order-engine/status",
  "/api/letsexchange/pairs/count", "/api/letsexchange/pairs",
  "/api/letsexchange/currencies", "/api/letsexchange/usd-prices",
  "/api/simpleswap/pairs", "/api/simpleswap/currencies",
  "/api/dex/prices",
  "/api/coins/all-sources",
]);
const marketPath = /^\/api\/markets\/[^/]+(?:\/(?:ticker|history|candles|orderbook|trades))?$/;
const tokenLogoPath = /^\/api\/tokens\/logo\/[^/]+$/;

export function isGithubPreviewRead(path: string, method: string | undefined): boolean {
  return (method === "GET" || method === "HEAD")
    && (publicPaths.has(path) || marketPath.test(path) || tokenLogoPath.test(path));
}

const previewCors = cors({
  origin: GITHUB_PREVIEW_ORIGIN,
  methods: ["GET", "HEAD", "OPTIONS"],
  credentials: false,
  allowedHeaders: ["Content-Type"],
  exposedHeaders: ["X-Candle-Source", "X-Total-Count", "X-Limit", "X-Offset"],
});

/** Shared GitHub Pages origin: expose only public discovery, never sessions,
 * account reads or trading writes. Do not use a wildcard or credentialed CORS.
 */
export const githubPreviewAccess: RequestHandler = (req, res, next) => {
  if (req.headers.origin !== GITHUB_PREVIEW_ORIGIN) return next();
  res.vary("Origin");
  const method = req.method === "OPTIONS"
    ? req.get("access-control-request-method") : req.method;
  const hasAuthorization = [
    "authorization", "x-api-key", "x-admin-token",
    "x-wallet-auth-challenge", "x-wallet-auth-signature",
  ].some(header => req.headers[header] !== undefined);
  if (hasAuthorization || !isGithubPreviewRead(req.path, method)) {
    res.status(403).json({ error: "GitHub preview permits public market and status reads only" });
    return;
  }
  return previewCors(req, res, next);
};
