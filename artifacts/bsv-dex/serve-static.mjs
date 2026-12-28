import http from "http";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { resolveStaticPath } from "./static-path.mjs";
// Bare Replit publish-healthcheck roots: liveness-only 200 "starting,
// ready:false" while the API boots; readiness/trading stay 503. Inlined
// (not imported) because this file is also run standalone; keep in sync
// with artifacts/api-server/src/lib/healthProbe.mjs.
const PROBE_ROOT_PATHS = new Set(["/", "/api", "/api/", "/v1", "/v1/", "/docs", "/docs/", "/rpc", "/rpc/"]);
const probePathname = url => String(url ?? "/").split("?")[0] || "/";
const isProbeRoot = (method, url) =>
  (method === "GET" || method === "HEAD") && PROBE_ROOT_PATHS.has(probePathname(url));
const isReadinessPath = url => ["/ready", "/api/ping", "/api/health", "/api/healthz", "/v1/health", "/v1/healthz", "/health", "/healthz"].includes(probePathname(url));
const startingBody = () => JSON.stringify({ ok: false, status: "starting", ready: false });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "dist", "public");
const PORT = Number(process.env.PORT ?? 3000);
const API_PORT = Number(process.env.API_PORT ?? 8080);
const SECURITY_HEADERS = JSON.parse(fs.readFileSync(path.join(__dirname, "security-headers.json"), "utf8"));
let apiReady = typeof process.send !== "function";
process.on("message", message => {
  if (message?.type === "api-readiness" && typeof message.ready === "boolean") apiReady = message.ready;
});
process.on("disconnect", () => { apiReady = false; });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js":   "application/javascript",
  ".mjs":  "application/javascript",
  ".css":  "text/css",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".ico":  "image/x-icon",
  ".json": "application/json",
  ".woff2":"font/woff2",
  ".woff": "font/woff",
  ".ttf":  "font/ttf",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
};

const COMPRESSIBLE = new Set([
  "text/html; charset=utf-8",
  "application/javascript",
  "text/css",
  "image/svg+xml",
  "application/json",
  "font/woff",
  "font/ttf",
]);

function acceptsGzip(req) {
  return /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
}

function etag(buf) {
  return `"${crypto.createHash("sha256").update(buf).digest("hex")}"`;
}

function proxyToApi(req, res) {
  if (!apiReady) {
    // Bare probe roots are liveness only (200 "starting, ready:false");
    // readiness and every real API/trading route stay 503, never masked.
    if (isProbeRoot(req.method, req.url)) {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY_HEADERS });
      res.end(startingBody());
      return;
    }
    res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "5", ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: "API is recovering. No new transaction should be started.", code: "API_NOT_READY" }));
    return;
  }
  const options = {
    hostname: "127.0.0.1",
    port:     API_PORT,
    path:     req.url,
    method:   req.method,
    headers:  { ...req.headers, host: `localhost:${API_PORT}` },
  };

  const proxyStartedAt = Date.now();
  const proxyReq = http.request(options, (proxyRes) => {
    const ttfbMs = Date.now() - proxyStartedAt;
    const upstreamTiming = proxyRes.headers["server-timing"];
    const serverTiming = `${upstreamTiming ? `${upstreamTiming}, ` : ""}proxy_ttfb;dur=${ttfbMs}`;
    res.once("finish", () => {
      const totalMs = Date.now() - proxyStartedAt;
      if (req.method !== "GET" && totalMs >= 2000) {
        console.warn(JSON.stringify({ msg: "Slow non-GET request (proxy stage)", method: req.method, path: (req.url ?? "").split("?")[0], statusCode: proxyRes.statusCode, proxyTtfbMs: ttfbMs, totalMs }));
      }
    });
    res.writeHead(proxyRes.statusCode, { ...proxyRes.headers, "Server-Timing": serverTiming, ...SECURITY_HEADERS });
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      if (isProbeRoot(req.method, req.url)) {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY_HEADERS });
        res.end(startingBody());
      } else if (isReadinessPath(req.url)) {
        res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY_HEADERS });
        res.end(JSON.stringify({ status: "starting", apiReady: false }));
      } else {
        console.error("API proxy error:", err.message);
        res.writeHead(502, { "Content-Type": "application/json", ...SECURITY_HEADERS });
        res.end(JSON.stringify({ error: "API unavailable", detail: err.message }));
      }
    }
  });
  proxyReq.setTimeout(35_000, () => {
    proxyReq.destroy();
    if (!res.headersSent) {
      res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY_HEADERS });
      res.end(JSON.stringify({ error: "API response timed out. Keep any submitted transaction hash.", code: "API_TIMEOUT" }));
    } else res.destroy();
  });
  req.on("aborted", () => proxyReq.destroy());
  res.on("close", () => { if (!res.writableEnded) proxyReq.destroy(); });

  req.pipe(proxyReq, { end: true });
}

const START_TIME = Date.now();

const server = http.createServer((req, res) => {
  const urlPath = req.url.split("?")[0];
  const isAndroidAssociation = urlPath === "/.well-known/assetlinks.json";

  if (urlPath === "/healthz" || urlPath === "/health") {
    res.writeHead(200, { "Content-Type": "application/json", ...SECURITY_HEADERS });
    res.end(JSON.stringify({ status: apiReady ? "ok" : "degraded", apiReady, uptime: Math.floor((Date.now() - START_TIME) / 1000) }));
    return;
  }
  if (urlPath === "/nft" || urlPath.startsWith("/nft/")) {
    res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...SECURITY_HEADERS });
    res.end(req.method === "HEAD" ? undefined : "NFT surface removed");
    return;
  }
  if (urlPath === "/ready") {
    res.writeHead(apiReady ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY_HEADERS });
    res.end(JSON.stringify({ ready: apiReady }));
    return;
  }

  if (
    urlPath.startsWith("/api") ||
    urlPath.startsWith("/v1") ||
    urlPath.startsWith("/docs") ||
    urlPath.startsWith("/rpc")
  ) {
    proxyToApi(req, res);
    return;
  }

  let filePath = resolveStaticPath(ROOT, urlPath);
  if (!filePath) {
    res.writeHead(403, { "Content-Type": "text/plain", ...SECURITY_HEADERS });
    res.end("Forbidden");
    return;
  }

  try {
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(ROOT, "index.html");
    }
  } catch {
    if (isAndroidAssociation) {
      res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store", ...SECURITY_HEADERS });
      res.end(JSON.stringify({ error: "Android credential association is unavailable" }));
      return;
    }
    filePath = path.join(ROOT, "index.html");
  }

  const ext = path.extname(filePath);
  const mime = MIME[ext] ?? "application/octet-stream";
  const isHtml = ext === ".html" || ext === "";

  try {
    const stat = fs.statSync(filePath);
    const content = fs.readFileSync(filePath);
    const tag = etag(content);
    const lastModified = stat.mtime.toUTCString();

    if (req.headers["if-none-match"] === tag) {
      res.writeHead(304, { ETag: tag, ...SECURITY_HEADERS });
      res.end();
      return;
    }

    const cacheControl = isAndroidAssociation
      ? "public, max-age=300"
      : isHtml
      ? "no-cache, no-store, must-revalidate"
      : "public, max-age=31536000, immutable";

    const baseHeaders = {
      "Content-Type": mime,
      "Cache-Control": cacheControl,
      "ETag": tag,
      "Last-Modified": lastModified,
      "Vary": "Accept-Encoding",
      ...SECURITY_HEADERS,
    };

    if (acceptsGzip(req) && COMPRESSIBLE.has(mime)) {
      zlib.gzip(content, { level: zlib.constants.Z_BEST_SPEED }, (err, compressed) => {
        if (err) {
          res.writeHead(200, { ...baseHeaders, "Content-Length": content.length });
          res.end(content);
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          "Content-Encoding": "gzip",
          "Content-Length": compressed.length,
        });
        res.end(compressed);
      });
    } else {
      res.writeHead(200, { ...baseHeaders, "Content-Length": content.length });
      res.end(content);
    }
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain", ...SECURITY_HEADERS });
    res.end("Not found");
  }
});

server.on("error", (err) => {
  console.error("Server error:", err.message);
  process.exit(1);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`OrahDEX static server running on http://0.0.0.0:${PORT} — proxying /api → localhost:${API_PORT}`);
});
