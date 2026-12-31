import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as catalogIdentity from "../src/lib/catalogIdentity.mjs";

const read = p => readFile(new URL(p, import.meta.url), "utf8");
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const OWNER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

// Faithful walletReadAccess, with signature crypto stubbed to a wallet-bound token.
async function walletReadAccess() {
  const src = await read("../src/lib/walletReadAccess.ts");
  const exports = {};
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(js, { exports, Date, console, require: n => {
    if (n === "node:crypto") return crypto;
    if (n === "./walletAuth.js") return { verifyWalletMessageSignature(wallet, _msg, sig) {
      if (sig !== `sig-for-${wallet.toLowerCase()}`) throw new Error("bad sig");
    } };
    throw new Error(n);
  } });
  return exports;
}
const proof = wallet => {
  const nonce = "a".repeat(32), expiresAt = Math.floor(Date.now() / 1000) + 120;
  return { sig: `sig-for-${wallet.toLowerCase()}`, nonce, expiresAt: String(expiresAt) };
};

function harness() {
  const routes = new Map();
  const router = new Proxy({}, { get: (_t, m) => (path, ...h) => { routes.set(`${String(m).toUpperCase()} ${path}`, h); return router; } });
  return { routes, express: { Router: () => router } };
}
const res = () => ({ statusCode: 200, body: null, headers: {},
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
  setHeader(k, v) { this.headers[k] = v; } });

async function loadRoute(file, deps) {
  const src = await read(`../src/routes/${file}`);
  const exports = {};
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  vm.runInNewContext(js, { exports, Buffer, URL, Date, BigInt, console, crypto, process: { env: {} },
    setInterval, clearInterval, setTimeout, clearTimeout,
    require: n => { if (n === "node:crypto") return crypto; if (n in deps) return deps[n]; throw new Error(`dep ${n}`); } });
  return exports;
}

// db.select().from(table).where(...).orderBy(...).limit(...) -> rows[table]
function dbStub(rowsByTable) {
  return { select: () => ({ from: table => {
    const rows = rowsByTable[table] ?? [];
    const chain = { where: () => chain, orderBy: () => chain, limit: async () => rows,
      then: r => r(rows) };
    return chain;
  } }) };
}
const drizzle = { eq: () => ({}), and: () => ({}), desc: x => x };
const schema = new Proxy({}, { get: (_t, k) => String(k) });

async function fixture() {
  const wra = await walletReadAccess();
  const bsvRow = { id: "b1", userAddress: OWNER, status: "PENDING_FUNDING", createdAt: new Date(), updatedAt: new Date(), expiresAt: new Date() };
  const evmRow = { id: "e1", userEvmAddress: OWNER, status: "LOCKED", bsvReceiveAddr: "1abc", tokenIn: "ETH", tokenAddress: null,
    amountInRaw: "1", amountInHuman: "1", chainId: 1, estimatedBsvOut: "1", evmLockTxHash: null, solverBsvTxid: null,
    expiresAt: new Date(), createdAt: new Date() };
  const common = {
    "@workspace/db/schema": schema, "drizzle-orm": drizzle,
    "../lib/logger.js": { logger }, "../lib/walletReadAccess.js": wra,
    "../lib/canonicalCredit.js": { creditBalanceCanonical: async () => {} },
    "../lib/reservedLedgerIdentity.mjs": { assertLedgerIdentityAllowed() {} },
    "../lib/financialActionAuth.js": { requireFinancialActionProof: async () => true },
    "../middleware/adminAuth.js": { requireAdminToken: (_q, _s, n) => n() },
    "../lib/unverifiedMoneyPaths.mjs": { assertUnverifiedMoneyPathDisabled() {}, rejectLegacyRefundIfUnevidenced: () => false, rejectUnverifiedMoneyPath: () => true },
    "../lib/optionsPricing.js": { blackScholes: () => ({}), getTimeToExpiry: () => 0 },
    "../lib/catalogIdentity.mjs": catalogIdentity,
    "../lib/money.js": { parseUnits: () => 0n, formatUnits: () => "0", mulPriceQty: () => 0n },
    "../lib/priceUpdater.js": { FALLBACK_PRICES: {} },
    "../lib/bsvIntentSettlement.js": { buildIntentSettlement: () => ({}), buildIntentOpReturn: () => "", computeIntentHash: () => "", INTENT_MIN_SAT: 1, INTENT_DEFAULT_LOCKTIME_BLOCKS: 1 },
    "../lib/bsvChainMonitor.js": { getBsvChainStatus: async () => ({}) },
    viem: { verifyMessage: async () => false },
  };
  const out = {};
  const cases = [
    ["options.ts", { "@workspace/db": { db: dbStub({ optionsPositionsTable: [] }), pool: {} } }],
    ["prediction.ts", { "@workspace/db": { pool: { query: async () => ({ rows: [] }) } } }],
    ["bsvIntent.ts", { "@workspace/db": { db: dbStub({ bsvIntentSessionsTable: [bsvRow] }) } }],
    ["evmToBsvIntent.ts", { "@workspace/db": { db: dbStub({ evmToBsvSwapsTable: [evmRow] }) } }],
    ["swaps.ts", { "@workspace/db": { db: dbStub({ bsvIntentSessionsTable: [bsvRow], evmToBsvSwapsTable: [evmRow] }) } }],
  ];
  for (const [file, extra] of cases) {
    const { routes, express } = harness();
    await loadRoute(file, { express, ...common, ...extra });
    out[file] = routes;
  }
  return out;
}

test("private-read remainder: no proof and cross-wallet proof denied, owner allowed", async () => {
  const f = await fixture();
  const checks = [
    ["options.ts", "GET /options/positions", q => ({ query: { walletAddress: OWNER, ...q }, params: {}, headers: {} })],
    ["prediction.ts", "GET /prediction/history/:wallet", q => ({ query: q, params: { wallet: OWNER }, headers: {} })],
    ["bsvIntent.ts", "GET /bsv-intent", q => ({ query: { userAddress: OWNER, ...q }, params: {}, headers: {} })],
    ["bsvIntent.ts", "GET /bsv-intent/:id", q => ({ query: { userAddress: OWNER, ...q }, params: { id: "b1" }, headers: {} })],
    ["evmToBsvIntent.ts", "GET /evm-to-bsv-intent", q => ({ query: { userAddress: OWNER, ...q }, params: {}, headers: {} })],
    ["evmToBsvIntent.ts", "GET /evm-to-bsv-intent/:id", q => ({ query: { userAddress: OWNER, ...q }, params: { id: "e1" }, headers: {} })],
    ["swaps.ts", "GET /swaps/:swapId", q => ({ query: { userAddress: OWNER, ...q }, params: { swapId: "b1" }, headers: {} })],
  ];
  for (const [file, route, mk] of checks) {
    const handler = f[file].get(route).at(-1);
    let r = res(); await handler(mk({}), r);
    assert.equal(r.statusCode, 401, `${route} no proof`);
    r = res(); await handler(mk(proof(OTHER)), r);
    assert.equal(r.statusCode, 401, `${route} cross-wallet proof`);
    r = res(); await handler(mk(proof(OWNER)), r);
    assert.equal(r.statusCode, 200, `${route} owner proof: ${JSON.stringify(r.body)}`);
  }
});

test("by-id reads: signed other owner gets uniform 404, not the record", async () => {
  const f = await fixture();
  for (const [file, route, params] of [
    ["bsvIntent.ts", "GET /bsv-intent/:id", { id: "b1" }],
    ["evmToBsvIntent.ts", "GET /evm-to-bsv-intent/:id", { id: "e1" }],
    ["swaps.ts", "GET /swaps/:swapId", { swapId: "e1" }],
  ]) {
    const r = res();
    await f[file].get(route).at(-1)({ query: { userAddress: OTHER, ...proof(OTHER) }, params, headers: {} }, r);
    assert.equal(r.statusCode, 404, route);
  }
});

test("case-sensitive identity: only well-formed EVM addresses fold case", async () => {
  const ledger = await read("../src/lib/ledger.ts");
  const portfolio = await read("../src/routes/portfolio.ts");
  assert.match(ledger, /\/\^0x\[0-9a-fA-F\]\{40\}\$\/\.test\(addr\) \? addr\.toLowerCase\(\) : addr/);
  for (const src of [ledger, portfolio]) {
    assert.ok(!/WHERE LOWER\(wallet_address\) = LOWER\(\$1\)/.test(src), "unconditional LOWER match remains");
    assert.match(src, /ELSE wallet_address = \$1 END/);
  }
});
