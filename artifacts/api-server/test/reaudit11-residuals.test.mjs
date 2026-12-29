import assert from "node:assert/strict";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import {
  assertLedgerIdentityAllowed,
  isRecognisedWalletFormat,
} from "../src/lib/reservedLedgerIdentity.mjs";
import {
  canAdminSessionAccess,
  requiredAdminPermission,
} from "../src/middleware/adminPolicy.mjs";

const nodeRequire = createRequire(import.meta.url);
const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

async function loadTs(rel, dependencies, globals = {}) {
  const source = await readFile(new URL(rel, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports, Buffer, console, process: { env: {} }, setTimeout, clearTimeout,
    require(name) { return name in dependencies ? dependencies[name] : nodeRequire(name); },
    ...globals,
  });
  return exports;
}

const EVM = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("recognised wallet formats accepted, reserved/garbage rejected", () => {
  for (const ok of [EVM, "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
    "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    "11111111111111111111111111111111"]) {
    assert.equal(isRecognisedWalletFormat(ok), true, ok);
    assert.doesNotThrow(() => assertLedgerIdentityAllowed(ok));
  }
  for (const bad of ["BOT_LIQUIDITY_ENGINE", "bot_arb_engine", "EXCHANGE_TREASURY",
    "not-a-wallet", "", " 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ", null, 42]) {
    assert.throws(() => assertLedgerIdentityAllowed(bad), /RESERVED|UNSUPPORTED/, String(bad));
  }
  assert.doesNotThrow(() =>
    assertLedgerIdentityAllowed("BOT_LIQUIDITY_ENGINE", { allowReservedSystemIdentity: true }));
});

test("every ledger mutator rejects reserved/garbage before touching DB", async () => {
  let dbCalls = 0;
  const dbStub = { query: async () => { dbCalls++; throw new Error("DB_REACHED"); },
    connect: async () => { dbCalls++; throw new Error("DB_REACHED"); } };
  const ledger = await loadTs("../src/lib/ledger.ts", {
    "@workspace/db": { pool: dbStub },
    "./logger.js": { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    "./reservedLedgerIdentity.mjs": await import("../src/lib/reservedLedgerIdentity.mjs"),
    "./unverifiedMoneyPaths.mjs": await import("../src/lib/unverifiedMoneyPaths.mjs"),
    "./spotTradingFlags.mjs": await import("../src/lib/spotTradingFlags.mjs"),
    "./dwPolicy.mjs": await import("../src/lib/dwPolicy.mjs"),
    "./money.js": await loadTs("../src/lib/money.ts", {}),
    "./canonicalCredit.js": {
      creditBalanceCanonical: async () => { throw new Error("DB_REACHED"); },
      ensureBalanceCanonical: async () => { throw new Error("DB_REACHED"); },
    },
  });
  const calls = [
    () => ledger.creditAvailable("BOT_LIQUIDITY_ENGINE", "USDT", "1"),
    () => ledger.debitAvailable("EXCHANGE_TREASURY", "USDT", "1"),
    () => ledger.lockForOrder({ walletAddress: "garbage", asset: "USDT", amount: "1" }),
    () => ledger.unlockFunds({ walletAddress: "BOT_ARB_ENGINE", asset: "USDT", amount: "1" }),
    () => ledger.addLiquidity({ walletAddress: "BOT_LIQUIDITY_ENGINE", poolId: "p",
      assetA: "BSV", assetB: "USDT", amountA: "1", amountB: "1" }),
    () => ledger.removeLiquidity({ walletAddress: "garbage", positionId: 1 }),
    () => ledger.settleSwap({ walletAddress: "BOT_LIQUIDITY_ENGINE", assetIn: "USDT",
      assetOut: "BSV", amountIn: "1", amountOut: "1", minAmountOut: "1" }),
    () => ledger.settleTrade({ buyerAddress: "BOT_LIQUIDITY_ENGINE", sellerAddress: EVM,
      baseAsset: "BSV", quoteAsset: "USDT", amount: "1", price: "1", isBotBuyer: false }),
    () => ledger.settleTrade({ buyerAddress: EVM, sellerAddress: "BOT_ARB_ENGINE",
      baseAsset: "BSV", quoteAsset: "USDT", amount: "1", price: "1", isBotSeller: true }),
  ];
  for (const call of calls) {
    await assert.rejects(call(), /RESERVED|UNSUPPORTED|bot flag|LEGACY_REFUND_RECONCILIATION_REQUIRED/);
  }
  assert.equal(dbCalls, 0, "rejection must happen before any DB access");
});

test("liquidity and creator-coin routes reject non-EVM/unsigned debits", async () => {
  const liquidity = await readFile(new URL("../src/routes/liquidity.ts", import.meta.url), "utf8");
  assert.match(liquidity, /UNSUPPORTED_WALLET_FORMAT/);
  assert.doesNotMatch(liquidity, /if \(isEvmAddress\(walletAddress\)\)/);
  const creator = await readFile(new URL("../src/routes/creatorCoins.ts", import.meta.url), "utf8");
  assert.doesNotMatch(creator, /isInternalEvmWallet/);
  assert.match(creator, /verifyTradeSignature/);
});

test("developer api grant cannot read or write /api-config", () => {
  const developer = { principal: "dev", role: "developer", permissions: ["api", "contracts", "reports"] };
  const admin = { principal: "adm", role: "admin", permissions: ["api"] };
  const owner = { principal: "own", role: "owner", permissions: [] };
  for (const [method, path] of [["GET", "/api-config"], ["PUT", "/api-config"],
    ["POST", "/api-config/reset"]]) {
    const required = requiredAdminPermission(method, path);
    assert.equal(required, "api:admin", `${method} ${path}`);
    assert.equal(canAdminSessionAccess(developer, required), false);
    assert.equal(canAdminSessionAccess(admin, required), true);
    assert.equal(canAdminSessionAccess(owner, required), true);
  }
});

test("real-key EVM deposit verification derives address from decrypted key", async () => {
  const secp = nodeRequire("@noble/secp256k1");
  const { keccak_256 } = nodeRequire("@noble/hashes/sha3.js");
  const secret = "test-only-evm-secret";
  const privateKey = "0x" + "11".repeat(32);
  const pub = secp.getPublicKey(Buffer.from(privateKey.slice(2), "hex"), false);
  const address = "0x" + Buffer.from(keccak_256(pub.slice(1)).slice(-20)).toString("hex");
  // Encrypt exactly as production v2: salt:iv:tag:ciphertext, scrypt(secret, salt).
  const salt = randomBytes(32);
  const key = scryptSync(secret, salt, 32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(privateKey, "utf8"), cipher.final()]);
  const stored = [salt, iv, cipher.getAuthTag(), enc].map(b => b.toString("hex")).join(":");

  const mod = await loadTs("../src/lib/depositAddresses.ts", {
    "@workspace/db": { pool: { query: async () => { throw new Error("no DB in this test"); } } },
    "./reservedLedgerIdentity.mjs": await import("../src/lib/reservedLedgerIdentity.mjs"),
    "./spotTradingFlags.mjs": await import("../src/lib/spotTradingFlags.mjs"),
    "./dwPolicy.mjs": await import("../src/lib/dwPolicy.mjs"),
    "./escrowDwR2.mjs": await import("../src/lib/escrowDwR2.mjs"),
    "./canonicalCredit.js": { creditBalanceCanonical: async () => { throw new Error("no DB in this test"); } },
  }, { process: { env: { EVM_WALLET_SECRET: secret } } });

  assert.equal(mod.verifyDepositKeyMatchesAddress(stored, address), true);
  assert.equal(mod.verifyDepositKeyMatchesAddress(stored, EVM), false);
  assert.equal(mod.verifyDepositKeyMatchesAddress("garbage", address), false);
});

test("symbol regex accepts catalogue tickers, rejects injection shapes", async () => {
  const orders = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.match(orders, /\[A-Z0-9\]\[A-Z0-9\._-\]\{0,23\}\\\/\[A-Z0-9\]\[A-Z0-9\._-\]\{0,23\}/);
  const re = /^[A-Z0-9][A-Z0-9._-]{0,23}\/[A-Z0-9][A-Z0-9._-]{0,23}$/;
  for (const ok of ["BTC/USDT", "BTC/USDT-PERP", "1000SHIB/USDT", "ABC.DEF/USDT", "A_B/USDT"]) {
    assert.equal(re.test(ok), true, ok);
  }
  for (const bad of ["btc/usdt", "BTC USDT", "BTC/USDT;DROP", "/USDT", "BTC/", "BTC//USDT"]) {
    assert.equal(re.test(bad), false, bad);
  }
});

test("paused funding settlement refuses direct calls", async () => {
  const source = await readFile(new URL("../src/lib/fundingRateEngine.ts", import.meta.url), "utf8");
  assert.match(source, /import \{ FUTURES_SETTLEMENT_ACTIVE \} from ".\/moneyPathState\.mjs";/);
  const state = await readFile(new URL("../src/lib/moneyPathState.mjs", import.meta.url), "utf8");
  assert.match(state, /export const FUTURES_SETTLEMENT_ACTIVE = false;/);
  const settle = source.slice(source.indexOf("export async function settleFundingPayments"));
  assert.match(settle.slice(0, 400), /if \(!FUTURES_SETTLEMENT_ACTIVE\)/);
});
