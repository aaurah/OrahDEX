import http from "node:http";
import express from "express";
import pg from "../../lib/db/node_modules/pg/lib/index.js";
import { handleRequest as handlePublicMarketPreviewRequest } from "../github-market-gateway/worker.mjs";

const Pool = pg.Pool;
const PREVIEW_MARKET_API = "https://orahdex-preview-market-data.orahdex.workers.dev";
const CACHE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS orahdex_preview_market_cache (
    cache_key text PRIMARY KEY,
    json_body jsonb NOT NULL,
    data_source text NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT now()
  )
`;
const CACHE_MAX_AGE_SECONDS = 4;
const CACHE_MAX_ENTRIES = 60;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ALLOWED_PATHS = [
  /^\/api\/(?:health|healthz|ping)$/,
  /^\/api\/markets(?:\/count|\/search|\/catalog)?$/,
  /^\/api\/markets\/[^/]+(?:\/(?:ticker|history|candles|trades))?$/,
];
const PUBLIC_CORS_ORIGINS = new Set([
  "https://aaurah.github.io",
]);

export function validatePreviewDatabaseUrl(value) {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("PREVIEW_DATABASE_URL is required for the isolated local PostgreSQL preview.");
  }
  let url;
  try { url = new URL(value); }
  catch { throw new Error("PREVIEW_DATABASE_URL is not a valid PostgreSQL URL."); }
  const host = url.hostname.toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "::1"].includes(host) ||
      url.pathname !== "/orahdex_preview" ||
      decodeURIComponent(url.username) !== "orahdex_preview" ||
      decodeURIComponent(url.password).length < 32 ||
      (url.searchParams.has("sslmode") && url.searchParams.get("sslmode") !== "disable")) {
    throw new Error("Preview PostgreSQL must be the dedicated local orahdex_preview database and user; shared/remote databases are rejected.");
  }
  return url;
}

export async function getPreviewOllamaReadiness({
  probe = process.env.PREVIEW_OLLAMA_PROBE === "true",
  baseUrl = process.env.PREVIEW_OLLAMA_URL ?? "http://127.0.0.1:11434",
  selectedModel = process.env.PREVIEW_OLLAMA_MODEL ?? "",
  fetcher = fetch,
} = {}) {
  if (!probe) return { status: "not_requested", optional: true, ready: false, installedModels: [] };
  let url;
  try { url = new URL(baseUrl); }
  catch { return { status: "invalid_local_url", optional: true, ready: false, installedModels: [] }; }
  if (url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase()) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return { status: "loopback_only", optional: true, ready: false, installedModels: [] };
  }
  try {
    const response = await fetcher(new URL("/api/tags", url.origin), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) throw new Error("Ollama status unavailable.");
    const body = await response.json();
    const installedModels = Array.isArray(body?.models)
      ? body.models
          .map(model => typeof model?.name === "string" ? model.name.slice(0, 160) : "")
          .filter(Boolean)
          .slice(0, 20)
      : [];
    const ready = selectedModel
      ? installedModels.includes(selectedModel)
      : installedModels.length > 0;
    return {
      status: ready ? "ready" : selectedModel ? "selected_model_missing" : "no_models_installed",
      optional: true,
      ready,
      selectedModel: selectedModel || null,
      installedModels,
    };
  } catch {
    return { status: "unavailable", optional: true, ready: false, installedModels: [] };
  }
}

export function isAllowedPreviewPath(pathname, method = "GET") {
  if (method !== "GET" && method !== "OPTIONS") return false;
  let normalized;
  try { normalized = new URL(pathname, "http://localhost").pathname; }
  catch { return false; }
  if (/\/orderbook(?:\/|$)/i.test(normalized)) return false;
  return ALLOWED_PATHS.some(pattern => pattern.test(normalized));
}

function markHeaders(res) {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
}

function allowedOrigin(origin, configuredOrigins) {
  if (configuredOrigins.has(origin)) return true;
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    const localOrigin = url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]", "::1"].includes(host);
    const freeQuickTunnel = url.protocol === "https:" &&
      host.endsWith(".trycloudflare.com");
    return localOrigin || freeQuickTunnel;
  } catch {
    return false;
  }
}

function sourceHeader(result) {
  return result.headers.get("X-Market-Source") ||
    result.headers.get("X-Candle-Source") || "kraken-public-spot-market";
}

export function createLocalMarketFetcher(fetchExternal = fetch) {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== PREVIEW_MARKET_API) return fetchExternal(input, init);
    const request = new Request(`${PREVIEW_MARKET_API}${url.pathname}${url.search}`, init);
    return handlePublicMarketPreviewRequest(request, fetchExternal);
  };
}

function hitRateLimit(ip, limits, now) {
  const current = limits.get(ip) ?? { start: now, count: 0 };
  if (now - current.start >= 10_000) {
    current.start = now;
    current.count = 0;
  }
  current.count++;
  limits.set(ip, current);
  if (limits.size > 512) {
    for (const [key, value] of limits) if (now - value.start > 60_000) limits.delete(key);
  }
  return current.count <= 60;
}

export function createReadOnlyPreviewApp({
  pool,
  fetcher = createLocalMarketFetcher(),
  ollamaProbe = getPreviewOllamaReadiness,
  clock = () => Date.now(),
  allowedOrigins = PUBLIC_CORS_ORIGINS,
} = {}) {
  if (!pool || typeof pool.query !== "function") throw new TypeError("A local PostgreSQL pool is required.");
  const app = express();
  const limits = new Map();
  const getOllamaStatus = async () => {
    try { return await ollamaProbe(); }
    catch { return { status: "unavailable", optional: true, ready: false, installedModels: [] }; }
  };
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    markHeaders(res);
    const origin = req.get("Origin");
    if (origin) {
      if (!allowedOrigin(origin, allowedOrigins)) return res.status(403).json({ error: "Preview origin not allowed", readOnly: true });
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");
      res.set("Vary", "Origin");
    }
    next();
  });

  app.options("*path", (req, res) => {
    const requestedMethod = req.get("Access-Control-Request-Method");
    if (requestedMethod !== "GET" || !isAllowedPreviewPath(new URL(req.originalUrl, "http://localhost").pathname, "GET")) {
      return res.status(405).json({ error: "Preview method not allowed", readOnly: true });
    }
    return res.status(204).end();
  });

  app.use(async (req, res) => {
    const url = new URL(req.originalUrl, "http://localhost");
    if (!isAllowedPreviewPath(url.pathname, req.method)) {
      return res.status(403).json({ error: "Preview exposes public market reads only", readOnly: true });
    }
    if (["authorization", "cookie", "x-api-key", "x-admin-token", "x-wallet-auth-signature"]
      .some(name => req.headers[name] !== undefined)) {
      return res.status(403).json({ error: "Credentials are not accepted by the public preview API", readOnly: true });
    }
    if (!hitRateLimit(req.ip || req.socket.remoteAddress || "local", limits, clock())) {
      return res.status(429).json({ error: "Preview read-rate limit reached", readOnly: true });
    }

    if (url.pathname === "/api/ping") {
      try {
        await pool.query("SELECT 1");
        return res.status(204).end();
      } catch {
        return res.status(503).json({ status: "degraded", database: "unavailable", readOnly: true });
      }
    }

    let databaseReady = false;
    try {
      await pool.query("SELECT 1");
      databaseReady = true;
    } catch {
      return res.status(503).json({ status: "degraded", database: "unavailable", readOnly: true });
    }

    if (url.pathname === "/api/health" || url.pathname === "/api/healthz") {
      try {
        const upstream = await fetcher(new URL("/api/health", PREVIEW_MARKET_API), {
          method: "GET", headers: { Accept: "application/json" }, redirect: "error",
          signal: AbortSignal.timeout(8_000),
        });
        if (!upstream.ok) throw new Error("Public market source is unavailable.");
        const ollama = await getOllamaStatus();
        return res.status(200).json({
          status: "ok", readOnly: true,
          database: { status: databaseReady ? "ok" : "unavailable", name: "orahdex_preview", local: true },
          marketData: { status: "ok", source: "Kraken public spot markets" },
          ollama,
          timestamp: new Date(clock()).toISOString(),
        });
      } catch {
        const ollama = await getOllamaStatus();
        return res.status(503).json({
          status: "degraded", readOnly: true,
          database: { status: "ok", name: "orahdex_preview", local: true },
          marketData: { status: "unavailable", source: "Kraken public spot market data" },
          ollama,
        });
      }
    }

    const cacheKey = url.pathname + url.search;
    if (cacheKey.length > 256) {
      return res.status(400).json({ error: "Market query is too long", readOnly: true });
    }
    try {
      const cached = await pool.query(
        `SELECT json_body, data_source, fetched_at
         FROM orahdex_preview_market_cache
         WHERE cache_key = $1 AND fetched_at > now() - interval '${CACHE_MAX_AGE_SECONDS} seconds'`,
        [cacheKey],
      );
      if (cached.rows?.length) {
        res.set("X-Market-Source", cached.rows[0].data_source);
        res.set("X-Data-As-Of", new Date(cached.rows[0].fetched_at).toISOString());
        res.set("Cache-Control", "public, max-age=2, stale-while-revalidate=0");
        return res.status(200).json(cached.rows[0].json_body);
      }

      const upstream = await fetcher(new URL(url.pathname + url.search, PREVIEW_MARKET_API), {
        method: "GET", headers: { Accept: "application/json" }, redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!upstream.ok) {
        return res.status(upstream.status).json({ error: "Public market-data provider unavailable", readOnly: true });
      }
      const contentLength = Number(upstream.headers.get("Content-Length") ?? "0");
      if (contentLength > MAX_RESPONSE_BYTES) {
        return res.status(502).json({ error: "Market response exceeds preview limit", readOnly: true });
      }
      const body = await upstream.text();
      if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) {
        return res.status(502).json({ error: "Market response exceeds preview limit", readOnly: true });
      }
      let payload;
      try { payload = JSON.parse(body); }
      catch { return res.status(502).json({ error: "Market provider returned invalid JSON", readOnly: true }); }

      const source = sourceHeader(upstream);
      const fetchedAt = new Date(clock()).toISOString();
      await pool.query(
        `INSERT INTO orahdex_preview_market_cache(cache_key, json_body, data_source, fetched_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (cache_key) DO UPDATE SET
           json_body = EXCLUDED.json_body, data_source = EXCLUDED.data_source,
           fetched_at = EXCLUDED.fetched_at`,
        [cacheKey, JSON.stringify(payload), source, fetchedAt],
      );
      await pool.query(
        `DELETE FROM orahdex_preview_market_cache
         WHERE cache_key NOT IN (
           SELECT cache_key FROM orahdex_preview_market_cache
           ORDER BY fetched_at DESC LIMIT $1
         )`,
        [CACHE_MAX_ENTRIES],
      );
      res.set("X-Market-Source", source);
      res.set("X-Data-As-Of", fetchedAt);
      res.set("Cache-Control", "public, max-age=2, stale-while-revalidate=0");
      return res.status(200).json(payload);
    } catch {
      return res.status(503).json({
        error: "Preview storage or public market provider unavailable; stale data was not substituted.",
        readOnly: true,
      });
    }
  });
  return app;
}

export async function startReadOnlyPreviewApi(env = process.env) {
  const databaseUrl = validatePreviewDatabaseUrl(env.PREVIEW_DATABASE_URL);
  const port = Number(env.PREVIEW_API_PORT ?? "8080");
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error("PREVIEW_API_PORT must be a valid TCP port.");
  const pool = new Pool({
    connectionString: databaseUrl.toString(),
    max: 4,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    ssl: false,
  });
  await pool.query(CACHE_TABLE_SQL);
  await pool.query("SELECT 1");
  const app = createReadOnlyPreviewApp({ pool });
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  console.log(`OrahDEX read-only preview API listening on 127.0.0.1:${port}; PostgreSQL=orahdex_preview (local)`);
  const stop = () => {
    server.close();
    void pool.end();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return { server, pool, stop };
}

if (process.argv[1] && process.argv[1].endsWith("preview-readonly.mjs")) {
  startReadOnlyPreviewApi().catch(error => {
    console.error(`Read-only preview API startup failed: ${error.message}`);
    process.exitCode = 1;
  });
}
