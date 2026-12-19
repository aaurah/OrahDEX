import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as moneyPathState from "../src/lib/moneyPathState.mjs";

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(apiRoot, relativePath), "utf8");
const nodeRequire = createRequire(import.meta.url);

function loadTsModule(relativePath, dependencies) {
  const compiled = ts.transpileModule(readSource(relativePath), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    process: { env: {} },
    BigInt,
    Date,
    require(name) {
      return name in dependencies ? dependencies[name] : nodeRequire(name);
    },
  });
  return exports;
}

function loadSettlementModules() {
  const counters = { dbReads: 0, dbWrites: 0, sqlQueries: 0, connects: 0, intervals: 0 };
  const db = {
    select() {
      counters.dbReads++;
      throw new Error("DB_READ_REACHED");
    },
    insert() {
      counters.dbWrites++;
      throw new Error("DB_WRITE_REACHED");
    },
    update() {
      counters.dbWrites++;
      throw new Error("DB_WRITE_REACHED");
    },
  };
  const pool = {
    async query() {
      counters.sqlQueries++;
      throw new Error("SQL_QUERY_REACHED");
    },
    async connect() {
      counters.connects++;
      throw new Error("DB_CONNECT_REACHED");
    },
  };
  const dependencies = {
    "@workspace/db": { db, pool, withDbRetry: async (fn) => fn() },
    "@workspace/db/schema": new Proxy({}, { get: (_target, key) => ({ name: String(key) }) }),
    "drizzle-orm": {
      eq: (...args) => args,
      and: (...args) => args,
      desc: (...args) => args,
      inArray: (...args) => args,
    },
    "./logger.js": { logger: { info() {}, warn() {}, error() {} } },
    "./selfHealing.js": {
      guardedInterval() { counters.intervals++; },
      withRetry: async (fn) => fn(),
    },
    "./futuresSettlement.js": {
      async liquidateFuturesPosition() {
        counters.sqlQueries++;
        throw new Error("LIQUIDATION_REACHED");
      },
    },
    "./dbErrors.js": { isDbConnError: () => false },
    "./money.js": loadTsModule("src/lib/money.ts", {}),
    "./moneyPathState.mjs": moneyPathState,
    "./reservedLedgerIdentity.mjs": { assertLedgerIdentityAllowed() {} },
  };
  return {
    counters,
    funding: loadTsModule("src/lib/fundingRateEngine.ts", dependencies),
    profits: loadTsModule("src/lib/futuresProfitEngine.ts", dependencies),
    futures: loadTsModule("src/lib/futuresSettlement.ts", dependencies),
  };
}

test("legacy bridge status reads cannot change lock records or credit balances", () => {
  const source = readSource("src/routes/bridge.ts");
  const routeStart = source.indexOf('router.get("/htlc/:id"');
  const routeEnd = source.indexOf('router.post("/htlc/:id/cancel"', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const statusRoute = source.slice(routeStart, routeEnd);

  assert.match(statusRoute, /db\.select\(\)\.from\(htlcLocksTable\)/);
  assert.doesNotMatch(statusRoute, /db\.update|pool\.connect|creditConfirmed|checkHtlcFunding/);
  assert.match(statusRoute, /settlementPaused:\s*true/);
  assert.match(statusRoute, /recoveryNotice:/);
  assert.match(statusRoute, /id:\s*lock\.id/);
  assert.match(statusRoute, /htlcAddress:\s*lock\.htlcAddress/);
  assert.match(statusRoute, /fundingTxid:\s*lock\.fundingTxid/);
  assert.doesNotMatch(statusRoute, /secret\s*:\s*|secretHash\s*:|redeemScript\s*:/);
});

test("legacy BSV HTLC watchers and generic escrow release stay disabled", () => {
  const watcher = readSource("src/lib/htlcWatcher.ts");
  assert.match(watcher, /const HTLC_WATCHER_AUTOMATION_ENABLED = false/);
  assert.match(watcher, /if \(!HTLC_WATCHER_AUTOMATION_ENABLED\)\s*\{\s*logger\.warn[\s\S]*?return;\s*\}\s*logger\.info/);
  assert.match(watcher, /if \(!HTLC_WATCHER_AUTOMATION_ENABLED\) \{\s*throw new Error/);

  const relayer = readSource("src/lib/escrowRelayer.ts");
  const releaseStart = relayer.indexOf("export async function releaseEscrow(");
  const releaseEnd = relayer.indexOf("\n}\n", releaseStart);
  assert.ok(releaseStart >= 0 && releaseEnd > releaseStart);
  const releaseBody = relayer.slice(releaseStart, releaseEnd);
  assert.match(releaseBody, /ok:\s*false/);
  assert.match(releaseBody, /Automatic release of legacy generic escrow deposits is disabled/);
  assert.doesNotMatch(releaseBody, /sendTransaction|writeContract/);
});

test("legacy BSV cancellation fails before any database read or status change", () => {
  const source = readSource("src/routes/bsvIntent.ts");
  assert.match(source, /const BSV_HTLC_INTENTS_ENABLED = false/);
  const routeStart = source.indexOf('router.delete("/bsv-intent/:id"');
  const route = source.slice(routeStart);
  const guardAt = route.indexOf("if (!BSV_HTLC_INTENTS_ENABLED)");
  const queryAt = route.indexOf(".select()");
  assert.ok(routeStart >= 0 && guardAt >= 0 && queryAt > guardAt);
  assert.match(route.slice(guardAt, queryAt), /status\(503\)/);
  assert.match(route.slice(guardAt, queryAt), /no intent status changed/i);
});

test("legacy v1 bridge handlers are deleted and routes fail closed with 503", () => {
  const source = readSource("src/routes/v1.ts");
  assert.doesNotMatch(source, /legacyBridgeUnavailable|redeemScript|verifySecret/);
  for (const marker of ["/bridge/reveal", "/bridge/redeem", "/bridge/refund", "/bridge/relay"]) {
    assert.ok(source.includes(`"${marker}"`), `missing fail-closed route ${marker}`);
  }
  assert.match(source, /router\.get\("\/bridge\/:lockId"/);
  assert.match(source, /status\(503\)/);
});

test("paused cross-chain UI cannot send or present legacy statuses as completed", () => {
  const source = readFileSync(
    path.resolve(apiRoot, "../bsv-dex/src/components/trading/CrossChainSwapPanel.tsx"),
    "utf8",
  );
  assert.match(source, /const CROSS_CHAIN_INTENTS_ENABLED = false/);
  assert.match(source, /Legacy status — verify on-chain/);
  assert.match(source, /do not send new BSV to it/i);
  assert.match(source, /CROSS_CHAIN_INTENTS_ENABLED && isOrahWallet/);
  assert.match(source, /CROSS_CHAIN_INTENTS_ENABLED && refundable/);
});

test("cross-chain spot fills fail before any ledger mutation or BSV broadcast", () => {
  const source = readSource("src/lib/spotSettlement.ts");
  const rejectAt = source.indexOf("if (isCrossChain)");
  const ledgerAt = source.indexOf("await settleTrade(");
  const broadcastAt = source.indexOf("await broadcastSettlement(");
  assert.ok(rejectAt >= 0 && ledgerAt > rejectAt && broadcastAt > rejectAt);
  assert.match(source.slice(rejectAt, ledgerAt), /CROSS_CHAIN_HTLC_ERROR/);
  assert.doesNotMatch(source, /buildHtlc|registerHtlc|registerHtlcWatcher/);
});

test("disabled funding and futures settlement exports refuse direct calls before database access", async () => {
  const { counters, funding, profits, futures } = loadSettlementModules();
  const calls = [
    () => funding.updateFundingRate("BSV/USDT", 14, 14),
    () => funding.settleFundingPayments("BSV/USDT"),
    () => funding.settleFundingPayments("BSV/USDT"),
    () => futures.lockFuturesMargin("0x1111111111111111111111111111111111111111", "1"),
    () => futures.releaseFuturesMargin("0x1111111111111111111111111111111111111111", "1"),
    () => futures.depositToFuturesMargin("0x1111111111111111111111111111111111111111", "1"),
    () => futures.openFuturesPosition({
      walletAddress: "0x1111111111111111111111111111111111111111",
      symbol: "BSV/USDT-PERP",
      side: "long",
      leverage: 2,
      margin: "1",
      quantity: "1",
      entryPrice: "14",
      fundingRef: "test-funding-reference",
    }),
    () => futures.closeFuturesPosition({ positionId: "position-1", markPrice: "14" }),
    () => futures.liquidateFuturesPosition("position-1", "14"),
  ];

  for (const call of calls) {
    await assert.rejects(call(), /paused|disabled/i);
  }

  funding.startFundingRateEngine();
  profits.startFuturesProfitEngine();
  assert.deepEqual(counters, { dbReads: 0, dbWrites: 0, sqlQueries: 0, connects: 0, intervals: 0 });
});

test("funding periods have persisted claim keys and the duplicate profit cycle stays inert", () => {
  const { funding } = loadSettlementModules();
  const windowMs = 8 * 60 * 60 * 1000;
  const windowStart = 1_800_000_000_000 - (1_800_000_000_000 % windowMs);

  assert.equal(
    funding.fundingSettlementKey("BSV/USDT", "position-1", windowStart + 10),
    funding.fundingSettlementKey("BSV/USDT", "position-1", windowStart + windowMs - 1),
  );
  assert.notEqual(
    funding.fundingSettlementKey("BSV/USDT", "position-1", windowStart + 10),
    funding.fundingSettlementKey("BSV/USDT", "position-1", windowStart + windowMs),
  );

  const fundingSource = readSource("src/lib/fundingRateEngine.ts");
  assert.match(fundingSource, /ON CONFLICT \(id\) DO NOTHING/);
  assert.match(fundingSource, /if \(claim\.rows\.length === 0\) continue/);
  const schemaSource = readFileSync(
    path.resolve(apiRoot, "../../lib/db/src/schema/fundingRates.ts"),
    "utf8",
  );
  const paymentSchemaStart = schemaSource.indexOf("export const fundingPaymentsTable");
  assert.ok(paymentSchemaStart >= 0);
  assert.match(schemaSource.slice(paymentSchemaStart), /id: text\("id"\)\.primaryKey\(\)/);
  const transactionStart = fundingSource.indexOf('await client.query("BEGIN")');
  const claimInsert = fundingSource.indexOf("INSERT INTO funding_payments");
  const marginUpdate = fundingSource.indexOf("UPDATE futures_positions");
  const transactionCommit = fundingSource.indexOf('await client.query("COMMIT")', marginUpdate);
  assert.ok(transactionStart >= 0 && claimInsert > transactionStart);
  assert.ok(marginUpdate > claimInsert && transactionCommit > marginUpdate);

  const profitSource = readSource("src/lib/futuresProfitEngine.ts");
  const fundingCycleStart = profitSource.indexOf("async function runFundingCycle");
  const fundingCycleEnd = profitSource.indexOf("\n}", fundingCycleStart);
  assert.ok(fundingCycleStart >= 0 && fundingCycleEnd > fundingCycleStart);
  const fundingCycle = profitSource.slice(fundingCycleStart, fundingCycleEnd);
  assert.match(fundingCycle, /permanently disabled/);
  assert.match(fundingCycle, /return;/);
  assert.doesNotMatch(fundingCycle, /pool\.query|setSetting|liquidateFuturesPosition/);
  assert.match(profitSource, /async function runLiquidationCycle\(\): Promise<void> \{\s*if \(!FUTURES_SETTLEMENT_ACTIVE\) return;/);
});
