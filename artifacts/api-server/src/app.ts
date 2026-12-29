import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { ANDROID_ASSET_LINKS_PATH, createAndroidAssetLinksHandler } from "./lib/androidAssetLinks";
import cors from "cors";
import { GITHUB_PREVIEW_ORIGIN, githubPreviewAccess } from "./lib/githubPreviewAccess.js";
import helmet from "helmet";
import compression from "compression";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { createPgRateLimitStore } from "./lib/rateLimitStore.mjs";
import v8 from "node:v8";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import router from "./routes";
import v1Router from "./routes/v1.js";
import { docsRouter, rpcRouter } from "./routes/docs.js";
import quicknodeRouter from "./routes/quicknode.js";
import { isSlowPost, mergeServerTiming, slowPostLogFields } from "./lib/requestTiming.mjs";
import { buildIdentity } from "./lib/auditGaps.mjs";
import { httpsEnforcementDecision, mergeSecurityHeaders } from "./lib/transportSecurity.mjs";
import { logger } from "./lib/logger";
import { startPriceUpdater } from "./lib/priceUpdater.js";
import { startHlWebSocket } from "./lib/hyperliquidWs.js";
import { startLiquidityBot } from "./lib/liquidityBot.js";
import { startArbBot } from "./lib/arbBot.js";
import { startFuturesProfitEngine } from "./lib/futuresProfitEngine.js";
import { startBsvChainMonitor, getBsvChainStatus } from "./lib/bsvChainMonitor.js";
import { startBsvDepositWatcher } from "./lib/bsvDepositWatcher.js";
import { startEvmDepositWatcher } from "./lib/evmDepositWatcher.js";
import { startRouteCache } from "./lib/routeCache.js";
import { startHtlcWatcher } from "./lib/htlcWatcher.js";
import { startEvmHtlcWatcher } from "./lib/evmHtlc.js";
import { warmCurrenciesCache, clearSwapCaches } from "./routes/letsexchange.js";
import { hydrateAdminTokens } from "./middleware/adminAuth.js";
import { seedCoinGeckoIds } from "./services/cgIdSeeder.js";
import { seedGithubTokens } from "./services/githubTokenSeeder.js";
import { startCopyOrchestrator } from "./lib/copyOrchestrator.js";
import { apiKeyAuth, rejectQueryParamApiKey, requireApiKey, startApiKeyCounterFlusher } from "./middleware/apiKeyAuth.js";
import { StripeSignatureVerificationError, WebhookHandlers } from "./webhookHandlers.js";
import evmWebhookRouter from "./routes/evmWebhookRouter.js";
import { getHealthReport, startOrderReconciler } from "./lib/selfHealing.js";
import { startAllReconcilers } from "./lib/selfHealingReconcilers.js";
import { hydrateAlertsFromDB } from "./lib/alertBus.js";
import { startExchangeApiRepairEngine } from "./lib/exchangeApiRepairEngine.js";
import { startBsvIntentWatcher } from "./lib/bsvIntentWatcher.js";
import { startArcStatusPoller } from "./lib/arcStatusPoller.js";
import { startAdvancedOrderEngines } from "./lib/advancedOrderEngine.js";
import { startOrderbookCandleSampler } from "./lib/orderbookCandleRecorder.js";
import { startFundingRateEngine } from "./lib/fundingRateEngine.js";
import { ensureCoinMetadataTable, runCoinGeckoImport } from "./lib/coinGeckoImporter.js";
import { runCoinPaprikaImport } from "./lib/coinPaprikaImporter.js";
import { clearCoinsCache, prefetchCgMarkets, warmCacheFromDB } from "./routes/dex.js";
import { startBsvMempoolWatcher } from "./lib/bsvMempoolWatcher.js";
import { startOverlayScanner } from "./lib/overlayScanner.js";
import { startSelfDiagnostic } from "./lib/selfDiagnostic.js";
import { startErrorWatcher } from "./lib/errorWatcher.js";
import { pool } from "@workspace/db";
import { BoundedMap } from "./lib/boundedMap.js";
import { startSettlementRecovery } from "./lib/evmSettlementRecovery.js";
import { resumeReservedWithdrawals } from "./lib/withdrawalAttempts.js";
import { processWithdrawal, dwMinConfirmations } from "./lib/withdrawalProcessor.js";
import { discoverConfirmedSettlements } from "./lib/evmSettlementDiscovery.js";
import { invalidateMarketOrderCaches } from "./routes/markets.js";
import { getAllowedOrigins, STANDARD_CORS_ALLOWED_HEADERS } from "./lib/corsOrigins.js";

// Run the chain_id column migration at startup (idempotent — IF NOT EXISTS).
pool.query(`
  ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "chain_id" integer;
  CREATE INDEX IF NOT EXISTS "orders_chain_id_idx"
    ON "orders" ("chain_id")
    WHERE "chain_id" IS NOT NULL;
`).catch((err: Error) => logger.warn({ err: err.message }, "chain_id migration failed (non-fatal)"));

// ARC broadcaster columns — added for BSV transaction status tracking.
pool.query(`
  ALTER TABLE "withdrawal_requests"
    ADD COLUMN IF NOT EXISTS "arc_txid"   text,
    ADD COLUMN IF NOT EXISTS "arc_status" varchar(64);
  ALTER TABLE "bsv_intent_sessions"
    ADD COLUMN IF NOT EXISTS "arc_txid"   text,
    ADD COLUMN IF NOT EXISTS "arc_status" text;
`).catch((err: Error) => logger.warn({ err: err.message }, "ARC columns migration failed (non-fatal)"));

// External swap tracking — records LE/SS swaps created for zero-liquidity pairs.
pool.query(`
  CREATE TABLE IF NOT EXISTS external_swaps (
    id               TEXT PRIMARY KEY,
    venue_tx_id      TEXT,
    venue            TEXT NOT NULL,
    wallet_address   TEXT NOT NULL,
    from_coin        TEXT NOT NULL,
    to_coin          TEXT NOT NULL,
    from_amount      NUMERIC,
    to_amount        NUMERIC,
    deposit_address  TEXT,
    deposit_extra_id TEXT,
    output_address   TEXT,
    status           TEXT NOT NULL DEFAULT 'waiting_deposit',
    mode             TEXT NOT NULL DEFAULT 'manual',
    side             TEXT,
    trade_symbol     TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`).catch((err: Error) => logger.warn({ err: err.message }, "external_swaps table creation failed (non-fatal)"));

// Universal Liquidity Engine quote snapshots and idempotent settlement journal.
// Quote samples stay separate from orderbook orders; executions are only
// journaled after a route-specific authorization flow is enabled.
pool.query(`
  CREATE TABLE IF NOT EXISTS universal_liquidity_quotes (
    quote_id          TEXT PRIMARY KEY,
    provider_id       TEXT NOT NULL,
    from_asset_id     TEXT NOT NULL,
    to_asset_id       TEXT NOT NULL,
    from_amount_atomic NUMERIC(78,0) NOT NULL,
    to_amount_atomic   NUMERIC(78,0) NOT NULL,
    quoted_at         TIMESTAMPTZ NOT NULL,
    expires_at        TIMESTAMPTZ,
    provenance        TEXT NOT NULL,
    quote_payload     JSONB NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS universal_liquidity_quotes_pair_time_idx
    ON universal_liquidity_quotes (from_asset_id, to_asset_id, quoted_at DESC);

  CREATE TABLE IF NOT EXISTS universal_liquidity_settlements (
    idempotency_key   TEXT PRIMARY KEY,
    quote_id          TEXT NOT NULL REFERENCES universal_liquidity_quotes(quote_id),
    provider_id       TEXT NOT NULL,
    wallet_address    TEXT NOT NULL,
    recipient_network TEXT NOT NULL,
    recipient_address TEXT NOT NULL,
    refund_network    TEXT NOT NULL,
    refund_address    TEXT NOT NULL,
    authorization_proof_hash TEXT NOT NULL,
    state             TEXT NOT NULL,
    provider_order_id TEXT,
    deposit_tx_id     TEXT,
    payout_tx_id      TEXT,
    refund_tx_id      TEXT,
    version           INTEGER NOT NULL DEFAULT 0,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS universal_liquidity_provider_order_idx
    ON universal_liquidity_settlements (provider_id, provider_order_id)
    WHERE provider_order_id IS NOT NULL;
  ALTER TABLE universal_liquidity_settlements
    ADD COLUMN IF NOT EXISTS authorization_proof_hash TEXT;

  CREATE TABLE IF NOT EXISTS universal_liquidity_settlement_events (
    id                BIGSERIAL PRIMARY KEY,
    idempotency_key   TEXT NOT NULL REFERENCES universal_liquidity_settlements(idempotency_key),
    prior_state       TEXT NOT NULL,
    next_state        TEXT NOT NULL,
    event_type        TEXT NOT NULL,
    event_data        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS universal_liquidity_settlement_events_key_idx
    ON universal_liquidity_settlement_events (idempotency_key, created_at);
`).catch((err: Error) => logger.warn({ err: err.message }, "universal liquidity tables creation failed (non-fatal)"));

// SPV pending deposits table — tracks mempool-detected BSV deposits.
pool.query(`
  CREATE TABLE IF NOT EXISTS bsv_pending_deposits (
    txid          TEXT    NOT NULL,
    bsv_address   TEXT    NOT NULL,
    user_wallet   TEXT    NOT NULL,
    amount_sat    BIGINT  NOT NULL DEFAULT 0,
    status        TEXT    NOT NULL DEFAULT 'mempool',
    block_height  INT,
    detected_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_at  TIMESTAMPTZ,
    proof_tries   INT     NOT NULL DEFAULT 0,
    PRIMARY KEY (txid, bsv_address)
  );
  CREATE INDEX IF NOT EXISTS bsv_pending_deposits_wallet_status_idx
    ON bsv_pending_deposits (user_wallet, status);
`).catch((err: Error) => logger.warn({ err: err.message }, "bsv_pending_deposits migration failed (non-fatal)"));

// REAUDIT11/12: unique deposit-address indexes, quarantine-ready. Each index
// is attempted independently (one failure must not roll back the other),
// created only when no duplicates exist, and the outcome is logged from app
// code (PG RAISE WARNING never reaches app logs). If duplicates are present
// this warns and leaves the table untouched (deploy must not break) —
// operator quarantines duplicate/phantom rows first, then the next boot
// creates the index. A pre-existing same-name index with the wrong
// definition is reported, not silently accepted.
async function ensureDepositAddressUniqueIndex(spec: {
  table: string;
  index: string;
  duplicateSql: string;
  createSql: string;
  expectedKeyExpression: string;
  expectedPredicate: string;
}): Promise<void> {
  try {
    const { rows: tableRows } = await pool.query(
      "SELECT to_regclass($1) AS reg", [spec.table],
    );
    if (!tableRows[0]?.reg) {
      logger.warn({ table: spec.table, index: spec.index },
        "deposit-address unique index skipped: table does not exist yet (created lazily); will retry next boot");
      return;
    }
    // Exact verification (re-audit 13 N7): schema, table, uniqueness,
    // validity/readiness, key expression and predicate — a fragment match
    // accepted same-name indexes on other tables or with WHERE false.
    const { rows: indexRows } = await pool.query(
      `SELECT n.nspname AS schema_name, current_schema() AS expected_schema, t.relname AS table_name,
              i.indisunique, i.indisvalid, i.indisready,
              pg_get_indexdef(i.indexrelid) AS indexdef,
              pg_get_expr(i.indpred, i.indrelid) AS predicate
         FROM pg_index i
         JOIN pg_class idx ON idx.oid = i.indexrelid
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE idx.relname = $1`,
      [spec.index],
    );
    if (indexRows.length) {
      const row = indexRows[0];
      const def = String(row.indexdef ?? "");
      const normalize = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      // F-9: schema must match too — a same-named index on a same-named
      // table in another schema does not enforce this table.
      const ok = indexRows.length === 1
        && row.schema_name === row.expected_schema
        && row.table_name === spec.table
        && row.indisunique === true
        && row.indisvalid === true
        && row.indisready === true
        && normalize(def).includes(`(${spec.expectedKeyExpression.toLowerCase()})`)
        && normalize(row.predicate) === normalize(spec.expectedPredicate);
      if (ok) {
        logger.info({ table: spec.table, index: spec.index, schema: row.schema_name },
          "deposit-address unique index present");
      } else {
        logger.error({ table: spec.table, index: spec.index, indexdef: def, predicate: row.predicate },
          "deposit-address index exists with unexpected definition; uniqueness NOT enforced — operator must fix manually");
      }
      return;
    }
    const { rows: dupRows } = await pool.query(spec.duplicateSql);
    if (dupRows.length) {
      logger.warn({ table: spec.table, index: spec.index },
        "duplicate deposit-address rows present; unique index deferred until quarantine");
      return;
    }
    await pool.query(spec.createSql);
    logger.info({ table: spec.table, index: spec.index },
      "deposit-address unique index created");
  } catch (err) {
    logger.warn(
      { table: spec.table, index: spec.index, err: (err as Error).message },
      "deposit-address unique index migration failed (non-fatal); will retry next boot",
    );
  }
}
void ensureDepositAddressUniqueIndex({
  table: "internal_bsv_wallets",
  index: "internal_bsv_wallets_bsv_address_uidx",
  duplicateSql:
    "SELECT 1 FROM internal_bsv_wallets WHERE bsv_address <> '' GROUP BY bsv_address HAVING COUNT(*) > 1 LIMIT 1",
  createSql:
    "CREATE UNIQUE INDEX internal_bsv_wallets_bsv_address_uidx ON internal_bsv_wallets (bsv_address) WHERE bsv_address <> ''",
  expectedKeyExpression: "bsv_address",
  expectedPredicate: "(bsv_address <> ''::text)",
});
void ensureDepositAddressUniqueIndex({
  table: "evm_deposit_addresses",
  index: "evm_deposit_addresses_address_uidx",
  duplicateSql:
    "SELECT 1 FROM evm_deposit_addresses WHERE deposit_address <> '' GROUP BY lower(deposit_address) HAVING COUNT(*) > 1 LIMIT 1",
  createSql:
    "CREATE UNIQUE INDEX evm_deposit_addresses_address_uidx ON evm_deposit_addresses (lower(deposit_address)) WHERE deposit_address <> ''",
  expectedKeyExpression: "lower(deposit_address)",
  expectedPredicate: "(deposit_address <> ''::text)",
});

// SPV block header chain — stores PoW-validated BSV block headers.
pool.query(`
  CREATE TABLE IF NOT EXISTS bsv_block_headers (
    hash         TEXT    PRIMARY KEY,
    height       INT     NOT NULL,
    prev_hash    TEXT    NOT NULL,
    merkle_root  TEXT    NOT NULL,
    bits         BIGINT  NOT NULL,
    nonce        BIGINT  NOT NULL,
    block_time   INT     NOT NULL,
    source       TEXT    NOT NULL DEFAULT 'woc',
    indexed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS bsv_block_headers_height_idx ON bsv_block_headers (height);
`).catch((err: Error) => logger.warn({ err: err.message }, "bsv_block_headers migration failed (non-fatal)"));

// BSV overlay records — OP_RETURN indexed records for on-chain audit trail.
pool.query(`
  CREATE TABLE IF NOT EXISTS overlay_records (
    id           TEXT         PRIMARY KEY,
    txid         TEXT         NOT NULL,
    block_height INTEGER,
    order_id     TEXT,
    secret_hash  TEXT,
    amounts_json TEXT,
    evm_address  TEXT,
    raw_payload  TEXT,
    indexed_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT overlay_records_txid_unique UNIQUE (txid)
  );
  CREATE INDEX IF NOT EXISTS overlay_records_order_id_idx     ON overlay_records (order_id);
  CREATE INDEX IF NOT EXISTS overlay_records_block_height_idx ON overlay_records (block_height);
  CREATE INDEX IF NOT EXISTS overlay_records_indexed_at_idx   ON overlay_records (indexed_at DESC);
`).catch((err: Error) => logger.warn({ err: err.message }, "overlay_records migration failed (non-fatal)"));

// Indexes to make /api/markets/search fast and price-updater UPDATE fast.
// idx_markets_symbol is critical: the price-updater bulk UPDATE uses
// WHERE m.symbol = v.sym AND m.type IN ('spot','futures') — without this
// index Postgres does a sequential scan of the full 2M-row table every 60s.
pool.query(`
  CREATE INDEX IF NOT EXISTS idx_markets_base_asset  ON markets (base_asset);
  CREATE INDEX IF NOT EXISTS idx_markets_quote_asset ON markets (quote_asset);
  CREATE INDEX IF NOT EXISTS idx_markets_type        ON markets (type);
  CREATE INDEX IF NOT EXISTS idx_markets_symbol      ON markets (symbol);
`).catch((err: Error) => logger.warn({ err: err.message }, "markets search indexes failed (non-fatal)"));

// GitHub token list cache — stores logos, addresses, and decimals from Trust Wallet + Uniswap lists.
pool.query(`
  CREATE TABLE IF NOT EXISTS github_tokens (
    chain_id   INT         NOT NULL,
    address    TEXT        NOT NULL,
    symbol     TEXT        NOT NULL,
    name       TEXT,
    decimals   INT         NOT NULL DEFAULT 18,
    logo_url   TEXT,
    source     TEXT        NOT NULL DEFAULT 'trustwallet',
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (chain_id, address)
  );
  CREATE INDEX IF NOT EXISTS github_tokens_symbol_idx ON github_tokens (symbol);
`).catch((err: Error) => logger.warn({ err: err.message }, "github_tokens migration failed (non-fatal)"));

const app: Express = express();
let lastHealthWarningAt = 0;
const middlewareRegistrationOrder: string[] = [];

function assertWebhookMiddlewareOrder(order: string[]): void {
  const jsonIdx = order.indexOf("express.json");
  const evmIdx = order.indexOf("evm-webhook");
  const stripeIdx = order.indexOf("stripe-webhook");
  if (jsonIdx === -1 || evmIdx === -1 || stripeIdx === -1) {
    throw new Error("[FATAL] Missing middleware registration markers for webhook order assertion");
  }
  if (evmIdx > jsonIdx || stripeIdx > jsonIdx) {
    throw new Error("[FATAL] Webhook routes must be registered before express.json()");
  }
}

/* ── Trust proxy — required for correct IP detection behind Replit's reverse proxy
 * Enables accurate rate-limiting and X-Forwarded-For header parsing. ────────── */
// One hop by default (Replit router). The supervised production entry adds
// its loopback health proxy in front and sets TRUST_PROXY_HOPS=2 so req.ip
// (rate limiting) still resolves to the real client, not the proxy.
const trustProxyHopsRaw = Number(process.env.TRUST_PROXY_HOPS ?? "1");
const trustProxyHops = Number.isSafeInteger(trustProxyHopsRaw) && trustProxyHopsRaw >= 0 && trustProxyHopsRaw <= 5 ? trustProxyHopsRaw : 1;
app.set("trust proxy", trustProxyHops);

/* Production HTTPS enforcement: credential-bearing requests must never be
 * served over plain HTTP. X-Forwarded-Proto is honoured only with declared
 * trusted proxy hops; loopback health probes stay reachable. */
app.use((req, res, next) => {
  const decision = httpsEnforcementDecision({
    nodeEnv: process.env.NODE_ENV,
    protocol: (req.socket as { encrypted?: boolean } | undefined)?.encrypted ? "https" : "http",
    forwardedProto: typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"] : undefined,
    trustProxyHops,
    method: req.method,
    host: req.headers.host,
    url: req.originalUrl,
    remoteAddress: req.socket?.remoteAddress,
  });
  if (decision.action === "redirect") { res.redirect(308, decision.location); return; }
  if (decision.action === "reject") {
    res.status(decision.status).json({ error: "HTTPS required." });
    return;
  }
  next();
});

/* Stage timing: Server-Timing app;dur + slow non-GET log (path only, no
 * query/body/headers) so POST latency can be split edge/proxy vs app. */
app.use((req, res, next) => {
  const startedAt = Date.now();
  const writeHead = res.writeHead.bind(res);
  res.writeHead = ((...args: unknown[]) => {
    if (!res.headersSent) {
      res.setHeader("Server-Timing", mergeServerTiming(res.getHeader("Server-Timing") as string | undefined, "app", Date.now() - startedAt));
    }
    return (writeHead as (...a: unknown[]) => typeof res)(...args);
  }) as typeof res.writeHead;
  res.once("finish", () => {
    const durationMs = Date.now() - startedAt;
    if (isSlowPost(req.method, durationMs)) {
      logger.warn(slowPostLogFields({ method: req.method, path: req.path, statusCode: res.statusCode, durationMs }), "Slow non-GET request (app stage)");
    }
  });
  next();
});

/* ── Security headers (helmet) ───────────────────────────────────────────────
 * Sets X-Frame-Options, X-Content-Type-Options, HSTS, X-DNS-Prefetch-Control,
 * Referrer-Policy, and more. CSP is disabled here because the same server also
 * serves the SPA — the frontend's Vite build handles its own CSP needs.       */
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}));
let sharedSecurityHeaders: Record<string, string>;
try {
  sharedSecurityHeaders = JSON.parse(
    fs.readFileSync(new URL("../../bsv-dex/security-headers.json", import.meta.url), "utf8"),
  ) as Record<string, string>;
} catch (err) {
  logger.warn({ err }, "security-headers.json could not be loaded; using baseline headers");
  sharedSecurityHeaders = {};
}
const effectiveSecurityHeaders = mergeSecurityHeaders(sharedSecurityHeaders);
app.use((_req, res, next) => {
  for (const [name, value] of Object.entries(effectiveSecurityHeaders)) res.setHeader(name, value);
  next();
});

/* ── Cookie parser — required for HttpOnly admin session cookies ─────── */
app.use(cookieParser());

/* ── Compression — gzip all API responses (typically 60-80% smaller) ──── */
app.use(compression({
  level: 6,
  threshold: 512,
  filter: (req: Request, res: Response) => {
    if (req.headers["x-no-compression"]) return false;
    return compression.filter(req, res);
  },
}));

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

const memoryPressureRouteCooldown = new BoundedMap<string, number>(200);
app.use((req, res, next) => {
  const startHeap = process.memoryUsage().heapUsed;
  const startedAt = Date.now();
  res.once("finish", () => {
    const memory = process.memoryUsage();
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    const heapRatio = memory.heapUsed / heapLimit;
    const heapDelta = memory.heapUsed - startHeap;
    if (heapRatio < 0.7 && heapDelta < 64 * 1024 * 1024) return;

    const routePattern = typeof req.route?.path === "string" ? req.route.path : "[unmatched]";
    const route = `${req.method} ${req.baseUrl}${routePattern}`;
    const now = Date.now();
    const lastLoggedAt = memoryPressureRouteCooldown.get(route) ?? 0;
    if (now - lastLoggedAt < 30_000) return;
    memoryPressureRouteCooldown.set(route, now);

    logger.warn({
      route,
      statusCode: res.statusCode,
      durationMs: now - startedAt,
      heapUsedMB: Math.round(memory.heapUsed / 1024 / 1024),
      heapLimitMB: Math.round(heapLimit / 1024 / 1024),
      heapDeltaMB: Math.round(heapDelta / 1024 / 1024),
      rssMB: Math.round(memory.rss / 1024 / 1024),
    }, "API request completed during memory pressure");
  });
  next();
});
// Localhost and this Repl's dev domain are allowed only in explicit
// development/test environments. Production must use the owned domains or an
// explicit ALLOWED_ORIGINS allowlist.
const _allowedOrigins = getAllowedOrigins(process.env);

app.use(githubPreviewAccess);

const standardCors = cors({
  exposedHeaders: ["X-Candle-Source", "X-Total-Count", "X-Limit", "X-Offset"],
  origin: _allowedOrigins.filter(origin => origin !== GITHUB_PREVIEW_ORIGIN),
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [...STANDARD_CORS_ALLOWED_HEADERS],
  credentials: true,
});
app.use((req, res, next) => req.headers.origin === GITHUB_PREVIEW_ORIGIN
  ? next() : standardCors(req, res, next));

/* ── EVM webhook — registered BEFORE express.json() ──────────────────────────
   HMAC-SHA256 signature verification requires the raw request body (Buffer).
   Any body-parsing middleware applied before this route would break verification.
   Receives EVM log events from any compatible provider (Alchemy, Infura, etc.).
   Env: EVM_WEBHOOK_SECRET — shared HMAC secret for payload verification.
   Paths: POST /api/webhooks/evm  (primary)
          POST /api/webhooks/quicknode  (legacy, for existing registrations)
── */
app.use(
  "/api/webhooks",
  express.raw({ type: "*/*" }),
  evmWebhookRouter,
);
middlewareRegistrationOrder.push("evm-webhook");

/* ── Stripe webhook — MUST be registered BEFORE express.json() ───────────────
   Stripe requires the raw request body (Buffer) to verify the signature.
   Any body-parsing middleware applied before this route will break verification.
── */
app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const sig = req.headers["stripe-signature"];
    if (!sig || typeof sig !== "string") {
      res.status(400).json({ error: "Missing stripe-signature header" });
      return;
    }
    try {
      await WebhookHandlers.processWebhook(req.body as Buffer, sig);
      res.json({ received: true });
    } catch (err: any) {
      const status = err instanceof StripeSignatureVerificationError ? 400 : 500;
      res.status(status).json({ error: err?.message ?? "Webhook processing failed" });
    }
  }
);
middlewareRegistrationOrder.push("stripe-webhook");

// Image-bearing endpoints (camera/AI base64 data-URLs ≈ 3-6 MB) get a higher
// body-size cap; everything else stays at the safer 1 MB to limit DoS surface.
const LARGE_BODY_PATHS = new Set([
  "/api/social/posts",
]);
const LARGE_BODY_RE = /^\/api\/social\/creators\/[^/]+\/update$/;
const largeJson = express.json({ limit: "12mb" });
const largeForm = express.urlencoded({ extended: true, limit: "12mb" });
app.use((req, res, next) => {
  if (LARGE_BODY_PATHS.has(req.path) || LARGE_BODY_RE.test(req.path)) {
    return largeJson(req, res, (err) => err ? next(err) : largeForm(req, res, next));
  }
  next();
});
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
middlewareRegistrationOrder.push("express.json");
assertWebhookMiddlewareOrder(middlewareRegistrationOrder);

/* ── Rate limiting ────────────────────────────────────────────────────────────
 * Layered approach:
 *  - Logo assets: 600 req / min per IP  (high burst for coin-list rendering)
 *  - Global:      200 req / 1 min per IP  (protects all write/query endpoints)
 *  - Exchange mutations: 30 req / min  (orders, swap, p2p fill, LE exchange)
 *  - Estimate/quote:    60 req / min  (rate-check calls, slightly relaxed)
 * Cached read-only endpoints (currencies, pairs, logo assets) are excluded
 * from the global limiter so they never block the coin picker UI.
 */

// Dedicated limiter for logo requests — high burst allowed because the coin
// picker renders dozens of logos simultaneously, but still caps abuse.
const logoLimiter = rateLimit({
  windowMs:        60_000,
  max:             600,
  standardHeaders: "draft-7",
  legacyHeaders:   false,
  handler: (_req, res) => res.status(429).json({ error: "Too many logo requests." }),
});
app.use("/api/tokens/logo", logoLimiter);

const globalLimiter = rateLimit({
  windowMs:          60_000,
  max:               200,
  standardHeaders:   "draft-7",
  legacyHeaders:     false,
  // Skip health probes AND cached read-only data endpoints.
  // Cached endpoints (currencies, pairs, prices, logos) must never be blocked
  // by the global budget — logo storms would otherwise kill the coin picker.
  skip: (req) => {
    const p = req.path;
    return p === "/api/ping" ||
      p === "/api/health" ||
      p === "/api/healthz" ||
      p === "/api/version" ||
      p === "/api/letsexchange/currencies" ||
      p === "/api/letsexchange/pairs" ||
      p === "/api/letsexchange/usd-prices" ||
      p.startsWith("/api/tokens/logo/") ||
      p.startsWith("/api/tokens/logo");
  },
  handler: (_req, res) => res.status(429).json({ error: "Too many requests — please slow down." }),
});
app.use(globalLimiter);

/* Early-mount read-only RPC proxy: browser pre-popup reads should not
 * traverse every limiter/router below. Same global rate limit (above),
 * same query-key rejection + apiKeyAuth, same read-only method allowlist
 * inside quicknodeRouter; no-store preserved for POST. */
app.use("/api/rpc", rejectQueryParamApiKey, apiKeyAuth, (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use("/api", quicknodeRouter);

/* Stricter limit for financial write operations. Use the verified client IP;
 * request-body wallet strings are attacker-controlled and trivially rotated. */
const exchangeLimiter = rateLimit({
  // Shared Postgres store (fail-closed on DB error): per-process memory
  // would multiply the financial-write limit by instance count.
  store: createPgRateLimitStore(pool.query.bind(pool), "exchange"),
  windowMs:        60_000,
  max:             30,
  standardHeaders: "draft-7",
  legacyHeaders:   false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "127.0.0.1"),
  handler: (_req, res) => res.status(429).json({ error: "Exchange rate limit reached — wait a moment before retrying." }),
});
const EXCHANGE_WRITE_PATHS = [
  "/api/swap",
  "/api/orders",
  "/api/p2p/intents",
  "/api/letsexchange/exchange",
  "/api/provider-swap/exchange",
  "/api/genesis/swap",
  "/api/settlement/evm/session",
  "/api/settlement/evm/confirm-lock",
];
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method !== "GET" && EXCHANGE_WRITE_PATHS.some(p => req.path === p || req.path.startsWith(p + "/"))) {
    return exchangeLimiter(req, res, next);
  }
  return next();
});

/* Relaxed limit for estimate / quote endpoints (called on every keystroke) */
const estimateLimiter = rateLimit({
  windowMs:        60_000,
  max:             60,
  standardHeaders: "draft-7",
  legacyHeaders:   false,
  handler: (_req, res) => res.status(429).json({ error: "Quote rate limit reached — wait a moment." }),
});
app.use("/api/letsexchange/estimate", estimateLimiter);
app.use("/api/swap/quote",            estimateLimiter);

/* Withdrawal endpoints — financial risk, apply same strict limit as exchange */
app.use((req: Request, res: Response, next: NextFunction) => {
  if (
    req.method !== "GET" &&
    (req.path === "/api/withdrawals" || req.path === "/api/withdraw" ||
     req.path.startsWith("/api/withdrawals/") || req.path.startsWith("/api/withdraw/"))
  ) {
    return exchangeLimiter(req, res, next);
  }
  return next();
});

/* Email inbound webhook — 20 per minute to prevent admin inbox flooding */
const emailWebhookLimiter = rateLimit({
  windowMs:        60_000,
  max:             20,
  standardHeaders: "draft-7",
  legacyHeaders:   false,
  handler: (_req, res) => res.status(429).json({ error: "Email webhook rate limit exceeded." }),
});
app.use("/api/webhook/email-inbound", emailWebhookLimiter);

/* ── Smart cache headers for common API routes ──────────────────────────── */
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  const url = req.path.toLowerCase();
  const method = req.method;

  if (method !== "GET") {
    /* No caching for mutations */
    res.setHeader("Cache-Control", "no-store");
    return next();
  }

  /* Price endpoints — short TTL (matches the 60s price updater interval) */
  if (url.startsWith("/markets") || url.startsWith("/prices") || url.startsWith("/ticker")) {
    res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
    return next();
  }

  /* Order book — near real-time */
  if (url.startsWith("/orderbook") || url.startsWith("/trades")) {
    res.setHeader("Cache-Control", "public, max-age=5, stale-while-revalidate=10");
    return next();
  }

  /* GeckoTerminal / DexScreener proxy — these have their own TTL */
  if (url.startsWith("/gt/") || url.startsWith("/dexscreener/")) {
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    return next();
  }

  /* Static reference data — can cache longer */
  if (url.startsWith("/pairs") || url.startsWith("/chains") || url.startsWith("/catalog") || url === "/support/faqs") {
    res.setHeader("Cache-Control", "public, max-age=120, stale-while-revalidate=300");
    return next();
  }

  /* Health and chain status */
  if (url === "/health" || url === "/ping" || url.startsWith("/bsv-status")) {
    res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=20");
    return next();
  }

  /* Admin and disabled-KYC endpoints — never cache (case variants too) */
  if (url.startsWith("/admin") || url === "/kyc" || url.startsWith("/kyc/")) {
    res.setHeader("Cache-Control", "no-store, no-cache");
    return next();
  }

  /* Default — private. Only the explicit public allowlist above may be
     shared-cached; account, wallet, support and order reads must never
     land in a public cache (R26-3/R27-2). */
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

/* ── Request timeout — prevents hung external calls blocking a slot ────────── */
app.use((_req: Request, res: Response, next: NextFunction) => {
  const ms = _req.method === "GET" ? 30_000 : 60_000;
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      res.status(503).json({ error: "Request timeout" });
    }
  }, ms);
  const clear = () => clearTimeout(timer);
  res.on("finish", clear);
  res.on("close",  clear);
  next();
});

/* ── Connectivity ping — returns 204, registered before main router ──────── */
app.get("/api/ping", (_req, res) => {
  res.status(204).end();
});

/* ── Bare /api and /v1 roots — deployment health probes sometimes hit these ─
   Respond 200 immediately so the probe doesn't fail on a bare request that
   would otherwise fall through to the API-key auth middleware.             ── */
app.get("/api", (_req, res) => { res.status(200).json({ ok: true }); });
app.get("/v1",  (_req, res) => { res.status(200).json({ ok: true, version: 1 }); });

/* ── Health checks — MUST be registered BEFORE app.use("/api", router).
   The main router mounts futuresRouter at "/" without a prefix, and that
   router has a blanket middleware that returns 503 for all requests when
   FUTURES_ENABLED !== "true". Registering /health here (before the router)
   means Express matches these routes first and never reaches the futures
   middleware, so the health pulse stays green when futures are disabled. ── */
app.get("/api/version", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({ ok: true, build: buildIdentity(process.env) });
});
app.get("/api/health",  healthHandler);
app.get("/api/healthz", healthHandler);
app.get("/v1/health",   healthHandler);
app.get("/v1/healthz",  healthHandler);

/* ── API docs (public — no key required) ─────────────────────────────────── */
app.use("/docs", docsRouter);
app.use("/rpc",  rpcRouter);

// Reject API keys in query params before any route can consume them.
// Keys must arrive via the Authorization header to stay out of server logs.
app.use(rejectQueryParamApiKey);

app.use("/api", apiKeyAuth);
app.use("/v1", apiKeyAuth);
app.use("/v1", requireApiKey);
app.use("/api", router);
app.use("/v1", v1Router);
startApiKeyCounterFlusher();

/* ── Static frontend — always served (dev + production) ─────────────────────
   The Vite build outputs to artifacts/bsv-dex/dist/public.
   From the compiled server at artifacts/api-server/dist/, that is two levels up.
── */
{
  const __serverDir = path.dirname(fileURLToPath(import.meta.url));
  const frontendDist = path.resolve(__serverDir, "../../bsv-dex/dist/public");
  app.get(
    ANDROID_ASSET_LINKS_PATH,
    createAndroidAssetLinksHandler(path.join(frontendDist, ".well-known", "assetlinks.json")),
  );
  if (fs.existsSync(frontendDist)) {
    logger.info({ frontendDist }, "Serving static frontend");
    app.use(express.static(frontendDist, {
      maxAge: process.env.NODE_ENV === "production" ? "1y" : 0,
      immutable: process.env.NODE_ENV === "production",
      index: false,
      setHeaders(res) {
        res.setHeader("X-Robots-Tag", "index, follow");
      },
    }));
    const indexHtmlPath = path.join(frontendDist, "index.html");
    const reownId =
      process.env.VITE_REOWN_PROJECT_ID ||
      process.env.REOWN_PROJECT_ID ||
      "04663615251cf13fb1b043d754e7a17f";
    let indexHtml = fs.existsSync(indexHtmlPath)
      ? fs.readFileSync(indexHtmlPath, "utf-8")
      : null;
    if (indexHtml && reownId) {
      indexHtml = indexHtml.replace(
        "</head>",
        `<script>window.__REOWN_PROJECT_ID__=${JSON.stringify(reownId)};</script></head>`,
      );
    }
    app.get(/^(?!\/api|\/v1).*$/, (_req: Request, res: Response) => {
      res.setHeader("X-Robots-Tag", "index, follow");
      if (indexHtml) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.send(indexHtml);
      } else {
        res.sendFile(indexHtmlPath);
      }
    });
  } else {
    logger.warn({ frontendDist }, "Frontend dist not found — skipping static serving");
  }
}

/* ── Global Express error handler — catches any sync/async route throw ─────── */
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const msg  = err instanceof Error ? err.message : String(err);
  const code = (err as any)?.status ?? (err as any)?.statusCode ?? 500;
  logger.error({ err: msg, url: _req.url }, "Unhandled route error");
  if (!res.headersSent) {
    res.status(typeof code === "number" ? code : 500).json({ error: "Internal server error" });
  }
});

/* ── Background services — each wrapped so one failure can't crash others ──── */
hydrateAdminTokens().catch(e => logger.warn({ err: e }, "hydrateAdminTokens failed (non-fatal)"));
// Spot-only pilot: copy-vault execution is hard disabled.
// startCopyOrchestrator();
// Warm the LE currencies cache shortly after boot so the first user request
// gets the live 1 000+ coin list rather than the 331-coin built-in fallback.
setTimeout(() => {
  warmCurrenciesCache().catch(e => logger.warn({ err: e }, "warmCurrenciesCache failed (non-fatal)"));
}, 3_000);

// Seed coingecko_id for all known coins — runs once 15 s after boot.
setTimeout(() => {
  seedCoinGeckoIds().catch(e => logger.warn({ err: e }, "seedCoinGeckoIds failed (non-fatal)"));
}, 15_000);

// Seed GitHub token lists (Trust Wallet + Uniswap) — logos, addresses, decimals, new tokens.
// Runs 30 s after boot so DB is warm, then refreshes every 24 h.
setTimeout(() => {
  seedGithubTokens().catch(e => logger.warn({ err: e }, "seedGithubTokens failed (non-fatal)"));
  setInterval(() => {
    seedGithubTokens().catch(e => logger.warn({ err: e }, "seedGithubTokens refresh failed (non-fatal)"));
  }, 24 * 60 * 60 * 1_000);
}, 30_000);

// Warm fullCache from DB (coin_info_cache) — instant load for previously-seen coins.
// Fires at T+1 s so the DB is ready. Non-blocking: serves enriched data immediately
// on next request even before the CoinGecko prefetch finishes.
setTimeout(() => {
  warmCacheFromDB().catch(e => logger.warn({ err: e }, "warmCacheFromDB failed (non-fatal)"));
}, 1_000);

// Pre-warm coin info cache with 1 batch /coins/markets call (250 coins).
// Fires at T+3 s — before the priceUpdater's first CG call — to win the
// CoinGecko rate-limit race and seed fullCache with full market data.
// Auto-retries with exponential back-off if CG returns 429.
setTimeout(() => {
  prefetchCgMarkets().catch(e => logger.warn({ err: e }, "prefetchCgMarkets failed (non-fatal)"));
}, 3_000);

// syncAllLEPairs() is intentionally NOT called at startup.
// The DB already holds LE pairs from a previous run (36 K+ rows).
// Calling it here would build 109,230 pair objects in RAM before the first
// JSON.stringify completes, causing an out-of-memory crash on every boot.
// The /api/admin/sync-le-pairs endpoint triggers it on demand when needed.

// ── Staggered background-service startup ────────────────────────────────
// All workers previously fired simultaneously, exhausting the DB connection
// pool on every boot. Each service now starts 6 s after the previous one so
// at most one worker is establishing its first DB connections at any time.
// Critical services (price updater, liquidity bot) start first; reconcilers
// and repair engines start last when the pool is under lower pressure.
const _s = (ms: number, fn: () => void, label: string) =>
  setTimeout(() => { try { fn(); } catch (e) { logger.error({ err: e }, `${label} failed to init`); } }, ms);

// Hook logger.error / logger.warn immediately so all service errors are captured.
startErrorWatcher();
// Read-only Ethereum receipts and idempotent DB reconciliation; never rebroadcast.
if (process.env.NODE_ENV === "production") {
  startSettlementRecovery(logger, invalidateMarketOrderCaches,
    () => discoverConfirmedSettlements(invalidateMarketOrderCaches));
  // WD-01: durable withdrawal resume. No-ops while withdrawals are
  // gated off; when enabled, reserved (never-transmitted) attempts left
  // by a restart are claimed and processed, broadcasting/broadcast
  // attempts are left for on-chain reconciliation, never rebroadcast.
  {
    const workerId = `resume-${process.pid}`;
    const tick = () => void resumeReservedWithdrawals(pool as any, workerId, {
      process: processWithdrawal, minConfirmations: dwMinConfirmations,
    }).then((r) => {
      if (r.resumed || r.unresolved) logger.info(r, "withdrawal resume tick");
    }).catch((err: Error) => logger.warn(
      { reason: String(err?.message).slice(0, 250) }, "withdrawal resume unavailable"));
    setInterval(tick, 60_000).unref();
    setTimeout(tick, 20_000).unref();
  }
}

// ── Process-level crash guards ────────────────────────────────────────────────
// Node.js 18+ terminates the process on unhandled rejections. Catch them here
// so we can log the cause before the watchdog restarts the server.

/** True for transient TCP/pg errors that the pool self-heals — never worth crashing for. */
function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("Connection terminated") ||
    msg.includes("ECONNRESET") ||
    msg.includes("ECONNREFUSED") ||
    msg.includes("read ETIMEDOUT") ||
    msg.includes("connection timeout") ||
    msg.includes("Connection ended unexpectedly") ||
    msg.includes("ssl routines") ||
    msg.includes("socket hang up") ||
    // Neon/Postgres kills the socket outright (compute suspend/resume, admin
    // maintenance) — the raw server error text never matches the wrappers above.
    msg.includes("administrator command")
  );
}

process.on("uncaughtException", (err) => {
  // Transient pg/TCP errors reach uncaughtException when the underlying socket
  // fires 'error' on a checked-out client that has no per-client error handler.
  // The pool discards the connection automatically; the rejected query Promise
  // already surfaced the error to the caller.  Exiting here would restart the
  // whole server for what is a recoverable network blip.
  if (isTransientNetworkError(err)) {
    try {
      logger.warn({ err: err?.message }, "Transient network error (non-fatal, process continues)");
    } catch { /* ignore */ }
    return;
  }
  try {
    logger.error({ err: { message: err?.message, stack: err?.stack } },
      "UNCAUGHT EXCEPTION — process will exit and watchdog will restart");
  } catch { /* logger may be broken — stderr fallback */ }
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  try {
    logger.error({ reason: msg }, "UNHANDLED REJECTION — logged, continuing");
  } catch { /* ignore */ }
  // Do not exit — unhandled rejections in background tasks should not crash the server.
});

// ── Heap watchdog ────────────────────────────────────────────────────────────
// Sample frequently enough to catch rapid heap growth. Request-completion logs
// above add route-pattern context when a response finishes under memory pressure.
{
  const HEAP_WARN_PCT = 0.55;
  const HEAP_ALERT_PCT = 0.7;
  const RSS_ALERT_MB = 1_500;
  const GC_COOLDOWN_MS = 120_000;
  let lastProactiveGcAt = 0;

  setInterval(() => {
    let memory = process.memoryUsage();
    const heapLimit = v8.getHeapStatistics().heap_size_limit;
    const heapRatio = memory.heapUsed / heapLimit;
    const now = Date.now();

    if (
      heapRatio >= HEAP_ALERT_PCT &&
      now - lastProactiveGcAt >= GC_COOLDOWN_MS &&
      typeof (global as any).gc === "function"
    ) {
      const beforeGcMB = Math.round(memory.heapUsed / 1024 / 1024);
      (global as any).gc();
      lastProactiveGcAt = now;
      memory = process.memoryUsage();
      logger.warn({
        heapBeforeGcMB: beforeGcMB,
        heapAfterGcMB: Math.round(memory.heapUsed / 1024 / 1024),
        heapLimitMB: Math.round(heapLimit / 1024 / 1024),
      }, "Heap watchdog triggered proactive garbage collection");
    }

    const usedMB = Math.round(memory.heapUsed / 1024 / 1024);
    const rssMB = Math.round(memory.rss / 1024 / 1024);
    const fields = {
      heapUsedMB: usedMB,
      heapLimitMB: Math.round(heapLimit / 1024 / 1024),
      heapUsedPct: Math.round((memory.heapUsed / heapLimit) * 100),
      rssMB,
      externalMB: Math.round(memory.external / 1024 / 1024),
      uptimeH: Number((process.uptime() / 3600).toFixed(2)),
    };

    if (memory.heapUsed / heapLimit >= HEAP_ALERT_PCT || rssMB >= RSS_ALERT_MB) {
      logger.error(fields, "HEAP CRITICAL — API memory use is approaching the process limit");
    } else if (memory.heapUsed / heapLimit >= HEAP_WARN_PCT) {
      logger.warn(fields, "API heap usage elevated");
    }
  }, 30_000).unref();
}

_s(    0, startHlWebSocket,            "startHlWebSocket");
_s(    0, startPriceUpdater,          "startPriceUpdater");
_s(    0, startOrderbookCandleSampler, "orderbookCandleSampler");
// Spot-only pilot: do not schedule financial engine.
// _s(6_000, startLiquidityBot,          "startLiquidityBot");
// Spot-only pilot: do not schedule financial engine.
// _s(12_000, startArbBot,               "startArbBot");
// Spot-only pilot: do not schedule financial engine.
// _s(18_000, startFuturesProfitEngine,  "startFuturesProfitEngine");
_s(24_000, startBsvChainMonitor,      "startBsvChainMonitor");
// Spot-only pilot: do not schedule financial engine.
// _s(30_000, startBsvDepositWatcher,    "startBsvDepositWatcher");
// Spot-only pilot: do not schedule financial engine.
// _s(36_000, startEvmDepositWatcher,    "startEvmDepositWatcher");
// Legacy HTLC execution watchers are not started in the escrow-only pilot.
_s(48_000, startRouteCache,           "startRouteCache");
_s(54_000, startOrderReconciler,      "startOrderReconciler");
// Spot-only pilot: do not schedule financial engine.
// _s(60_000, startAllReconcilers,       "startAllReconcilers");
_s(66_000, startExchangeApiRepairEngine, "startExchangeApiRepairEngine");
// Spot-only pilot: do not schedule financial engine.
// _s(72_000, startBsvIntentWatcher,       "startBsvIntentWatcher");
_s(78_000, startArcStatusPoller,        "startArcStatusPoller");
// Spot-only pilot: do not schedule financial engine.
// _s(84_000, startAdvancedOrderEngines,  "startAdvancedOrderEngines");
// Spot-only pilot: do not schedule financial engine.
// _s(90_000, startFundingRateEngine,     "startFundingRateEngine");
_s(96_000, startBsvMempoolWatcher,    "startBsvMempoolWatcher");
_s(102_000, startOverlayScanner,     "startOverlayScanner");
_s(108_000, startSelfDiagnostic,    "startSelfDiagnostic");

// ── DB pool keepalive ─────────────────────────────────────────────────────────
// Run a cheap SELECT 1 every 90 s to keep at least one warm connection in the
// pool and prevent Neon from suspending the compute during quiet periods.
// Without this, all 40 connections are evicted (idleTimeoutMillis=30 s) between
// long quiet stretches, causing a mass-reconnect storm on the next busy tick.
{
  const KA_INTERVAL_MS = 90_000;
  const keepaliveTick = () => {
    pool.query("SELECT 1").catch((err: Error) => {
      logger.warn({ err: err.message }, "DB keepalive ping failed — pool will reconnect on next query");
    });
    setTimeout(keepaliveTick, KA_INTERVAL_MS).unref();
  };
  setTimeout(keepaliveTick, KA_INTERVAL_MS).unref();
}

// ── CoinPaprika bulk logo seeder (fast — single HTTP call, ~9 000 coins) ─────
// Runs on every boot: fetches ALL coins from CoinPaprika, upserts image_url +
// name into coin_metadata using COALESCE so higher-quality CoinGecko data is
// never overwritten.  Clears the all-sources cache afterward so logos appear
// immediately without waiting for the 2-minute cache TTL.
_s(60_000, () => {
  (async () => {
    try {
      await ensureCoinMetadataTable();
      logger.info("coinMeta: CoinPaprika bulk import starting…");
      const result = await runCoinPaprikaImport();
      clearCoinsCache();
      clearSwapCaches(); // force LE currencies + SS pairs to re-fetch with new logos
      logger.info(result, "coinMeta: CoinPaprika import complete — caches cleared");
    } catch (e) {
      logger.warn({ err: e }, "coinMeta: CoinPaprika import failed (non-fatal)");
    }
  })();
}, "coinPaprikaSeeder");

// ── CoinGecko detail seeder (slower — rate-limited, provides descriptions) ───
// Only runs if coin_metadata has < 100 rows (first boot after table creation).
// Subsequent runs are skipped to avoid hammering the free CoinGecko API.
_s(114_000, () => {
  (async () => {
    try {
      await ensureCoinMetadataTable();
      const r = await pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM coin_metadata`);
      const count = r.rows[0]?.n ?? 0;
      if (count < 100) {
        logger.info({ count }, "coinMeta: table still sparse — running CoinGecko bulk import");
        runCoinGeckoImport({ maxBulkPages: 4, maxDetailCoins: 20 })
          .then(res => { clearCoinsCache(); logger.info(res, "coinMeta: CoinGecko import complete"); })
          .catch(e  => logger.warn({ err: e }, "coinMeta: CoinGecko import failed (non-fatal)"));
      } else {
        logger.info({ count }, "coinMeta: already populated, skipping CoinGecko boot import");
      }
    } catch (e) {
      logger.warn({ err: e }, "coinMeta: CoinGecko seeder error (non-fatal)");
    }
  })();
}, "coinGeckoSeeder");


hydrateAlertsFromDB().catch(e => logger.warn({ err: e }, "hydrateAlertsFromDB failed (non-fatal)"));

/* ── Health check — both /health and /healthz (artifact.toml uses healthz) ── */
// Seconds since this process started (used for startup grace period).
const SERVER_START_TIME = Date.now();

async function healthHandler(_req: any, res: any) {
  // During the first 15 s, report "starting" unconditionally. Background
  // services have not run their first tick yet, and a premature "dead" verdict
  // would fail deployment health checks and restart the instance. This window
  // used to be 45 s, which kept the status page on "Checks Starting" for that
  // long after every restart even though the API was already serving traffic
  // seconds in; the worker registry reports its own boot state after this.
  const uptimeSec = (Date.now() - SERVER_START_TIME) / 1000;
  if (uptimeSec < 15) {
    return res.status(200).json({
      status: "starting",
      build: buildIdentity(process.env),
      uptime: Math.floor(uptimeSec),
      timestamp: new Date().toISOString(),
      services: [],
      alerts: [],
    });
  }

  try {
    const services = [
      ...getHealthReport().map((service) => ({
        name: service.name,
        status: service.status,
        lastRunAt: service.lastRunAt?.toISOString() ?? null,
        lastSuccessAt: service.lastSuccessAt?.toISOString() ?? null,
        consecutiveFails: service.consecutiveFails,
        avgDurationMs: Math.round(service.avgDurationMs),
        staleSinceMs: service.staleSinceMs,
      })),
    ];
    const anyDead = services.some((service) => service.status === "dead");
    const anyStuck = services.some((service) => service.status === "stuck");
    const anyDegraded = services.some((service) => service.status === "degraded");
    const anyStarting = services.some((service) => service.status === "starting");
    const status = services.length === 0
      ? "unknown"
      : anyDead
        ? "outage"
        : anyStuck || anyDegraded
          ? "degraded"
          : anyStarting
            ? "unknown"
            : "ok";
    const alerts = [
      ...services.filter((service) => service.status === "dead").map((service) => `OUTAGE: ${service.name}`),
      ...services.filter((service) => service.status === "stuck").map((service) => `STUCK: ${service.name}`),
      ...services.filter((service) => service.status === "degraded").map((service) => `DEGRADED: ${service.name}`),
    ];

    if (alerts.length > 0 && Date.now() - lastHealthWarningAt >= 60_000) {
      lastHealthWarningAt = Date.now();
      logger.warn({ status, alerts, serviceCount: services.length }, "Health check: system status is not fully operational");
    }

    // Keep the process probe HTTP 200 to avoid restart loops. The JSON status
    // carries the actual service state for the public status page and monitors.
    res.status(200).json({
      status,
      build: buildIdentity(process.env),
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      services,
      alerts,
    });
  } catch (err: any) {
    // Unexpected error in health handler — log but always return 200 so the
    // deployment probe doesn't restart the instance due to a reporting bug.
    logger.warn({ err: err?.message }, "healthHandler threw unexpectedly");
    if (!res.headersSent) {
      res.status(200).json({ status: "unknown", build: buildIdentity(process.env), uptime: Math.floor(process.uptime()), timestamp: new Date().toISOString() });
    }
  }
}
// NOTE: /api/health and /api/healthz are registered BEFORE app.use("/api", router)
// further up in this file. These duplicate registrations are intentionally removed
// to avoid shadowing the correctly-ordered registrations above.

/* ── BSV chain status ─────────────────────────────────────────────────────── */
app.get("/api/bsv-status", async (_req, res) => {
  try {
    res.json(await getBsvChainStatus());
  } catch {
    res.status(500).json({ online: false, blockHeight: 0 });
  }
});

/* ── Thunderbird / Mozilla autoconfig XML ─────────────────────────────────── */
const AUTOCONFIG_XML = `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="orahdex.com">
    <domain>orahdex.com</domain>
    <displayName>OrahDEX Mail</displayName>
    <displayShortName>OrahDEX</displayShortName>

    <!-- Incoming: IMAP -->
    <incomingServer type="imap">
      <hostname>mail.orahdex.com</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>

    <!-- Outgoing: SMTP -->
    <outgoingServer type="smtp">
      <hostname>mail.orahdex.com</hostname>
      <port>465</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`;

function serveAutoconfig(_req: any, res: any) {
  res.set("Content-Type", "application/xml; charset=utf-8");
  res.set("Cache-Control", "public, max-age=86400");
  res.send(AUTOCONFIG_XML);
}

/* Standard Mozilla autoconfig path */
app.get("/.well-known/autoconfig/mail/config-v1.1.xml", serveAutoconfig);
/* Alternate path served by some mail clients */
app.get("/mail/config-v1.1.xml", serveAutoconfig);
/* Via API prefix (used by the admin panel link) */
app.get("/api/.well-known/autoconfig/mail/config-v1.1.xml", serveAutoconfig);

export default app;
