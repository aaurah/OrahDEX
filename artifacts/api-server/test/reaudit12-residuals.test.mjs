import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";
import * as moneyPathState from "../src/lib/moneyPathState.mjs";

const compile = (source) => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function loadLib(relPath, stubs) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    BigInt,
    Buffer,
    console,
    process: { env: {} },
    setInterval,
    clearInterval,
    require(name) {
      if (name === "./moneyPathState.mjs") return moneyPathState;
      if (name in stubs) return stubs[name];
      throw new Error(`unexpected require ${name}`);
    },
  });
  return exports;
}

const dbStub = {
  db: {},
  pool: { connect: async () => { throw new Error("DB must not be touched while paused"); } },
  withDbRetry: async (fn) => fn(),
};
const schemaStub = new Proxy({}, { get: () => ({}) });
const loggerStub = { logger: Object.fromEntries(
  ["debug", "info", "warn", "error"].map((l) => [l, () => {}]),
) };

test("futures settlement mutators refuse direct calls while paused", async () => {
  const mod = await loadLib("../src/lib/futuresSettlement.ts", {
    "@workspace/db": dbStub,
    "@workspace/db/schema": schemaStub,
    "drizzle-orm": { eq: () => ({}) },
    "node:crypto": {},
    "./money.js": {
      parseUnits: () => 0n, formatUnits: () => "0", mulDiv: () => 0n,
      mulPriceQty: () => 0n, pow10: () => 1n,
    },
    "./reservedLedgerIdentity.mjs": reservedLedgerIdentity,
    "./moneyPathState.mjs": moneyPathState,
  });
  for (const fn of [
    "lockFuturesMargin", "releaseFuturesMargin", "depositToFuturesMargin",
    "openFuturesPosition", "closeFuturesPosition", "liquidateFuturesPosition",
  ]) {
    await assert.rejects(mod[fn]({}), /paused/, fn);
  }
});

test("funding settlement key is deterministic per position per 8h window", async () => {
  const mod = await loadLib("../src/lib/fundingRateEngine.ts", {
    "@workspace/db": dbStub,
    "@workspace/db/schema": schemaStub,
    "drizzle-orm": { eq: () => ({}), and: () => ({}), desc: () => ({}), inArray: () => ({}) },
    "node:crypto": {},
    "./logger.js": loggerStub,
    "./selfHealing.js": { guardedInterval: () => {} },
    "./futuresSettlement.js": { liquidateFuturesPosition: async () => {} },
    "./dbErrors.js": { isDbConnError: () => false },
  });
  const t0 = Date.UTC(2026, 11, 19, 1, 0, 0);
  const key = mod.fundingSettlementKey("BTC/USDT", "pos-1", t0);
  // Same window, later restart: identical claim key.
  assert.equal(mod.fundingSettlementKey("BTC/USDT", "pos-1", t0 + 60_000), key);
  // Next window and other position/symbol differ.
  assert.notEqual(mod.fundingSettlementKey("BTC/USDT", "pos-1", t0 + 8 * 3600_000), key);
  assert.notEqual(mod.fundingSettlementKey("BTC/USDT", "pos-2", t0), key);
  assert.notEqual(mod.fundingSettlementKey("ETH/USDT", "pos-1", t0), key);
  await assert.rejects(mod.settleFundingPayments("BTC/USDT"), /paused/);
  await assert.rejects(mod.updateFundingRate("BTC/USDT", 1, 1), /paused/);
});

test("duplicate profit-engine funding cycle is hard-disabled, canonical claim is claim-once", async () => {
  const profit = await readFile(new URL("../src/lib/futuresProfitEngine.ts", import.meta.url), "utf8");
  assert.match(profit, /permanently disabled; canonical funding settlement is fundingRateEngine/);
  assert.doesNotMatch(profit, /guardedInterval\("futures-funding"/);
  const funding = await readFile(new URL("../src/lib/fundingRateEngine.ts", import.meta.url), "utf8");
  assert.match(funding, /ON CONFLICT \(id\) DO NOTHING/);
  assert.match(funding, /fundingSettlementKey\(symbol, pos\.id, settlementNowMs\)/);
  assert.doesNotMatch(funding, /crypto\.randomUUID\(\),\s*\n\s*pos\.walletAddress/);
});

test("gated money handlers are hard-disabled at handler level, not only by route gate", async () => {
  const expectations = {
    "../src/routes/futures.ts": [
      'router.post("/futures/positions"', 'router.delete("/futures/positions/:positionId"',
      'router.post("/futures/margin/deposit"',
    ],
    "../src/routes/staking.ts": ['router.post("/staking/stake"', 'router.post("/staking/unstake/:id"'],
    "../src/routes/lpStaking.ts": ['router.post("/lp/deposit"', 'router.post("/lp/withdraw/:id"'],
    "../src/routes/p2pIntents.ts": ['router.post("/p2p/intents"', 'router.post("/p2p/intents/:id/fill"'],
    "../src/routes/advancedOrders.ts": [
      'router.post("/orders/oco"', 'router.post("/orders/trailing-stop"',
      'router.post("/orders/twap"', 'router.post("/orders/iceberg"',
    ],
  };
  for (const [file, routes] of Object.entries(expectations)) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.match(source, /const HANDLER_HARD_DISABLED: boolean = true;/, file);
    for (const route of routes) {
      const idx = source.indexOf(route);
      assert.ok(idx >= 0, `${file} ${route}`);
      const after = source.slice(idx, idx + 400);
      assert.match(after, /if \(HANDLER_HARD_DISABLED\) return res\.status\(503\)/, `${file} ${route}`);
    }
  }
});

test("liquidity/creator/P2P signature binding (behavioural, real EVM signatures)", async () => {
  const { createRequire } = await import("node:module");
  const nodeRequire = createRequire(import.meta.url);
  const boundedMapSource = await readFile(new URL("../src/lib/boundedMap.ts", import.meta.url), "utf8");
  const boundedExports = {};
  vm.runInNewContext(compile(boundedMapSource), { exports: boundedExports, console });
  const walletAuth = await loadLib("../src/lib/walletAuth.ts", {
    "node:crypto": nodeRequire("node:crypto"),
    "@noble/secp256k1": nodeRequire("@noble/secp256k1"),
    "@noble/hashes/sha3.js": nodeRequire("@noble/hashes/sha3.js"),
    "@noble/ed25519": nodeRequire("@noble/ed25519"),
    "@noble/hashes/sha2.js": nodeRequire("@noble/hashes/sha2.js"),
    "./bsvNetworkConfig.js": { BSV_NET: { p2pkhVersion: 0, wifVersion: 128 } },
    "./boundedMap.js": boundedExports,
  });
  const { generatePrivateKey, privateKeyToAccount } = nodeRequire("viem/accounts");
  const account = privateKeyToAccount(generatePrivateKey());

  // Liquidity asset-order replay must fail.
  const add = {
    walletAddress: account.address, action: "add", poolId: "ETH-USDT",
    amountA: "2", amountB: "5000", assetA: "ETH", assetB: "USDT",
  };
  const liqChallenge = walletAuth.issueLiquidityChallenge(add);
  const liqSig = await account.signMessage({ message: liqChallenge.message });
  assert.throws(() => walletAuth.verifyLiquiditySignature({
    ...add, nonce: liqChallenge.nonce, signature: liqSig, assetA: "USDT", assetB: "ETH",
  }), /assets do not match/);
  walletAuth.verifyLiquiditySignature({ ...add, nonce: liqChallenge.nonce, signature: liqSig });

  // Creator delete challenge cannot authorise update, and is single-use.
  const delChallenge = walletAuth.issueCreatorProfileChallenge({
    walletAddress: account.address, action: "delete", context: { confirm: "DELETE" },
  });
  const delSig = await account.signMessage({ message: delChallenge.message });
  assert.throws(() => walletAuth.verifyCreatorProfileSignature({
    walletAddress: account.address, nonce: delChallenge.nonce, signature: delSig, action: "update",
    context: { confirm: "DELETE" },
  }), /issued for 'delete'/);
  walletAuth.verifyCreatorProfileSignature({
    walletAddress: account.address, nonce: delChallenge.nonce, signature: delSig, action: "delete",
    context: { confirm: "DELETE" },
  });
  assert.throws(() => walletAuth.verifyCreatorProfileSignature({
    walletAddress: account.address, nonce: delChallenge.nonce, signature: delSig, action: "delete",
    context: { confirm: "DELETE" },
  }), /expired or not found/);

  // P2P targets bind full terms / fill amount.
  const base = {
    tokenIn: "USDT", tokenOut: "BSV", amountIn: "100", minAmountOut: "5",
    price: "20", fiat: "USD", paymentMethods: "bank", terms: "private:0xabc", ttlMs: 3600000,
  };
  const target = walletAuth.hashP2PPostTarget(base);
  for (const change of [{ price: "21" }, { fiat: "EUR" }, { terms: "" }, { ttlMs: 7200000 }]) {
    assert.notEqual(walletAuth.hashP2PPostTarget({ ...base, ...change }), target);
  }
  assert.notEqual(
    walletAuth.hashP2PFillTarget({ intentId: "id-1", amountOut: "5" }),
    walletAuth.hashP2PFillTarget({ intentId: "id-1", amountOut: "6" }),
  );
});
