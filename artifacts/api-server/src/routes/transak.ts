import { Router, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { executionSurfaceUnavailable } from "../lib/executionSurfacePolicy.mjs";

const router = Router();

function renderCheckoutUnavailable(res: Response): void {
  const { error } = executionSurfaceUnavailable("thirdPartyFiatOnramps");
  const message = error.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);

  res.status(503).type("html").send(`<!doctype html>
    <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Fiat checkout unavailable</title>
    <style>
      body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090d14;color:#e5e7eb;font:16px system-ui,sans-serif}
      main{max-width:440px;margin:24px;padding:28px;border:1px solid #283244;border-radius:20px;background:#111827}
      h1{font-size:20px;margin:0 0 12px}p{color:#aab4c4;line-height:1.55}
    </style></head><body><main><h1>Fiat checkout is unavailable</h1><p>${message}</p></main></body></html>`);
}

const widgetSessionLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler: (_req, res) => renderCheckoutUnavailable(res),
});

router.post("/transak/config", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { error } = executionSurfaceUnavailable("thirdPartyFiatOnramps");
  res.status(503).json({
    configured: false,
    available: false,
    error,
    environment: "STAGING",
    referrerDomain: null,
    domainMatches: false,
  });
});

router.post("/transak/widget-session", widgetSessionLimiter, (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  renderCheckoutUnavailable(res);
});

export default router;
