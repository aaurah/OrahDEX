import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as unverified from "../src/lib/unverifiedMoneyPaths.mjs";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";
import { moneyPathStates } from "../src/lib/moneyPathState.mjs";
import * as catalogIdentity from "../src/lib/catalogIdentity.mjs";

const {
  UNVERIFIED_MONEY_PATHS,
  DISABLED_FINANCIAL_ACTIONS,
  unverifiedPathDecision,
  unverifiedMoneyPathStatus,
  classifyUnverifiedRoute,
  unverifiedMoneyPathGate,
  assertUnverifiedMoneyPathDisabled,
} = unverified;

const SURFACES = Object.keys(UNVERIFIED_MONEY_PATHS);
const ALL_FLAGS_ON = {
  TRADING_ENABLED: "true",
  DEPOSIT_CREDITING_ENABLED: "true",
  WITHDRAWALS_ENABLED: "true",
  SPOT_MAX_ORDER_NOTIONAL: "1000000",
};

function runGate(env, method, path, body) {
  const gate = unverifiedMoneyPathGate(() => env);
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  let nextCalled = false;
  gate({ method, path, body }, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

test("A1 surfaces are hard-disabled under every flag/kill/cap combination", () => {
  assert.deepEqual(SURFACES.sort(), [
    "copy-deposit", "copy-sync-price", "copy-trade", "copy-withdraw",
    "creator-trade", "handcash-pay", "liquidity-add", "options-exercise", "options-order",
    "prediction-bet", "prediction-claim",
  ]);
  const envs = [
    {}, // default off
    ALL_FLAGS_ON, // trading on, generous cap: still hard-disabled
    { ...ALL_FLAGS_ON, TRADING_KILL_SWITCH: "true" }, // kill switch on
    { TRADING_KILL_SWITCH: "true" },
    { TRADING_ENABLED: "TRUE", SPOT_MAX_ORDER_NOTIONAL: "0" },
  ];
  for (const env of envs) {
    for (const surface of SURFACES) {
      const d = unverifiedPathDecision(surface, env);
      assert.equal(d.allowed, false, `${surface} ${JSON.stringify(env)}`);
      assert.equal(d.hardDisabled, true, surface);
      assert.equal(d.code, Object.entries(UNVERIFIED_MONEY_PATHS).find(([n]) => n === surface)[1].code, surface);
      assert.equal(d.killSwitch, env.TRADING_KILL_SWITCH !== "false", surface);
    }
  }
  // Unknown surface fails closed, never open.
  assert.equal(unverifiedPathDecision("futures", ALL_FLAGS_ON).allowed, false);
  // Service-layer guard throws with the stable code.
  for (const [surface, spec] of Object.entries(UNVERIFIED_MONEY_PATHS)) {
    assert.throws(
      () => assertUnverifiedMoneyPathDisabled(surface, ALL_FLAGS_ON),
      (err) => err.message.startsWith(`${spec.code}:`),
      surface,
    );
  }
  const status = unverifiedMoneyPathStatus(ALL_FLAGS_ON);
  assert.equal(status.hardDisabled, true);
  assert.ok(status.surfaces.every((s) => s.allowed === false));
  assert.deepEqual(status.preservedExits, []); // F-04 legacy refunds gated
  assert.equal(status.legacyRefunds.allowed, false);
  // Operator panel reports the same hard-disabled state.
  const panel = moneyPathStates().find((m) => m.id === "reaudit15-a1-unverified-paths");
  assert.equal(panel.state, "hard-disabled");
});

const BLOCKED_ROUTES = [
  ["POST", "/social/trade/challenge", undefined, "CREATOR_TRADE_DISABLED"],
  ["POST", "/social/creators/0xabc/trade", undefined, "CREATOR_TRADE_DISABLED"],
  ["POST", "/liquidity", undefined, "LIQUIDITY_ADD_DISABLED"],
  ["POST", "/liquidity/challenge", { action: "add" }, "LIQUIDITY_ADD_DISABLED"],
  ["POST", "/options/order", undefined, "OPTIONS_ORDER_DISABLED"],
  ["POST", "/options/exercise/pos-1", undefined, "OPTIONS_EXERCISE_DISABLED"],
  ["POST", "/prediction/bet", undefined, "PREDICTION_BET_DISABLED"],
  ["POST", "/prediction/claim", undefined, "PREDICTION_CLAIM_DISABLED"],
  ["POST", "/copy/vaults/v1/deposit", undefined, "COPY_VAULT_DEPOSIT_DISABLED"],
  ["POST", "/copy/vaults/v1/withdraw", undefined, "COPY_VAULT_WITHDRAW_DISABLED"],
  ["POST", "/copy/vaults/v1/trade", undefined, "COPY_VAULT_TRADE_DISABLED"],
  ["POST", "/copy/vaults/v1/sync-price", undefined, "COPY_VAULT_VALUATION_DISABLED"],
];

test("gate middleware blocks every A1 mutation before handlers, in all env states", () => {
  for (const env of [{}, ALL_FLAGS_ON, { ...ALL_FLAGS_ON, TRADING_KILL_SWITCH: "true" }]) {
    for (const [method, path, body, code] of BLOCKED_ROUTES) {
      const { res, nextCalled } = runGate(env, method, path, body);
      assert.equal(res.statusCode, 503, `${method} ${path}`);
      assert.equal(res.body.code, code, `${method} ${path}`);
      assert.equal(nextCalled, false, `${method} ${path} must not reach its handler`);
    }
  }
});

test("gate classification survives case, trailing/duplicate slashes and dot segments", () => {
  const variants = [
    "/PREDICTION/BET/",
    "//prediction//bet",
    "/prediction/./bet",
    "/options/../prediction/claim",
    "/COPY/VAULTS/V1/DEPOSIT/",
    "/social/creators/0xABC/trade/",
  ];
  for (const path of variants) {
    assert.notEqual(classifyUnverifiedRoute("POST", path), null, path);
    assert.equal(runGate(ALL_FLAGS_ON, "POST", path).nextCalled, false, path);
  }
});

test("preserved exits and reads pass the A1 gate even under the kill switch", () => {
  const env = { ...ALL_FLAGS_ON, TRADING_KILL_SWITCH: "true" };
  // F-04: legacy refund exits are gated unless reconciliation evidenced.
  for (const [method, path] of [["DELETE", "/liquidity/41"], ["POST", "/options/cancel/order-1"]]) {
    const blocked = runGate(env, method, path);
    assert.equal(blocked.nextCalled, false, `${method} ${path}`);
    assert.equal(blocked.res.statusCode, 503, `${method} ${path}`);
    assert.equal(blocked.res.body.code, "LEGACY_REFUND_RECONCILIATION_REQUIRED");
    const evidenced = runGate({ ...env, LEGACY_REFUND_RECONCILIATION_EVIDENCED: "true" }, method, path);
    assert.equal(evidenced.nextCalled, true, `${method} ${path} evidenced`);
  }
  const open = [
    ["POST", "/liquidity/challenge", { action: "remove" }],
    ["GET", "/liquidity", undefined],
    ["GET", "/options/contracts", undefined],
    ["GET", "/options/positions", undefined],
    ["GET", "/prediction/rounds/BSV-USDT", undefined],
    ["GET", "/copy/vaults", undefined],
    ["GET", "/social/creators", undefined],
    ["GET", "/social/quote/0xabc", undefined],
    ["POST", "/options/contracts", undefined], // admin create, no ledger write
    ["POST", "/copy/vaults", undefined], // admin create, no ledger write
  ];
  for (const [method, path, body] of open) {
    assert.equal(classifyUnverifiedRoute(method, path, body), null, `${method} ${path}`);
    assert.equal(runGate(env, method, path, body).nextCalled, true, `${method} ${path}`);
    assert.equal(runGate({}, method, path, body).nextCalled, true, `${method} ${path} (flags off)`);
  }
});

// ── Behavioural handler tests (real route modules, DB/auth spies) ──────────

const nodeRequire = createRequire(import.meta.url);
const compile = (source) => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function load(relativePath, dependencies) {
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
    process: { env: { ...ALL_FLAGS_ON } }, // even with trading on
    require(name) {
      if (name in dependencies) return dependencies[name];
      if (name.endsWith("unverifiedMoneyPaths.mjs")) return unverified;
      if (name.endsWith("catalogIdentity.mjs")) return catalogIdentity;
      if (name.endsWith("reservedLedgerIdentity.mjs")) return reservedLedgerIdentity;
      if (name.endsWith("canonicalCredit.js")) return {
        creditBalanceCanonical: async () => { throw new Error("DB_REACHED"); },
        ensureBalanceCanonical: async () => { throw new Error("DB_REACHED"); },
        creditSeededCanonical: async () => { throw new Error("DB_REACHED"); },
      };
      if (name.endsWith("creatorProfileContext.mjs")) return {
        creatorProfileFieldsError: () => null,
        creatorProfileUpdateContext: () => ({}),
        creatorProfileDeleteContext: () => ({}),
        creatorProfileContextError: () => null,
      };
      if (name.endsWith("walletReadAccess.js")) return {
        requireWalletReadProof: () => false,
        requireAnyWalletReadProof: () => false,
      };
      if (name.endsWith("socialMutationAuth.js")) return {
        requireSocialMutationAuth: () => false,
        handleSocialChallenge: () => {},
      };
      return nodeRequire(name);
    },
  });
  return exports;
}

function makeRouterHarness() {
  const routes = new Map();
  const router = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    delete(path, ...handlers) { routes.set(`DELETE ${path}`, handlers.at(-1)); },
    patch(path, ...handlers) { routes.set(`PATCH ${path}`, handlers.at(-1)); },
  };
  return { routes, express: { Router: () => router } };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader() {},
  };
}

const WALLET = "0x1111111111111111111111111111111111111111";

test("handlers refuse A1 mutations before auth proof or DB access (no nonce burned, no ledger write)", async () => {
  const table = {};
  let dbTouched = false;
  const failDb = new Proxy({}, {
    get() {
      return () => { dbTouched = true; throw new Error("DB_REACHED"); };
    },
  });
  const drizzle = { eq() {}, and() {}, desc() {}, sql() {} };
  const logger = { error() {}, info() {}, warn() {}, debug() {} };
  let authAttempts = 0;
  const proofSpy = {
    async requireFinancialActionProof(req, res) {
      authAttempts++;
      res.status(401).json({ error: "proof" });
      return false;
    },
  };
  const cases = [];

  const creator = makeRouterHarness();
  await load("../src/routes/creatorCoins.ts", {
    express: creator.express,
    "@workspace/db": { pool: failDb },
    "../lib/logger.js": { logger },
    "../lib/walletAuth.js": {
      issueTradeChallenge: () => { throw new Error("NONCE_MINTED"); },
      verifyTradeSignature: () => { authAttempts++; throw new Error("NONCE_CONSUMED"); },
      issueCreatorProfileChallenge: () => {},
      verifyCreatorProfileSignature: () => {},
    },
    "../lib/creatorCoinReserve.mjs": {
      calcBuy() {}, calcSell() {}, assertReserveInvariant() {},
      createKeyedMutex: () => ({ run: (_key, fn) => fn() }),
    },
    "../lib/socialPostValidation.mjs": { validateImageUrl: () => null },
    "express-rate-limit": () => (_req, _res, next) => next(),
  });
  cases.push(
    [creator, "POST /social/trade/challenge", { body: {} }, "CREATOR_TRADE_DISABLED"],
    [creator, "POST /social/creators/:address/trade",
      { params: { address: WALLET }, body: { trader: WALLET, trade_type: "sell", token_amount: "1", nonce: "n", signature: "s" } },
      "CREATOR_TRADE_DISABLED"],
  );

  const liquidity = makeRouterHarness();
  await load("../src/routes/liquidity.ts", {
    express: liquidity.express,
    "@workspace/db": { pool: failDb },
    "../lib/ledger.js": {
      addLiquidity: async () => { dbTouched = true; throw new Error("DB_REACHED"); },
      removeLiquidity: async () => { throw new Error("EXIT_MUST_NOT_RUN_HERE"); },
      getLpPositions: async () => [],
      normalizeLedgerAddress: (a) => String(a).toLowerCase(),
      normalizeLiquidityAmount: (v) => String(v),
    },
    "../lib/walletAuth.js": {
      issueLiquidityChallenge: () => { throw new Error("NONCE_MINTED"); },
      verifyLiquiditySignature: () => { authAttempts++; throw new Error("NONCE_CONSUMED"); },
    },
  });
  cases.push(
    [liquidity, "POST /liquidity/challenge", { body: { action: "add" } }, "LIQUIDITY_ADD_DISABLED"],
    [liquidity, "POST /liquidity",
      { body: { walletAddress: WALLET, assetA: "BSV", assetB: "USDT", amountA: "1", amountB: "1", nonce: "n", signature: "s" }, log: logger },
      "LIQUIDITY_ADD_DISABLED"],
  );

  const options = makeRouterHarness();
  await load("../src/routes/options.ts", {
    express: options.express,
    "@workspace/db": { db: failDb, pool: failDb },
    "@workspace/db/schema": {
      optionsContractsTable: table, optionsPositionsTable: table,
      optionsOrdersTable: table, marketsTable: table,
    },
    "drizzle-orm": drizzle,
    "node:crypto": crypto,
    "../lib/logger.js": { logger },
    "../lib/optionsPricing.js": { blackScholes() {}, getTimeToExpiry: () => 1 },
    "../lib/money.js": {
      parseUnits: (v) => BigInt(String(v).replace(".", "")),
      formatUnits: (v) => String(v),
      mulPriceQty: () => 0n,
    },
    "../lib/financialActionAuth.js": proofSpy,
    "../middleware/adminAuth.js": { requireAdminToken() {} },
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
  });
  cases.push(
    [options, "POST /options/order",
      { body: { walletAddress: WALLET, contractId: "c1", side: "buy", quantity: "2", limitPremium: "1.5" }, header: () => "challenge" },
      "OPTIONS_ORDER_DISABLED"],
    [options, "POST /options/exercise/:positionId",
      { params: { positionId: "p1" }, body: { walletAddress: WALLET }, header: () => "challenge" },
      "OPTIONS_EXERCISE_DISABLED"],
  );

  const prediction = makeRouterHarness();
  await load("../src/routes/prediction.ts", {
    express: prediction.express,
    "@workspace/db": { pool: failDb },
    "../lib/logger.js": { logger },
    "../lib/priceUpdater.js": { FALLBACK_PRICES: {} },
    "../lib/financialActionAuth.js": proofSpy,
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
  });
  cases.push(
    [prediction, "POST /prediction/bet",
      { body: { roundId: "r1", symbol: "BSV-USDT", wallet: WALLET, position: "bull", amount: 5, leverage: 2 }, header: () => "challenge" },
      "PREDICTION_BET_DISABLED"],
    [prediction, "POST /prediction/claim",
      { body: { roundId: "r1", symbol: "BSV-USDT", wallet: WALLET }, header: () => "challenge" },
      "PREDICTION_CLAIM_DISABLED"],
  );

  const copy = makeRouterHarness();
  await load("../src/routes/copyTrading.ts", {
    express: copy.express,
    "@workspace/db": { db: failDb, pool: failDb },
    "@workspace/db/schema": {
      copyVaultsTable: table, copyVaultPositionsTable: table, copyVaultTradesTable: table,
    },
    "drizzle-orm": drizzle,
    "../lib/logger.js": { logger },
    "../lib/settlement.js": { buildSettlement() {} },
    "../lib/feeCollector.js": { recordPlatformFee() {} },
    "../middleware/adminAuth.js": { requireAdminToken() {}, getAdminSessionFromToken: async () => null },
    "../middleware/adminPolicy.mjs": { canAdminSessionAccess: () => false, requiredAdminPermission: () => "owner:manage" },
    "../lib/financialActionAuth.js": proofSpy,
  });
  cases.push(
    [copy, "POST /copy/vaults/:id/deposit",
      { params: { id: "v1" }, body: { followerWallet: WALLET, amountUsdt: 10 }, header: () => "challenge" },
      "COPY_VAULT_DEPOSIT_DISABLED"],
    [copy, "POST /copy/vaults/:id/withdraw",
      { params: { id: "v1" }, body: { followerWallet: WALLET, positionId: "p1" }, header: () => "challenge" },
      "COPY_VAULT_WITHDRAW_DISABLED"],
    [copy, "POST /copy/vaults/:id/trade",
      { params: { id: "v1" }, body: { symbol: "BSV-USDT", side: "sell", price: 1, quantity: 1, secret: "x" } },
      "COPY_VAULT_TRADE_DISABLED"],
    [copy, "POST /copy/vaults/:id/sync-price",
      { params: { id: "v1" }, body: { newTvl: 999999, secret: "x" }, cookies: {} },
      "COPY_VAULT_VALUATION_DISABLED"],
  );

  for (const [harness, route, req, code] of cases) {
    const res = response();
    await harness.routes.get(route)(req, res);
    assert.equal(res.statusCode, 503, route);
    assert.equal(res.body.code, code, route);
  }
  assert.equal(authAttempts, 0, "no signature proof may be verified/consumed");
  assert.equal(dbTouched, false, "no database/ledger access may happen");
});

test("financial-action challenges are not minted for disabled actions; cancel exit still binds", async () => {
  let dbTouched = false;
  const auth = await load("../src/lib/walletRequestAuth.ts", {
    "@workspace/db": {
      pool: { query: async () => { dbTouched = true; throw new Error("DB_REACHED"); } },
    },
    "./walletAuth.js": { verifyWalletMessageSignature() {} },
  });
  for (const [action, surface] of Object.entries(DISABLED_FINANCIAL_ACTIONS)) {
    const spec = Object.entries(UNVERIFIED_MONEY_PATHS).find(([name]) => name === surface)[1];
    assert.throws(
      () => auth.financialActionRequestContext({ action, wallet: WALLET }),
      (err) => err.message.startsWith(`${spec.code}:`),
      action,
    );
  }
  const cancelContext = auth.financialActionRequestContext({
    action: "options.cancel",
    orderId: "order-1",
    wallet: WALLET,
  });
  assert.equal(JSON.parse(cancelContext).action, "options.cancel");
  assert.equal(dbTouched, false);
});

test("copy orchestrator does not mirror settled fills while hard-disabled", async () => {
  let dbTouched = false;
  const failDb = new Proxy({}, {
    get() { return () => { dbTouched = true; throw new Error("DB_REACHED"); }; },
  });
  const orchestrator = await load("../src/lib/copyOrchestrator.ts", {
    "@workspace/db": { db: failDb },
    "@workspace/db/schema": { copyVaultsTable: {}, copyVaultTradesTable: {} },
    "drizzle-orm": { eq() {}, and() {}, sql() {} },
    "./logger.js": { logger: { error() {}, info() {}, warn() {}, debug() {} } },
  });
  await orchestrator.onTradeSettled({
    traderAddress: WALLET, symbol: "BSV-USDT", side: "sell",
    price: "10", quantity: "1", orderId: "o1",
  });
  assert.equal(dbTouched, false, "no vault lookup/trade insert while disabled");
});

test("ledger.addLiquidity refuses in-process before DB; removeLiquidity exit still settles exactly", async () => {
  const money = await load("../src/lib/money.ts", {});
  const canonicalCredit = await load("../src/lib/canonicalCredit.ts", {});
  const balances = new Map([[`${WALLET}|BSV`, "2"], [`${WALLET}|USDT`, "3"]]);
  const position = {
    id: 41, wallet_address: WALLET, pool_id: "BSV-USDT",
    asset_a: "BSV", asset_b: "USDT", amount_a: "1.5", amount_b: "2.5",
    lp_tokens: "1.936491673103708442", status: "active",
  };
  let connectCount = 0;
  const execute = async (sql, params = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [] };
    if (normalized.startsWith("SELECT * FROM liquidity_positions")) {
      return { rows: position.status === "active" ? [{ ...position }] : [] };
    }
    if (normalized.startsWith("UPDATE liquidity_positions SET status")) {
      position.status = "removed";
      return { rows: [] };
    }
    if (normalized.startsWith("SELECT wallet_address FROM user_balances")) {
      const [wallet, asset] = params;
      return { rows: balances.has(`${wallet}|${asset}`) ? [{ wallet_address: wallet }] : [] };
    }
    if (normalized.startsWith("UPDATE user_balances")) {
      const [wallet, asset, amount] = params;
      const key = `${wallet}|${asset}`;
      balances.set(key, money.formatUnits(
        money.parseUnits(balances.get(key) ?? "0", 18) + money.parseUnits(amount, 18), 18));
      return { rows: [] };
    }
    if (normalized.startsWith("INSERT INTO user_balances")) {
      const [wallet, asset, amount] = params;
      const key = `${wallet}|${asset}`;
      if (amount != null) {
        balances.set(key, money.formatUnits(
          money.parseUnits(balances.get(key) ?? "0", 18) + money.parseUnits(amount, 18), 18));
      } else if (!balances.has(key)) balances.set(key, "0");
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL: ${normalized}`);
  };
  const ledger = await load("../src/lib/ledger.ts", {
    "@workspace/db": {
      pool: {
        query: execute,
        async connect() { connectCount++; return { query: execute, release() {} }; },
      },
    },
    "./logger.js": { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    "./money.js": money,
    "./canonicalCredit.js": canonicalCredit,
  });

  await assert.rejects(
    ledger.addLiquidity({
      walletAddress: WALLET, poolId: "BSV-USDT",
      assetA: "BSV", assetB: "USDT", amountA: "1", amountB: "1",
    }),
    /LIQUIDITY_ADD_DISABLED/,
  );
  assert.equal(connectCount, 0, "add must refuse before opening a transaction");
  assert.equal(balances.get(`${WALLET}|BSV`), "2");
  assert.equal(balances.get(`${WALLET}|USDT`), "3");

  process.env.LEGACY_REFUND_RECONCILIATION_EVIDENCED = "true";
  const removed = await ledger.removeLiquidity({ walletAddress: WALLET, positionId: 41 });
  delete process.env.LEGACY_REFUND_RECONCILIATION_EVIDENCED;
  assert.deepEqual({ ...removed }, { assetA: "BSV", assetB: "USDT", amountA: "1.5", amountB: "2.5" });
  assert.equal(balances.get(`${WALLET}|BSV`), "3.5");
  assert.equal(balances.get(`${WALLET}|USDT`), "5.5");
  assert.equal(position.status, "removed");
});

test("gate is mounted ahead of spot gate and routers; readiness reports A1 status", async () => {
  const index = await readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8");
  const a1 = index.indexOf("router.use(unverifiedMoneyPathGate())");
  const spot = index.indexOf("router.use(spotReadinessGate(() => process.env");
  assert.ok(a1 !== -1 && spot !== -1 && a1 < spot, "A1 gate must mount first");
  const readiness = await readFile(new URL("../src/routes/tradingReadiness.ts", import.meta.url), "utf8");
  assert.match(readiness, /unverifiedPaths: unverifiedMoneyPathStatus\(process\.env\)/);
});
