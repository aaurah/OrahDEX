import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

function makeRouterHarness() {
  const routes = new Map();
  const middleware = [];
  const router = {
    use(...handlers) { middleware.push(handlers.at(-1)); },
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    put(path, ...handlers) { routes.set(`PUT ${path}`, handlers.at(-1)); },
    patch(path, ...handlers) { routes.set(`PATCH ${path}`, handlers.at(-1)); },
    delete(path, ...handlers) { routes.set(`DELETE ${path}`, handlers.at(-1)); },
  };
  return { routes, middleware, express: { Router: () => router } };
}

function queryReturning(rows) {
  const query = {
    from() { return query; },
    where() { return query; },
    orderBy() { return query; },
    limit() { return query; },
    then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
  };
  return query;
}

async function loadRouter(relativePath, rows = []) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const harness = makeRouterHarness();
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const dependencies = {
    express: harness.express,
    "@workspace/db": { db: { select: () => queryReturning(rows) } },
    "@workspace/db/schema": new Proxy({}, { get: (_target, key) => ({ key }) }),
    "drizzle-orm": {
      eq: () => ({}), and: () => ({}), desc: () => ({}), inArray: () => ({}),
      count: () => ({}), sql: () => ({}),
    },
    "../lib/logger.js": { logger },
    "../lib/walletAuth.js": {
      issueStakeChallenge() {},
      verifyStakeSignature() {},
      issueP2PChallenge() {},
      verifyP2PSignature() {},
      hashP2PPostTarget() { return ""; },
    },
    "../lib/futuresSettlement.js": {
      openFuturesPosition() {},
      closeFuturesPosition() {},
      depositToFuturesMargin() {},
      getFuturesMarginBalance() {},
      computeLiquidationPrice() {},
    },
    "../lib/fundingVerifier.js": { verifyAndLockFunding() {} },
    "../lib/reservedLedgerIdentity.mjs": { isReservedLedgerIdentity: () => false },
    "../lib/hyperliquid.js": { fetchHlMarkets: async () => [] },
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
    "../lib/internalEvmWallet.js": { isInternalEvmWallet: () => false },
  };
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
  });
  return { exports, ...harness };
}

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set() {},
    setHeader() {},
  };
}

function runMiddleware(middleware, { method, path, body = {} }) {
  const res = response();
  let nextCalled = false;
  middleware({ method, path, body }, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

test("staking and LP write routes fail closed before route handlers", async () => {
  const staking = await loadRouter("../src/routes/staking.ts");
  const lp = await loadRouter("../src/routes/lpStaking.ts");

  for (const path of ["/staking/challenge", "/staking/stake", "/staking/unstake/position-1", "/STAKING/STAKE", "/staking/stake/", "/Staking/Unstake/position-1/"]) {
    const { res, nextCalled } = runMiddleware(staking.middleware[0], { method: "POST", path });
    assert.equal(res.statusCode, 503, path);
    assert.match(res.body.code, /STAKING_SETTLEMENT_UNAVAILABLE/);
    assert.equal(nextCalled, false, "blocked staking writes must not reach their handlers");
  }

  for (const path of ["/lp/deposit", "/lp/withdraw/position-1", "/LP/DEPOSIT", "/lp/deposit/", "/Lp/Withdraw/position-1/"]) {
    const { res, nextCalled } = runMiddleware(lp.middleware[0], { method: "POST", path });
    assert.equal(res.statusCode, 503, path);
    assert.match(res.body.code, /LP_SETTLEMENT_UNAVAILABLE/);
    assert.equal(nextCalled, false, "blocked LP writes must not reach their handlers");
  }
});

test("futures order, margin, and close mutations fail closed", async () => {
  const futures = await loadRouter("../src/routes/futures.ts");
  for (const [method, path] of [
    ["POST", "/futures/positions"],
    ["DELETE", "/futures/positions/position-1"],
    ["POST", "/futures/margin/deposit"],
    ["POST", "/FUTURES/POSITIONS"],
    ["DELETE", "/FUTURES/POSITIONS/position-1/"],
    ["POST", "/Futures/Margin/Deposit/"],
  ]) {
    const { res, nextCalled } = runMiddleware(futures.middleware[0], { method, path });
    assert.equal(res.statusCode, 503, `${method} ${path}`);
    assert.equal(res.body.code, "FUTURES_SETTLEMENT_UNAVAILABLE");
    assert.equal(nextCalled, false);
  }
  assert.equal(runMiddleware(futures.middleware[0], { method: "GET", path: "/futures/positions" }).nextCalled, true);
});

test("futures funding and liquidation background workers stay stopped", async () => {
  const source = await readFile(new URL("../src/lib/futuresProfitEngine.ts", import.meta.url), "utf8");
  const start = source.slice(source.indexOf("export function startFuturesProfitEngine"));
  const guard = start.indexOf("if (!FUTURES_SETTLEMENT_ACTIVE)");
  const scheduler = start.indexOf("guardedInterval(");
  assert.notEqual(guard, -1);
  assert.notEqual(scheduler, -1);
  assert.ok(guard < scheduler, "the disabled guard must return before registering either worker");
  assert.match(source, /import \{ FUTURES_SETTLEMENT_ACTIVE \} from ".\/moneyPathState\.mjs";/);
});

test("funding rate engine stays stopped until futures settlement is verified", async () => {
  const source = await readFile(new URL("../src/lib/fundingRateEngine.ts", import.meta.url), "utf8");
  const start = source.slice(source.indexOf("export function startFundingRateEngine"));
  const guard = start.indexOf("if (!FUTURES_SETTLEMENT_ACTIVE)");
  const scheduler = start.indexOf("guardedInterval(");
  assert.notEqual(guard, -1);
  assert.notEqual(scheduler, -1);
  assert.ok(guard < scheduler, "the disabled guard must return before registering the funding worker");
  assert.match(source, /import \{ FUTURES_SETTLEMENT_ACTIVE \} from ".\/moneyPathState\.mjs";/);
});

test("P2P posting and fill challenges are blocked while cancellation remains reachable", async () => {
  const p2p = await loadRouter("../src/routes/p2pIntents.ts");
  for (const request of [
    { method: "POST", path: "/p2p/challenge", body: { action: "post" } },
    { method: "POST", path: "/p2p/challenge", body: { action: "fill" } },
    { method: "POST", path: "/p2p/intents" },
    { method: "POST", path: "/p2p/intents/intent-1/fill" },
    { method: "POST", path: "/P2P/INTENTS" },
    { method: "POST", path: "/p2p/intents/" },
    { method: "POST", path: "/P2P/INTENTS/intent-1/FILL/" },
  ]) {
    const { res, nextCalled } = runMiddleware(p2p.middleware[0], request);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "P2P_SETTLEMENT_UNAVAILABLE");
    assert.equal(nextCalled, false);
  }
  assert.equal(
    runMiddleware(p2p.middleware[0], { method: "DELETE", path: "/p2p/intents/intent-1" }).nextCalled,
    true,
    "existing intent cancellation remains available",
  );
});

test("legacy staking and LP records remain visible but are non-funded", async () => {
  const staking = await loadRouter("../src/routes/staking.ts", [{ id: "s1", status: "active", amount: "5" }]);
  const stakingRes = response();
  await staking.routes.get("GET /staking/positions")(
    { query: { walletAddress: "0xabc" }, log: { error() {} } },
    stakingRes,
  );
  assert.equal(stakingRes.body[0].simulation, true);
  assert.equal(stakingRes.body[0].funded, false);
  assert.equal(stakingRes.body[0].claimable, false);
  assert.equal(stakingRes.body[0].canUnstake, false);
  assert.equal(stakingRes.body[0].legacyStatus, "active");

  const lp = await loadRouter("../src/routes/lpStaking.ts", [{ id: "l1", status: "active", amount: "2" }]);
  const lpRes = response();
  await lp.routes.get("GET /lp/positions")(
    { query: { walletAddress: "0xabc" }, log: { error() {} } },
    lpRes,
  );
  assert.equal(lpRes.body[0].simulation, true);
  assert.equal(lpRes.body[0].funded, false);
  assert.equal(lpRes.body[0].claimable, false);
  assert.equal(lpRes.body[0].canWithdraw, false);
  assert.equal(lpRes.body[0].legacyStatus, "active");
});

test("legacy futures positions remain visible without representing funded margin or payable PnL", async () => {
  const position = {
    id: "f1", walletAddress: "0xabc", symbol: "BSV/USDT-PERP", side: "long",
    leverage: "2", entryPrice: "1", markPrice: "1", liquidationPrice: "0.5",
    quantity: "1", margin: "1", unrealizedPnl: "0", unrealizedPnlPercent: "0",
    realizedPnl: "0", fundingFee: "0", status: "open", txid: null,
    openedAt: new Date("2026-01-01T00:00:00Z"), closedAt: null,
  };
  const futures = await loadRouter("../src/routes/futures.ts", [position]);
  const res = response();
  await futures.routes.get("GET /futures/positions")(
    { query: { walletAddress: "0xabc" }, log: { error() {} } },
    res,
  );
  assert.equal(res.body[0].simulation, true);
  assert.equal(res.body[0].funded, false);
  assert.equal(res.body[0].settlementAvailable, false);
  assert.equal(res.body[0].payoutEligible, false);
  assert.equal(res.body[0].legacyStatus, "open");
});

test("production screens do not import static trading prices or mock order books", async () => {
  const files = [
    "../../bsv-dex/src/pages/mobile/MobileTrade.tsx",
    "../../bsv-dex/src/pages/mobile/MobileMarkets.tsx",
    "../../bsv-dex/src/components/mobile/MobileMarketSelector.tsx",
    "../../bsv-dex/src/pages/Markets.tsx",
    "../../bsv-dex/src/pages/Spot.tsx",
    "../../bsv-dex/src/pages/Swap.tsx",
    "../../bsv-dex/src/pages/Futures.tsx",
    "../../bsv-dex/src/pages/Prediction.tsx",
  ];
  for (const relativePath of files) {
    const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
    assert.doesNotMatch(source, /MOCK_TICKER|generateMockOrderBook|STABLE_MOCK|ALL_SPOT_MOCK|MOBILE_ALL_POOL|FUTURES_MARKETS/, relativePath);
  }

  const p2p = await readFile(new URL("../../bsv-dex/src/pages/P2P.tsx", import.meta.url), "utf8");
  const activePage = p2p.slice(p2p.indexOf("export function P2P()"), p2p.indexOf("function LegacyP2P()"));
  assert.match(activePage, /P2P trading is unavailable/);
  assert.match(activePage, /Existing P2P intent records/);
  assert.doesNotMatch(activePage, /const OFFERS|makeOffer\(/);

  const liquidity = await readFile(new URL("../../bsv-dex/src/pages/Liquidity.tsx", import.meta.url), "utf8");
  const activeLiquidity = liquidity.slice(liquidity.indexOf("export function Liquidity()"), liquidity.indexOf("function LegacyLiquidity()"));
  assert.match(activeLiquidity, /Liquidity deposits and withdrawals are disabled/);
  assert.match(activeLiquidity, /Saved liquidity records/);

  const mobileLiquidity = await readFile(new URL("../../bsv-dex/src/pages/mobile/MobileLiquidity.tsx", import.meta.url), "utf8");
  const activeMobileLiquidity = mobileLiquidity.slice(mobileLiquidity.indexOf("export function MobileLiquidity()"));
  assert.match(activeMobileLiquidity, /Liquidity deposits and withdrawals are disabled/);
  assert.match(activeMobileLiquidity, /api\/lp\/positions/);
  assert.doesNotMatch(activeMobileLiquidity, /<PoolCard|<MobileAmmSimulator|<LiquidityModal/);

  const dexHub = await readFile(new URL("../../bsv-dex/src/pages/DexHub.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(dexHub, /Futures · Up to 100× leverage|Provide Liquidity/);
  assert.match(dexHub, /External reference only · execution disabled/);
  assert.match(dexHub, /View liquidity status/);

  const mobileTabs = await readFile(new URL("../../bsv-dex/src/components/mobile/MobileTabKeeper.tsx", import.meta.url), "utf8");
  assert.match(mobileTabs, /<MobileFuturesReference symbol=\{futuresSymbol\}/);
  assert.doesNotMatch(mobileTabs, /<MobileTrade symbol=\{futuresSymbol\}/);

  const readme = await readFile(new URL("../../../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /3,985|931 markets|2M\+ swap pairs/);

  const mobileStaking = await readFile(new URL("../../bsv-dex/src/pages/mobile/MobileStaking.tsx", import.meta.url), "utf8");
  const activeStaking = mobileStaking.slice(mobileStaking.indexOf("export function MobileStaking()"), mobileStaking.indexOf("function UnavailableFeature"));
  assert.match(activeStaking, /Native staking is disabled/);
  assert.match(activeStaking, /api\/staking\/positions/);
  assert.doesNotMatch(activeStaking, /<EarnTab|<LiquidityTab|<ProvidersTab/);

  const nativeWallet = await readFile(new URL("../../aura-dex-mobile/app/wallet.tsx", import.meta.url), "utf8");
  const activeWallet = nativeWallet.slice(nativeWallet.indexOf("export default function WalletScreen()"), nativeWallet.indexOf("function CreateView("));
  assert.match(activeWallet, /Native wallet creation and import are temporarily unavailable/);
  assert.doesNotMatch(activeWallet, /<CreateView|<ImportView/);
});
