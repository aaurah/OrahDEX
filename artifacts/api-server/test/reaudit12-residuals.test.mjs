import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";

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
    require(name) {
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
  assert.match(funding, /fundingSettlementKey\(symbol, pos\.id, Date\.now\(\)\)/);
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
