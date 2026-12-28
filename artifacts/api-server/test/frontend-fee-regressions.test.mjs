// FE01/FE02 backend evidence fields + creator/non-EVM/chat server rejection.
// All DB/auth/chain access is mocked; nothing connects anywhere.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

async function load(relativePath, dependencies) {
  const source = await read(relativePath);
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    },
  }).outputText, {
    exports, Buffer, URL, URLSearchParams, Date, BigInt, console, crypto,
    process: { env: {} },
    setInterval, clearInterval,
    require(name) {
      if (name in dependencies) return dependencies[name];
      return nodeRequire(name);
    },
  });
  return exports;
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

function routerHarness() {
  const routes = new Map();
  const router = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers); },
    delete(path, ...handlers) { routes.set(`DELETE ${path}`, handlers); },
    patch(path, ...handlers) { routes.set(`PATCH ${path}`, handlers); },
    use() {},
  };
  return { routes, express: { Router: () => router } };
}

const EVM = "0x1111111111111111111111111111111111111111";
const BSV = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";

test("creator profile challenge/update/delete reject non-EVM and unsigned EVM before DB", async () => {
  const harness = routerHarness();
  let dbTouched = false;
  const failDb = new Proxy({}, {
    get: () => () => { dbTouched = true; throw new Error("DB_REACHED"); },
  });
  await load("../src/routes/creatorCoins.ts", {
    express: harness.express,
    "@workspace/db": { pool: failDb },
    "../lib/logger.js": { logger: { error() {}, info() {}, warn() {}, debug() {} } },
    "../lib/canonicalCredit.js": { creditBalanceCanonical: async () => { throw new Error("DB_REACHED"); } },
    "../lib/walletAuth.js": {
      issueTradeChallenge: () => { throw new Error("NONCE_MINTED"); },
      verifyTradeSignature: () => { throw new Error("NONCE_CONSUMED"); },
      issueCreatorProfileChallenge: () => ({ nonce: "n", message: "m" }),
      verifyCreatorProfileSignature: () => { throw new Error("bad signature"); },
    },
    "../lib/socialMutationAuth.js": {
      handleSocialChallenge: () => {},
      requireSocialMutationAuth: () => false,
    },
    "../lib/creatorCoinReserve.mjs": {
      calcBuy() {}, calcSell() {}, assertReserveInvariant() {},
      createKeyedMutex: () => ({ run: (_key, fn) => fn() }),
    },
    "../lib/socialPostValidation.mjs": { validateImageUrl: () => ({ ok: true, value: null }) },
    "../lib/unverifiedMoneyPaths.mjs": {
      rejectUnverifiedMoneyPath: () => true,
    },
    "../lib/creatorProfileContext.mjs": {
      CREATOR_PROFILE_FIELDS: ["username", "bio", "avatar_url", "cover_url", "website", "twitter", "instagram"],
      creatorProfileFieldsError: () => null,
      creatorProfileContextError: () => null,
      creatorProfileUpdateContext: (fields) => ({ fields: fields ?? null }),
      creatorProfileDeleteContext: (confirm) => ({ confirm: confirm ?? null }),
    },
    "express-rate-limit": () => (_req, _res, next) => next(),
  });

  const call = async (key, req) => {
    const handlers = harness.routes.get(key);
    assert.ok(handlers, key);
    const res = response();
    await handlers.at(-1)(req, res);
    return res;
  };

  // Non-EVM creator: challenge issuance and mutations fail closed.
  let res = await call("POST /social/creators/:address/challenge",
    { params: { address: BSV }, body: { action: "update" } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "UNSUPPORTED_WALLET_FORMAT");

  res = await call("POST /social/creators/:address/update",
    { params: { address: BSV }, body: { username: "mallory" } });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /valid EVM address required/);

  // Delete is additionally hard-stopped during the spot-only pilot
  // (503 before auth/DB); the auth-before-connect order remains for when
  // that stop is lifted.
  res = await call("DELETE /social/creators/:address",
    { params: { address: BSV }, body: {} });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "SPOT_ONLY_PRODUCT_DISABLED");

  // EVM creator without a signed challenge, and with a bad signature.
  res = await call("POST /social/creators/:address/update",
    { params: { address: EVM }, body: { username: "mallory" } });
  assert.equal(res.statusCode, 401);

  res = await call("POST /social/creators/:address/update",
    { params: { address: EVM }, body: { username: "mallory", nonce: "n", signature: "0xbad" } });
  assert.equal(res.statusCode, 401);

  assert.equal(dbTouched, false);
});

test("social mutation auth rejects non-EVM actors and unsigned EVM actors", async () => {
  const auth = await load("../src/lib/socialMutationAuth.ts", {
    "./walletAuth.js": {
      issueSocialMutationChallenge: () => ({ nonce: "n", message: "m" }),
      verifySocialMutationSignature: () => { throw new Error("bad signature"); },
    },
  });

  let res = response();
  assert.equal(auth.requireSocialMutationAuth({ body: {} }, res, BSV, "post", {}), false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "UNSUPPORTED_WALLET_FORMAT");

  res = response();
  assert.equal(auth.requireSocialMutationAuth({ body: {} }, res, EVM, "post", {}), false);
  assert.equal(res.statusCode, 401);

  res = response();
  assert.equal(auth.requireSocialMutationAuth(
    { body: { nonce: "n", signature: "0xbad" } }, res, EVM, "post", {}), false);
  assert.equal(res.statusCode, 401);

  // Challenge issuance also refuses non-EVM addresses.
  res = response();
  auth.handleSocialChallenge(
    { body: { address: BSV, action: "post", context: {} }, ip: "127.0.0.1" }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "UNSUPPORTED_WALLET_FORMAT");
});

test("chat server rejects system-channel posts, unsupported channels and unauthenticated system messages", async () => {
  const harness = routerHarness();
  await load("../src/routes/chat.ts", {
    express: harness.express,
    "../lib/logger.js": { logger: { error() {}, info() {}, warn() {}, debug() {} } },
    "../lib/notifier.js": { notifyNewTicket: async () => {} },
    // Real admin middleware rejects without a token; model that rejection so
    // the route wiring (middleware present, handler not reached) is proven.
    "../middleware/adminAuth.js": {
      requireAdminToken: (_req, res) => {
        res.status(401).json({ error: "Admin token required" });
      },
    },
    "../lib/socialMutationAuth.js": {
      requireSocialMutationAuth: (_req, res) => {
        res.status(401).json({ error: "Signed challenge required" });
        return false;
      },
    },
    "../lib/boundedMap.js": {
      BoundedMap: class extends Map {
        constructor(max) { super(); this.max = max; }
        set(key, value) {
          if (!this.has(key) && this.size >= this.max) {
            this.delete(this.keys().next().value);
          }
          return super.set(key, value);
        }
      },
    },
  });

  const postMessage = harness.routes.get("POST /channels/:channel/messages").at(-1);

  let res = response();
  postMessage({ params: { channel: "system" }, body: { text: "announcement", wallet: EVM } }, res);
  assert.equal(res.statusCode, 403);
  assert.match(res.body.error, /read-only/);

  res = response();
  postMessage({ params: { channel: "admin-only" }, body: { text: "hi", wallet: EVM } }, res);
  assert.equal(res.statusCode, 400);

  res = response();
  postMessage({ params: { channel: "pair:BTC-USDT" }, body: { text: "hello", wallet: EVM } }, res);
  assert.equal(res.statusCode, 401);
  assert.match(res.body.error, /signed challenge/i);

  // POST /system is wired behind the admin middleware.
  const systemHandlers = harness.routes.get("POST /system");
  assert.equal(systemHandlers.length, 2);
  res = response();
  systemHandlers[0]({ body: { text: "announcement" } }, res);
  assert.equal(res.statusCode, 401);
});

test("FE01: order responses carry evidence state and only real hashes get explorer links", async () => {
  const orders = await read("../src/routes/orders.ts");
  assert.match(orders, /evidenceState:\s+settlementEvidenceState/);
  assert.match(orders, /wasRealBroadcast:\s+lastWasRealBroadcast/);
  assert.match(orders, /settlementPending: settlementEvidenceState === "htlc_pending"/);
  assert.match(orders, /evidenceState: "pending_confirmation"/);
  // Weakest leg wins across partial fills.
  assert.match(orders, /weakerEvidence\(settlementEvidenceState, fillEvidenceState\)/);
  // Explorer URL is gated on a real 64-hex hash; placeholders/local records
  // and contract pages are not settlement proof.
  const explorerFn = orders.slice(
    orders.indexOf("function settlementExplorerUrl"),
    orders.indexOf("type SettlementEvidenceState"),
  );
  assert.match(explorerFn, /\^0x\[0-9a-fA-F\]\{64\}\$/);
  assert.match(explorerFn, /\^\[0-9a-fA-F\]\{64\}\$/);
  assert.doesNotMatch(explorerFn, /htlc-pending|contractAddress/);
  // Notifications no longer claim settlement from a match alone.
  assert.doesNotMatch(orders, /"settled on-chain"\}|Ethereum escrow settled on-chain"/);
});
