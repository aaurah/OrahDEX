import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import {
  adminCookieSecure,
  isPublicAdminAuthRoute,
} from "../src/middleware/adminPolicy.mjs";
import { AdminAuthRateLimiter } from "../src/middleware/adminAuthRateLimit.mjs";

const nodeRequire = createRequire(import.meta.url);

function compile(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
}

async function loadTypeScript(relativePath, dependencies, globals = {}) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    Buffer,
    URL,
    URLSearchParams,
    Date,
    BigInt,
    console,
    crypto,
    process: { env: {} },
    require(name) {
      return name in dependencies ? dependencies[name] : nodeRequire(name);
    },
    ...globals,
  });
  return exports;
}

function totpCode(secret, timestampMs) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const keyBytes = [];
  let bits = 0;
  let value = 0;
  for (const character of secret) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      keyBytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const step = Math.floor(timestampMs / 30_000);
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  counter.writeUInt32BE(step >>> 0, 4);
  const digest = crypto.createHmac("sha1", Buffer.from(keyBytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  const number = (
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  ) % 1_000_000;
  return number.toString().padStart(6, "0");
}

function fakeTotpPool() {
  const used = new Set();
  return {
    used,
    async connect() {
      const pending = [];
      return {
        async query(sql, params = []) {
          if (sql === "BEGIN" || sql === "COMMIT") return { rows: [] };
          if (sql === "ROLLBACK") {
            for (const key of pending) used.delete(key);
            return { rows: [] };
          }
          if (sql.includes("INSERT INTO platform_settings")) {
            const key = params[0];
            if (used.has(key)) return { rows: [] };
            used.add(key);
            pending.push(key);
            return { rows: [{ key }] };
          }
          throw new Error(`Unexpected TOTP transaction query: ${sql}`);
        },
        release() {},
      };
    },
    async query() {
      return { rows: [] };
    },
  };
}

function fakeSettingsDb(initialRows = []) {
  const rows = new Map(initialRows.map((row) => [row.key, { ...row }]));
  const matches = (row, condition) => {
    if (condition?.kind === "eq") return row.key === condition.value;
    if (condition?.kind === "like") return row.key.startsWith(condition.prefix);
    if (condition?.kind === "or") return condition.conditions.some((part) => matches(row, part));
    return true;
  };
  const db = {
    select() {
      return {
        from() {
          return {
            where(condition) {
              const selected = () => [...rows.values()].filter((row) => matches(row, condition));
              return {
                orderBy: async () => selected(),
                limit: async (limit) => selected().slice(0, limit),
              };
            },
          };
        },
      };
    },
    delete() {
      return {
        where: async (condition) => {
          if (condition?.kind === "eq") rows.delete(condition.value);
          return { rowCount: 1 };
        },
      };
    },
    insert() {
      return {
        values(record) {
          return {
            onConflictDoUpdate: async () => {
              rows.set(record.key, { key: record.key, value: record.value });
            },
          };
        },
      };
    },
  };
  return { db, rows };
}

function loadAdminAuth(db) {
  const policy = {
    ADMIN_SESSION_TTL_MS: 8 * 60 * 60 * 1000,
    canAdminSessionAccess: (session, permission) =>
      session.role === "owner" || session.permissions.includes(permission),
    isAdminSessionClaims(value) {
      return Boolean(value && typeof value.principal === "string" &&
        typeof value.role === "string" && Array.isArray(value.permissions));
    },
    isAdminSessionUnexpired(value, now = Date.now()) {
      return typeof value === "number" && Number.isFinite(value) && value > now;
    },
    requiredAdminPermission: () => "users",
  };
  return loadTypeScript("../src/middleware/adminAuth.ts", {
    "@workspace/db": { db },
    "@workspace/db/schema": { platformSettingsTable: { key: "key", value: "value", updatedAt: "updatedAt" } },
    "drizzle-orm": {
      eq: (_column, value) => ({ kind: "eq", value }),
      like: (_column, pattern) => ({ kind: "like", prefix: pattern.slice(0, -1) }),
      or: (...conditions) => ({ kind: "or", conditions }),
      desc: () => ({}),
    },
    "../lib/logger.js": { logger: { info() {}, warn() {} } },
    "./adminPolicy.mjs": policy,
  });
}

function fakeRouter() {
  const routes = new Map();
  const router = {
    get(route, ...handlers) { routes.set(`GET ${route}`, handlers.at(-1)); },
    post(route, ...handlers) { routes.set(`POST ${route}`, handlers.at(-1)); },
  };
  return { routes, express: { Router: () => router } };
}

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("admin auth paths normalize casing and trailing slashes before routing", () => {
  for (const pathName of ["/auth", "/AUTH", "/Auth/", "/AUTH/TOTP/"]) {
    assert.equal(isPublicAdminAuthRoute("post", pathName), true, pathName);
  }
  assert.equal(isPublicAdminAuthRoute("GET", "/auth"), false);
  assert.equal(isPublicAdminAuthRoute("POST", "/auth/totp/enable"), false);
});

test("admin login throttling isolates failures by client IP", () => {
  const limiter = new AdminAuthRateLimiter({
    maxFailures: 2,
    windowMs: 60_000,
    cooldownMs: 90_000,
  });
  limiter.recordFailure("192.0.2.10", 100_000);
  limiter.recordFailure("192.0.2.10", 100_001);

  assert.equal(limiter.check("192.0.2.10", 100_002).allowed, false);
  assert.equal(limiter.check("192.0.2.11", 100_002).allowed, true);
  assert.equal(limiter.check("192.0.2.10", 190_002).allowed, true);
});

test("admin cookies default to Secure outside local development and tests", () => {
  assert.equal(adminCookieSecure({ NODE_ENV: "production" }), true);
  assert.equal(adminCookieSecure({}), true);
  assert.equal(adminCookieSecure({ NODE_ENV: "development" }), false);
  assert.equal(adminCookieSecure({ NODE_ENV: "development", REPLIT_DEPLOYMENT: "1" }), true);
  assert.equal(adminCookieSecure({ NODE_ENV: "test" }), false);
});

test("TOTP accepted time steps are consumed once, including concurrent requests", async () => {
  const pool = fakeTotpPool();
  const module = await loadTypeScript("../src/lib/adminTotp.ts", {
    "@workspace/db": { pool },
    "node:crypto": crypto,
  });
  const secret = "JBSWY3DPEHPK3PXP";
  const now = 1_700_000_000_000;
  const code = totpCode(secret, now);

  const concurrent = await Promise.all([
    module.consumeAdminTotpCode(code, secret, now),
    module.consumeAdminTotpCode(code, secret, now),
  ]);
  assert.equal(concurrent.filter(Boolean).length, 1);
  assert.equal(pool.used.size, 1);
  assert.equal(await module.consumeAdminTotpCode("not-a-code", secret, now), false);
});

test("old admin session identifiers are revoked while versioned sessions remain valid", async () => {
  const oldToken = "previous-session-token";
  const legacyToken = "plaintext-legacy-session";
  const oldHash = crypto.createHash("sha256").update(oldToken).digest("hex");
  const session = { principal: "owner@example.test", role: "owner", permissions: ["*"] };
  const initialRows = [
    {
      key: `admin_session_hash:${oldHash}`,
      value: JSON.stringify({ tokenHash: oldHash, expiresAt: Date.now() + 60_000, session }),
    },
    {
      key: `admin_session:${legacyToken}`,
      value: JSON.stringify({ token: legacyToken, expiresAt: Date.now() + 60_000, session }),
    },
  ];
  const { db, rows } = fakeSettingsDb(initialRows);
  const auth = await loadAdminAuth(db);
  await auth.hydrateAdminTokens();

  assert.equal(rows.has(`admin_session_hash:${oldHash}`), false);
  assert.equal(rows.has(`admin_session:${legacyToken}`), false);
  assert.equal(await auth.getAdminSessionFromToken(oldToken), null);
  assert.equal(await auth.getAdminSessionFromToken(legacyToken), null);

  const freshToken = await auth.generateAdminToken(session);
  const saved = [...rows.values()].find((row) => row.key.startsWith("admin_session_hash:"));
  assert.equal(JSON.parse(saved.value).sessionVersion, 2);
  assert.equal((await auth.getAdminSessionFromToken(freshToken))?.principal, session.principal);

  const headerOnlyRequest = {
    cookies: {},
    headers: { "x-admin-token": freshToken },
    method: "GET",
    baseUrl: "/api/admin",
    path: "/users",
  };
  const rejected = response();
  let headerRequestReachedRoute = false;
  await auth.requireAdminToken(headerOnlyRequest, rejected, () => { headerRequestReachedRoute = true; });
  assert.equal(rejected.statusCode, 401);
  assert.equal(headerRequestReachedRoute, false);

  const cookieRequest = {
    ...headerOnlyRequest,
    cookies: { admin_session: freshToken },
    headers: {},
  };
  const accepted = response();
  let cookieRequestReachedRoute = false;
  await auth.requireAdminToken(cookieRequest, accepted, () => { cookieRequestReachedRoute = true; });
  assert.equal(accepted.statusCode, 200);
  assert.equal(cookieRequestReachedRoute, true);
});

test("developer chain routes reject unsupported IDs instead of selecting Ethereum", async () => {
  const harness = fakeRouter();
  const failDb = new Proxy({}, { get() { return () => { throw new Error("database must not be reached"); }; } });
  await loadTypeScript("../src/routes/v1.ts", {
    express: harness.express,
    "@workspace/db": { db: failDb },
    "@workspace/db/schema": { marketsTable: {}, htlcLocksTable: {}, ordersTable: {}, keepersTable: {} },
    "drizzle-orm": { eq() {}, ilike() {}, and() {}, sum() {}, sql() {}, or() {}, ne() {} },
    "../lib/logger.js": { logger: { error() {}, warn() {} } },
    "../lib/priceUpdater.js": { FALLBACK_PRICES: {}, COINGECKO_IDS: {} },
    "../lib/htlc.js": { verifySecret() { return false; } },
    "../lib/bsvNetworkConfig.js": { BSV_NET: { wocBase: "https://example.invalid" } },
  });

  const cases = [
    ["GET /tokens/:chainId", { params: { chainId: "1junk" }, query: {} }],
  ];
  for (const [route, req] of cases) {
    const res = response();
    await harness.routes.get(route)(req, res);
    assert.equal(res.statusCode, 400, route);
    assert.match(res.body.error, /chainId|chain/i, route);
  }
  const disabledQuote = response();
  await harness.routes.get("GET /quote")({
    params: {},
    query: { chainId: "999", tokenIn: "BSV", tokenOut: "USDT", amount: "1" },
  }, disabledQuote);
  assert.equal(disabledQuote.statusCode, 503, "the fabricated reference quote remains disabled for every chain");
  assert.equal(disabledQuote.body.code, "REFERENCE_ESTIMATE_DISABLED");
  assert.equal(disabledQuote.body.canExecute, false);

  // Re-audit 16 N2: swap build/simulate/allowance are hard-disabled for
  // every chain (including valid ones) and issue no calldata/approval.
  for (const [route, req] of [
    ["GET /allowance/target", { params: {}, query: { chainId: "1" } }],
    ["GET /allowance/target", { params: {}, query: {} }],
    ["POST /swap/build", { params: {}, query: {}, body: { chainId: 1, tokenIn: "USDT", tokenOut: "ETH", amount: 1 } }],
    ["POST /swap/simulate", { params: {}, query: {}, body: { chainId: 1, tokenIn: "USDT", tokenOut: "ETH", amount: 1 } }],
  ]) {
    const res = response();
    await harness.routes.get(route)(req, res);
    assert.equal(res.statusCode, 503, route);
    assert.equal(res.body.code, "V1_SWAP_DISABLED", route);
    assert.equal(res.body.data, undefined, route);
    assert.equal(res.body.recommendedAllowance, undefined, route);
    assert.equal(res.body.routerAddress, undefined, route);
  }
});

test("admin and user route guards use normalized paths and cookie-only admin sessions", async () => {
  const [adminRoutes, routeIndex, app, withdrawals] = await Promise.all([
    readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/routes/withdrawals.ts", import.meta.url), "utf8"),
  ]);
  assert.match(adminRoutes, /isPublicAdminAuthRoute\(req\.method, req\.path\)/);
  assert.match(routeIndex, /isPublicAdminAuthRoute\(req\.method, req\.path\)/);
  assert.doesNotMatch(app, /"x-admin-token"/);
  assert.doesNotMatch(withdrawals, /x-admin-token/);
  assert.match(withdrawals, /getAdminSessionFromToken\(cookieToken\)/);
  assert.match(adminRoutes, /httpOnly:\s+true/);
  assert.match(adminRoutes, /sameSite:\s+"strict"/);
  assert.match(adminRoutes, /secure:\s+adminCookieSecure\(process\.env\)/);
  assert.equal((adminRoutes.match(/consumeAdminTotpCode\(/g) ?? []).length, 5);

  const apiKeyAuthIndex = app.indexOf('app.use("/v1", apiKeyAuth);');
  const requireApiKeyIndex = app.indexOf('app.use("/v1", requireApiKey);');
  const v1RouterIndex = app.indexOf('app.use("/v1", v1Router);');
  assert.ok(apiKeyAuthIndex >= 0 && apiKeyAuthIndex < requireApiKeyIndex);
  assert.ok(requireApiKeyIndex < v1RouterIndex);
});
