import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";
import * as spotTradingFlags from "../src/lib/spotTradingFlags.mjs";
import * as dwPolicy from "../src/lib/dwPolicy.mjs";
import * as privilegedLedgerPolicy from "../src/lib/privilegedLedgerPolicy.mjs";
import * as unverifiedMoneyPaths from "../src/lib/unverifiedMoneyPaths.mjs";
import * as escrowDwR2 from "../src/lib/escrowDwR2.mjs";
import * as catalogIdentity from "../src/lib/catalogIdentity.mjs";

const nodeRequire = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function load(relativePath, dependencies, globals = {}) {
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
      if (name.endsWith("reservedLedgerIdentity.mjs")) return reservedLedgerIdentity;
      if (name.endsWith("spotTradingFlags.mjs")) return spotTradingFlags;
      if (name.endsWith("dwPolicy.mjs")) return dwPolicy;
      if (name.endsWith("privilegedLedgerPolicy.mjs")) return privilegedLedgerPolicy;
      if (name.endsWith("privilegedLedgerMutation.js")) return {
        applyPrivilegedLedgerMutation: async () => { throw new Error("DB_REACHED"); },
        debitAvailableCanonical: async () => { throw new Error("DB_REACHED"); },
        ensurePrivilegedLedgerAuditTable: async () => { throw new Error("DB_REACHED"); },
        insertPrivilegedLedgerAudit: async () => { throw new Error("DB_REACHED"); },
      };
      if (name.endsWith("unverifiedMoneyPaths.mjs")) return unverifiedMoneyPaths;
      if (name.endsWith("escrowDwR2.mjs")) return escrowDwR2;
      if (name.endsWith("catalogIdentity.mjs")) return catalogIdentity;
      if (name.endsWith("canonicalCredit.js")) return {
        creditBalanceCanonical: async () => { throw new Error("DB_REACHED"); },
        ensureBalanceCanonical: async () => { throw new Error("DB_REACHED"); },
      };
      if (name.endsWith("walletReadAccess.js")) return {
        requireWalletReadProof: () => false,
        requireAnyWalletReadProof: () => false,
      };
      if (name.endsWith("socialMutationAuth.js")) return {
        requireSocialMutationAuth: () => false,
        handleSocialChallenge: () => {},
      };
      return name in dependencies ? dependencies[name] : nodeRequire(name);
    },
    ...globals,
  });
  return exports;
}

function makeRouterHarness() {
  const routes = new Map();
  const router = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    patch(path, ...handlers) { routes.set(`PATCH ${Array.isArray(path) ? path.join("|") : path}`, handlers.at(-1)); },
  };
  return { routes, express: { Router: () => router } };
}

function unauthorizedFinancialProof() {
  return {
    async requireFinancialActionProof(req, res, walletAddress, context) {
      req.authAttempt = { walletAddress, context };
      res.status(401).json({ error: "Wallet signature proof is required." });
      return false;
    },
  };
}

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader() {},
  };
}

test("financial-action challenges bind a canonical exact action and are single-use", async () => {
  const stored = new Map();
  const pool = {
    async connect() {
      return { query: (sql, params) => pool.query(sql, params), release() {} };
    },
    async query(sql, params = []) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("COUNT(*)")) return { rows: [{ count: String(stored.size) }] };
      if (sql.startsWith("DELETE FROM platform_settings") && sql.includes("starts_with")) return { rows: [] };
      if (sql.startsWith("INSERT INTO platform_settings")) {
        stored.set(params[0], params[1]);
        return { rows: [] };
      }
      if (sql.startsWith("DELETE FROM platform_settings") && sql.includes("RETURNING value")) {
        const value = stored.get(params[0]);
        stored.delete(params[0]);
        return { rows: value ? [{ value }] : [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const auth = await load("../src/lib/walletRequestAuth.ts", {
    "@workspace/db": { pool },
    "./walletAuth.js": {
      verifyWalletMessageSignature(wallet, message, signature) {
        assert.equal(wallet, "0x1111111111111111111111111111111111111111");
        assert.equal(signature, `signed:${message}`);
      },
    },
  });

  const walletAddress = "0x1111111111111111111111111111111111111111";
  const context = auth.financialActionRequestContext({
    wallet: walletAddress,
    action: "options.cancel",
    orderId: "order-1",
  });
  assert.equal(context, JSON.stringify({
    action: "options.cancel",
    orderId: "order-1",
    wallet: walletAddress,
  }));
  // Re-audit 15 A1: hard-disabled actions must not mint a challenge.
  for (const [action, code] of [
    ["options.order", /OPTIONS_ORDER_DISABLED/],
    ["options.exercise", /OPTIONS_EXERCISE_DISABLED/],
    ["prediction.bet", /PREDICTION_BET_DISABLED/],
    ["prediction.claim", /PREDICTION_CLAIM_DISABLED/],
    ["copy.deposit", /COPY_VAULT_DEPOSIT_DISABLED/],
    ["copy.withdraw", /COPY_VAULT_WITHDRAW_DISABLED/],
  ]) {
    assert.throws(() => auth.financialActionRequestContext({
      action,
      wallet: walletAddress,
    }), code, action);
  }

  const challenge = await auth.issueWalletRequestChallenge({
    walletAddress,
    resource: "financial-action",
    method: "POST",
    context,
  });
  assert.match(challenge.message, /Action: POST \/financial-action/);
  assert.ok(challenge.message.includes(`Request: ${context}`));

  const proof = {
    walletAddress,
    resource: "financial-action",
    method: "POST",
    challengeId: challenge.challengeId,
    signature: `signed:${challenge.message}`,
    context,
  };
  await auth.verifyWalletRequestProof(proof);
  await assert.rejects(auth.verifyWalletRequestProof(proof), /expired or was already used/);

  assert.throws(() => auth.financialActionRequestContext({
    action: "admin.balance-adjust",
    wallet: walletAddress,
  }), /Unsupported financial action/);
  assert.throws(() => auth.financialActionRequestContext({
    action: "copy.deposit",
    amount: 1,
  }), /details are invalid/);
});

test("production CORS defaults do not allow localhost or Replit development origins", async () => {
  const cors = await load("../src/lib/corsOrigins.ts", {});
  const production = cors.getAllowedOrigins({
    NODE_ENV: "production",
    REPLIT_DEV_DOMAIN: "demo.replit.dev",
  });
  assert.deepEqual([...production], ["https://orahdex.com", "https://www.orahdex.com"]);

  const development = cors.getAllowedOrigins({
    NODE_ENV: "development",
    REPLIT_DEV_DOMAIN: "demo.replit.dev",
  });
  assert.equal(development.some((origin) => typeof origin !== "string" && origin.test("http://localhost:8080")), false);

  const optedInDevelopment = cors.getAllowedOrigins({
    NODE_ENV: "development",
    ALLOW_DEV_CORS_ORIGINS: "true",
    REPLIT_DEV_DOMAIN: "demo.replit.dev",
  });
  assert.ok(optedInDevelopment.includes("https://demo.replit.dev"));
  assert.ok(optedInDevelopment.some((origin) => typeof origin !== "string" && origin.test("http://localhost:8080")));
  assert.ok(optedInDevelopment.some((origin) => typeof origin !== "string" && origin.test("http://127.0.0.1:8080")));
  assert.equal(cors.getAllowedOrigins({
    NODE_ENV: "development",
    REPLIT_DEPLOYMENT: "1",
    ALLOW_DEV_CORS_ORIGINS: "true",
    REPLIT_DEV_DOMAIN: "demo.replit.dev",
  }).some((origin) => typeof origin !== "string" && origin.test("http://localhost:8080")), false);

  const explicit = cors.getAllowedOrigins({
    NODE_ENV: "production",
    ALLOWED_ORIGINS: "https://api.example.com, https://app.example.com",
  });
  assert.deepEqual([...explicit], ["https://api.example.com", "https://app.example.com"]);
  assert.throws(() => cors.getAllowedOrigins({
    NODE_ENV: "production",
    ALLOWED_ORIGINS: "https://app.example.com/path",
  }), /bare HTTP\(S\) origins/);
  assert.throws(() => cors.getAllowedOrigins({
    NODE_ENV: "production",
    ALLOWED_ORIGINS: "http://localhost:8080",
  }), /cannot include localhost/);
  assert.throws(() => cors.getAllowedOrigins({
    NODE_ENV: "development",
    ALLOWED_ORIGINS: "http://localhost:8080",
  }), /require ALLOW_DEV_CORS_ORIGINS/);
  assert.deepEqual([...cors.getAllowedOrigins({
    NODE_ENV: "development",
    ALLOW_DEV_CORS_ORIGINS: "true",
    ALLOWED_ORIGINS: "http://localhost:8080",
  })], ["http://localhost:8080"]);
});

test("options, prediction, and CopyVault mutations are hard-disabled before auth or database access (re-audit 15 A1)", async () => {
  const table = {};
  const failDb = new Proxy({}, {
    get() { return () => { throw new Error("database must not be touched before wallet proof"); }; },
  });
  const drizzle = { eq() {}, and() {}, desc() {}, sql() {} };
  const logger = { error() {}, info() {}, warn() {} };

  const optionsHarness = makeRouterHarness();
  await load("../src/routes/options.ts", {
    express: optionsHarness.express,
    "@workspace/db": { db: failDb, pool: failDb },
    "@workspace/db/schema": {
      optionsContractsTable: table, optionsPositionsTable: table,
      optionsOrdersTable: table, marketsTable: table,
    },
    "drizzle-orm": drizzle,
    "node:crypto": crypto,
    "../lib/logger.js": { logger },
    "../lib/optionsPricing.js": { blackScholes() {}, getTimeToExpiry() { return 1; } },
    "../lib/money.js": {
      parseUnits(value) { return BigInt(String(value).replace(".", "")); },
      formatUnits(value) { return String(value); },
      mulPriceQty() { return 0n; },
    },
    "../lib/financialActionAuth.js": unauthorizedFinancialProof(),
    "../middleware/adminAuth.js": { requireAdminToken() {} },
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
    });

  const optionsOrder = response();
  await optionsHarness.routes.get("POST /options/order")({
    body: {
      walletAddress: "0x1111111111111111111111111111111111111111",
      contractId: "contract-1",
      side: "buy",
      quantity: "2",
      limitPremium: "1.5",
    },
    header() { return undefined; },
  }, optionsOrder);
  assert.equal(optionsOrder.statusCode, 503);
  assert.equal(optionsOrder.body.code, "OPTIONS_ORDER_DISABLED");

  const optionsExercise = response();
  await optionsHarness.routes.get("POST /options/exercise/:positionId")({
    params: { positionId: "position-1" },
    body: { walletAddress: "0x1111111111111111111111111111111111111111" },
    header() { return undefined; },
  }, optionsExercise);
  assert.equal(optionsExercise.statusCode, 503);
  assert.equal(optionsExercise.body.code, "OPTIONS_EXERCISE_DISABLED");

  const predictionHarness = makeRouterHarness();
  await load("../src/routes/prediction.ts", {
    express: predictionHarness.express,
    "@workspace/db": { pool: failDb },
    "../lib/logger.js": { logger },
    "../lib/priceUpdater.js": { FALLBACK_PRICES: {} },
    "../lib/financialActionAuth.js": unauthorizedFinancialProof(),
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
    });
  for (const [path, body, code] of [
    ["POST /prediction/bet", {
      roundId: "round-1", symbol: "BSV-USDT", wallet: "0x1111111111111111111111111111111111111111",
      position: "bull", amount: 5, leverage: 2,
    }, "PREDICTION_BET_DISABLED"],
    ["POST /prediction/claim", {
      roundId: "round-1", symbol: "BSV-USDT", wallet: "0x1111111111111111111111111111111111111111",
    }, "PREDICTION_CLAIM_DISABLED"],
  ]) {
    const res = response();
    await predictionHarness.routes.get(path)({ body, header() { return undefined; } }, res);
    assert.equal(res.statusCode, 503, path);
    assert.equal(res.body.code, code, path);
  }

  const copyHarness = makeRouterHarness();
  await load("../src/routes/copyTrading.ts", {
    express: copyHarness.express,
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
    "../lib/financialActionAuth.js": unauthorizedFinancialProof(),
  });
  for (const [path, body, code] of [
    ["POST /copy/vaults/:id/deposit", {
      followerWallet: "0x1111111111111111111111111111111111111111", amountUsdt: 10,
    }, "COPY_VAULT_DEPOSIT_DISABLED"],
    ["POST /copy/vaults/:id/withdraw", {
      followerWallet: "0x1111111111111111111111111111111111111111", positionId: "position-1",
    }, "COPY_VAULT_WITHDRAW_DISABLED"],
  ]) {
    const res = response();
    await copyHarness.routes.get(path)({
      params: { id: "vault-1" },
      body,
      header() { return undefined; },
    }, res);
    assert.equal(res.statusCode, 503, path);
    assert.equal(res.body.code, code, path);
  }
});

test("withdrawal asset/network mismatches fail before signature checks or balance access", async () => {
  const harness = makeRouterHarness();
  let signatureChecks = 0;
  let databaseConnections = 0;
  await load("../src/routes/withdrawals.ts", {
    express: harness.express,
    "@workspace/db": {
      db: {},
      pool: { async connect() { databaseConnections++; throw new Error("unexpected database access"); } },
    },
    "@workspace/db/schema": { withdrawalRequestsTable: {}, platformSettingsTable: {} },
    "drizzle-orm": { eq() {}, desc() {} },
    "node:crypto": crypto,
    "../middleware/adminAuth.js": { requireAdminToken() {}, getAdminSessionFromToken: async () => null },
    "../middleware/adminPolicy.mjs": { canAdminSessionAccess: () => false, requiredAdminPermission: () => "owner:manage" },
    "../lib/withdrawalProcessor.js": {
      processWithdrawal() {},
      EVM_USE_TESTNET: false,
      normalizeWithdrawalAmount() { return null; },
      isSupportedWithdrawalAssetNetwork(asset, network) {
        return asset.toUpperCase() === "BSV" && network.toLowerCase() === "bsv";
      },
      normalizeWithdrawalNetwork(network) { return network.toLowerCase(); },
    },
    "../lib/withdrawalAttempts.js": {
      lockAndDailyWithdrawalUsage: async () => { throw new Error("unexpected attempt-journal access for rejected asset/network"); },
      reserveWithdrawalAttempt: async () => { throw new Error("unexpected attempt-journal access for rejected asset/network"); },
      executeClaimedWithdrawal: async () => { throw new Error("unexpected attempt-journal access for rejected asset/network"); },
      serverReconciliation: async () => { throw new Error("unexpected attempt-journal access for rejected asset/network"); },
    },
    "../lib/money.js": {
      parseUnits() { throw new Error("unexpected amount parsing for rejected asset/network"); },
      formatUnits() { throw new Error("unexpected amount formatting for rejected asset/network"); },
    },
    "../lib/exchangeHotWallet.js": { getEvmHotWalletAddress() {} },
    "../lib/bsvWallet.js": {
      getOrCreateWallet() {}, fetchWalletBalance() {},
      isBsvAddress() { return true; },
    },
    "../lib/bsvNetworkConfig.js": { BSV_NET: { isTestnet: false } },
    viem: { createPublicClient() {}, http() {} },
    "../lib/walletAuth.js": {
      issueWithdrawChallenge() {},
      verifyWithdrawSignature() { signatureChecks++; },
      issueBsvWithdrawChallenge() {},
      verifyBsvWithdrawSignature() { signatureChecks++; },
      issueSolWithdrawChallenge() {},
      verifySolWithdrawSignature() { signatureChecks++; },
    },
    "../lib/walletRequestAuth.js": { verifyWalletRequestProof() {} },
    "../lib/boundedMap.js": { BoundedMap: class extends Map { constructor(_limit) { super(); } } },
    "../lib/escrowDwR2.mjs": { WITHDRAWAL_RECORDED_MESSAGE: "Withdrawal request recorded." },
  }, { process: { env: { WITHDRAWALS_ENABLED: "true", TRADING_KILL_SWITCH: "false" } } });
  const res = response();
  await harness.routes.get("POST /withdrawals")({
    body: {
      walletAddress: "0x1111111111111111111111111111111111111111",
      asset: "USDT",
      amount: "1",
      network: "BSV",
      recipient: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      signature: "not-used",
    },
    log: { info() {}, error() {} },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Unsupported withdrawal asset\/network combination/);
  assert.equal(signatureChecks, 0);
  assert.equal(databaseConnections, 0);
});

test("withdrawal processor accepts only assets registered for the selected chain", async () => {
  const money = await load("../src/lib/money.ts", {});
  let broadcastAttempts = 0;
  const processor = await load("../src/lib/withdrawalProcessor.ts", {
    viem: {
      createPublicClient() {}, createWalletClient() {}, http() {},
      parseAbi() { return []; }, parseUnits() { return 0n; },
    },
    "viem/accounts": { privateKeyToAccount() {} },
    "./bsvWallet.js": {
      async getOrCreateWallet() { broadcastAttempts++; throw new Error("unexpected wallet access"); },
    },
    "./exchangeHotWallet.js": {},
    "./orahVault.js": {},
    "./logger.js": { logger: { info() {}, warn() {} } },
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false } },
    "./solanaWallet.js": {},
    "./money.js": money,
  });
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("ETH", "evm"), true);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("USDT", "eth"), true);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("USDT", "bnb"), true);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("BSV", "bsv-test"), true);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("SOL", "solana"), true);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("USDT", "bsv"), false);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("BSV", "eth"), false);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("ETH", "bnb"), false);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("BCH", "bch"), false);
  assert.equal(processor.isSupportedWithdrawalAssetNetwork("DOGE", "evm"), false);
  const exactUsdt = processor.normalizeWithdrawalAmount(
    "USDT",
    "eth",
    "9007199254740993.123456",
  );
  assert.equal(exactUsdt.amount, "9007199254740993.123456");
  assert.equal(exactUsdt.ledgerAmount, "9007199254740993.123456");
  assert.equal(
    exactUsdt.ledgerRaw.toString(),
    money.parseUnits("9007199254740993.123456", 18).toString(),
  );
  assert.equal(processor.normalizeWithdrawalAmount("USDT", "eth", "1.0000001"), null);
  assert.equal(processor.normalizeWithdrawalAmount("USDT", "eth", "1.2300000").amount, "1.23");
  assert.equal(processor.normalizeWithdrawalAmount("USDT", "eth", "1.2300001"), null);
  assert.equal(processor.normalizeWithdrawalAmount("USDT", "eth", 1), null);
  assert.equal(processor.normalizeWithdrawalAmount("USDT", "bsv", "1"), null);
  const oneSatoshi = processor.normalizeWithdrawalAmount("BSV", "bsv", "0.00000001");
  assert.equal(oneSatoshi.amount, "0.00000001");
  assert.equal(oneSatoshi.ledgerRaw.toString(), money.parseUnits("0.00000001", 18).toString());
  const rejected = await processor.processWithdrawal({
    asset: "USDT",
    amount: "1",
    network: "bsv",
    recipient: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
  });
  assert.equal(rejected.status, "pending");
  assert.match(rejected.note, /Unsupported asset\/network combination/);
  assert.equal(broadcastAttempts, 0);
  const tooPrecise = await processor.processWithdrawal({
    asset: "USDT",
    amount: "1.0000001",
    network: "eth",
    recipient: "0x1111111111111111111111111111111111111111",
  });
  assert.equal(tooPrecise.status, "pending");
  assert.match(tooPrecise.note, /Invalid amount for USDT precision/);
  assert.equal(broadcastAttempts, 0);
});

test("vault withdrawal errors never trigger a second hot-wallet transfer", async () => {
  const money = await load("../src/lib/money.ts", {});
  let hotWalletAttempts = 0;
  const processor = await load("../src/lib/withdrawalProcessor.ts", {
    viem: {
      createPublicClient() {}, createWalletClient() {}, http() {},
      parseAbi() { return []; }, parseUnits() { return 0n; },
    },
    "viem/accounts": { privateKeyToAccount() {} },
    "./bsvWallet.js": {},
    "./exchangeHotWallet.js": {
      async getOrCreateEvmHotWallet() {
        hotWalletAttempts++;
        throw new Error("hot wallet must not be used after vault error");
      },
    },
    "./orahVault.js": {
      isVaultConfigured() { return true; },
      async vaultWithdraw() { throw new Error("ambiguous provider error after broadcast"); },
    },
    "./logger.js": { logger: { info() {}, warn() {}, error() {} } },
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false } },
    "./solanaWallet.js": {},
    "./money.js": money,
  }, { process: { env: { WITHDRAWALS_ENABLED: "true", TRADING_KILL_SWITCH: "false" } } });

  const result = await processor.processWithdrawal({
    asset: "USDT",
    amount: "1",
    network: "eth",
    recipient: "0x1111111111111111111111111111111111111111",
  });

  assert.equal(result.status, "pending");
  assert.match(result.note, /No broadcast attempted: Vault withdrawal failed or has an uncertain outcome\. Reconcile on-chain before retrying\./);
  assert.equal(hotWalletAttempts, 0);
});
