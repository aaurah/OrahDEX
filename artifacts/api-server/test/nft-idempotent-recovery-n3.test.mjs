/**
 * Re-audit 16 N3: NFT idempotent recovery was dead code — the spot-only
 * hard stop at the head of buy / bid-accept / social mint refused 503
 * before the signed recorded-result lookup, so a pre-disable payer
 * could never retrieve the original result (docs/nft-paid-payment-
 * recovery.md case 1), while the frontend still offered the retry.
 *
 * Behavioural tests with mocked DB/auth (nothing connects anywhere):
 *  - recorded result is retrievable with a valid signer-bound
 *    signature despite the hard stops, executing no mutation;
 *  - a wrong signer, or another wallet presenting the victim's tx
 *    hash, is rejected and learns nothing;
 *  - a signed new purchase / accept / paid mint (no recorded row)
 *    still refuses 503 PAID_NFT_DISABLED, and a new free mint still
 *    refuses 503 SPOT_ONLY_PRODUCT_DISABLED.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

async function load(relativePath, dependencies, env = {}) {
  const source = await read(relativePath);
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    },
  }).outputText, {
    exports, Buffer, URL, URLSearchParams, Date, BigInt, console, crypto,
    process: { env },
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
  const middlewares = [];
  const router = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers); },
    delete(path, ...handlers) { routes.set(`DELETE ${path}`, handlers); },
    patch(path, ...handlers) { routes.set(`PATCH ${path}`, handlers); },
    use(...handlers) { middlewares.push(...handlers); },
  };
  return { routes, middlewares, express: { Router: () => router } };
}

const SELLER = "0x" + "2".repeat(40);
const BUYER = "0x" + "1".repeat(40);
const ATTACKER = "0x" + "9".repeat(40);
const RECORDED_TX = "0x" + "a".repeat(64);
const NEW_TX = "0x" + "b".repeat(64);
const LISTING = {
  id: "lst-1", nftId: "nft-1", collectionId: "col-1", seller: SELLER,
  price: "0.05", currency: "ETH", chain: "ETH", status: "sold",
};
const BID = {
  id: "bid-1", nftId: "nft-1", bidder: BUYER,
  price: "0.05", currency: "ETH", chain: "ETH", status: "accepted",
};
const PAID_POST = {
  id: "post-paid", creator: SELLER, title: "Paid", status: "active",
  mint_price: "0.05", mint_currency: "ETH", chain: "ETH", mint_count: 3,
};
const FREE_POST = { ...PAID_POST, id: "post-free", mint_price: "0" };

// Signer-bound auth stand-in: only the actor's own signature passes,
// and the signed context must bind the presented payment tx hash —
// the same binding requireSocialMutationAuth enforces for real.
function makeAuth() {
  const calls = [];
  return {
    calls,
    requireSocialMutationAuth(req, res, actor, action, context) {
      calls.push({ actor, action, context });
      const bound = !context?.tx_hash
        || context.tx_hash === String(req.body?.tx_hash ?? "").toLowerCase();
      if (typeof actor !== "string" || !bound
        || req.body?.signature !== `sig:${actor.toLowerCase()}`) {
        res.status(401).json({ error: "Invalid signature" });
        return false;
      }
      return true;
    },
  };
}

function makePool() {
  const queries = [];
  let connectCalls = 0;
  const pool = {
    queries,
    get connectCalls() { return connectCalls; },
    async connect() { connectCalls += 1; throw new Error("DB_CONNECT_REACHED"); },
    async query(sql, params = []) {
      queries.push({ sql: String(sql), params });
      const text = String(sql);
      if (text.includes("FROM nft_activity")) {
        // Recorded sale: SELLER -> BUYER for nft-1 under RECORDED_TX.
        // F-02 bound params: nft, seller, buyer, tx, price, currency, chain.
        const boundMatch = params.length === 7
          && params[0] === "nft-1" && params[1] === SELLER && params[2] === BUYER
          && params[3] === RECORDED_TX && params[4] === "0.05"
          && params[5] === "ETH" && params[6] === "ETH";
        return { rows: boundMatch ? [{ id: "sale-1", price: "0.05", currency: "ETH", chain: "ETH" }] : [] };
      }
      if (text.includes("FROM post_mints")) {
        const match = params[0] === PAID_POST.id && params[1] === BUYER
          && params[2] === RECORDED_TX;
        return {
          rows: match
            ? [{ id: "mint-1", post_id: PAID_POST.id, minter: BUYER, tx_hash: RECORDED_TX }]
            : [],
        };
      }
      if (text.includes("FROM social_posts")) {
        const post = [PAID_POST, FREE_POST].find((p) => p.id === params[0]);
        return { rows: post ? [{ ...post }] : [] };
      }
      return { rows: [] };
    },
  };
  return pool;
}

function tableSentinel(name) {
  return new Proxy({ __name: name }, {
    get(target, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop in target) return target[prop];
      return { table: name, col: prop };
    },
  });
}

function makeDb() {
  const rowsFor = (table, cond) => {
    const value = cond?.val;
    if (table === "nftListingsTable") return value === LISTING.id ? [{ ...LISTING }] : [];
    if (table === "nftBidsTable") return value === BID.id ? [{ ...BID }] : [];
    return [];
  };
  return {
    select() {
      return {
        from(table) {
          const chain = {
            where(cond) { return Promise.resolve(rowsFor(table.__name, cond)); },
            orderBy() { return chain; },
            limit() { return Promise.resolve([]); },
          };
          return chain;
        },
      };
    },
    update() { throw new Error("DB_UPDATE_REACHED"); },
    insert() { throw new Error("DB_INSERT_REACHED"); },
    delete() { throw new Error("DB_DELETE_REACHED"); },
  };
}

const guardMock = {
  listingDeliveryBlockReason: () => null,
  nftTradeBlockReason: () => null,
  paidNftBlockReason: (kind) => `Paid NFT ${kind} is disabled until atomic settlement.`,
  verifiedOnChainRegistryBlockReason: () => "no verified on-chain registry",
  isMockCollection: () => false,
  isMockNft: () => false,
  isMockBid: () => false,
  isMockActivity: () => false,
  isSeededMockListing: () => false,
};

async function loadNft(env = {}) {
  const harness = routerHarness();
  const pool = makePool();
  const auth = makeAuth();
  await load("../src/routes/nft.ts", {
    express: harness.express,
    "@workspace/db": { db: makeDb(), pool },
    "@workspace/db/schema": {
      nftCollectionsTable: tableSentinel("nftCollectionsTable"),
      nftsTable: tableSentinel("nftsTable"),
      nftListingsTable: tableSentinel("nftListingsTable"),
      nftBidsTable: tableSentinel("nftBidsTable"),
      nftActivityTable: tableSentinel("nftActivityTable"),
    },
    "drizzle-orm": {
      eq: (col, val) => ({ col, val }),
      and: (...conds) => ({ and: conds }),
      desc: (col) => col,
      asc: (col) => col,
      inArray: (col, vals) => ({ col, vals }),
    },
    "../lib/logger.js": { logger: { error() {}, info() {}, warn() {}, debug() {} } },
    "../lib/socialMutationAuth.js": auth,
    "../lib/nftListingGuard.mjs": guardMock,
  }, env);
  const call = async (key, req) => {
    const handlers = harness.routes.get(key);
    assert.ok(handlers, key);
    const res = response();
    await handlers.at(-1)(req, res);
    return res;
  };
  return { harness, pool, auth, call };
}

async function loadSocialNft(env = {}) {
  const harness = routerHarness();
  const pool = makePool();
  const auth = makeAuth();
  await load("../src/routes/socialNft.ts", {
    express: harness.express,
    "@workspace/db": { db: makeDb(), pool },
    "../lib/logger.js": { logger: { error() {}, info() {}, warn() {}, debug() {} } },
    "../lib/notifQueue.js": {
      pushNotification() { throw new Error("NOTIFICATION_SENT"); },
      getNotifications: () => [],
      clearNotifications() {},
    },
    "../lib/lePriceCache.js": {
      getCachedLEPrices: () => ({}),
      fetchLECoinPriceUSD: async () => 0,
    },
    "../lib/walletRequestAuth.js": { verifyWalletRequestProof: async () => {} },
    "../lib/socialMutationAuth.js": auth,
    "../lib/socialPostValidation.mjs": {
      validateImageUrl: () => ({ ok: true, value: null }),
      socialPostContext: (x) => x,
      socialCommentContext: (x) => x,
    },
    "../lib/nftListingGuard.mjs": guardMock,
  }, env);
  pool.queries.length = 0; // drop load-time follows-table DDL
  const call = async (key, req) => {
    const handlers = harness.routes.get(key);
    assert.ok(handlers, key);
    const res = response();
    await handlers.at(-1)(req, res);
    return res;
  };
  return { harness, pool, auth, call };
}

function assertReadOnly(pool) {
  for (const q of pool.queries) {
    assert.match(q.sql.trimStart(), /^SELECT/i, `mutation query executed: ${q.sql}`);
  }
  assert.equal(pool.connectCalls, 0, "no transaction/client may be opened");
}

const signed = (actor) => ({ nonce: "n", signature: `sig:${actor.toLowerCase()}` });

test("N3 buy: recorded sale retrievable signed despite hard stop; wrong signer and other wallet rejected; new buy 503", async () => {
  const { pool, call } = await loadNft();
  const buy = (body) => call("POST /nft/listings/:id/buy", { params: { id: LISTING.id }, body });

  // Recorded result, valid signature: original result, no mutation.
  let res = await buy({ buyer: BUYER, tx_hash: RECORDED_TX, ...signed(BUYER) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.idempotent, true);
  assert.equal(res.body.buyer, BUYER);
  assert.equal(res.body.tx_hash, RECORDED_TX);

  // Wrong signer for the recorded buyer: rejected before any result.
  res = await buy({ buyer: BUYER, tx_hash: RECORDED_TX, ...signed(ATTACKER) });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.idempotent, undefined);

  // Another wallet signing as itself with the victim's tx hash: the
  // recorded row names BUYER, so nothing matches and nothing leaks.
  res = await buy({ buyer: ATTACKER, tx_hash: RECORDED_TX, ...signed(ATTACKER) });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "PAID_NFT_DISABLED");
  assert.equal(res.body.idempotent, undefined);

  // Signed new purchase (unrecorded tx): still hard-disabled.
  res = await buy({ buyer: BUYER, tx_hash: NEW_TX, ...signed(BUYER) });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "PAID_NFT_DISABLED");

  assertReadOnly(pool);
});

test("N3 accept: recorded sale retrievable signed despite hard stop; wrong signer rejected; new accept 503", async () => {
  const { pool, call } = await loadNft();
  const accept = (body) => call("POST /nft/bids/:id/accept", { params: { id: BID.id }, body });

  let res = await accept({ seller: SELLER, tx_hash: RECORDED_TX, ...signed(SELLER) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.idempotent, true);
  assert.equal(res.body.seller, SELLER);
  assert.equal(res.body.buyer, BUYER);

  res = await accept({ seller: SELLER, tx_hash: RECORDED_TX, ...signed(ATTACKER) });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.idempotent, undefined);

  res = await accept({ seller: SELLER, tx_hash: NEW_TX, ...signed(SELLER) });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "PAID_NFT_DISABLED");

  assertReadOnly(pool);
});

test("N3 social mint: recorded paid mint retrievable signed despite hard stop; wrong signer/other wallet rejected; new paid mint 503; free mint stays spot-disabled", async () => {
  const { pool, call } = await loadSocialNft();
  const mint = (id, body) => call("POST /social/posts/:id/mint", { params: { id }, body });

  let res = await mint(PAID_POST.id, { minter: BUYER, tx_hash: RECORDED_TX, ...signed(BUYER) });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.idempotent, true);
  assert.equal(res.body.mint.id, "mint-1");
  assert.equal(res.body.mint.minter, BUYER);

  res = await mint(PAID_POST.id, { minter: BUYER, tx_hash: RECORDED_TX, ...signed(ATTACKER) });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.idempotent, undefined);

  res = await mint(PAID_POST.id, { minter: ATTACKER, tx_hash: RECORDED_TX, ...signed(ATTACKER) });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "PAID_NFT_DISABLED");
  assert.equal(res.body.mint, undefined);

  // Signed new paid mint (unrecorded tx): still hard-disabled.
  res = await mint(PAID_POST.id, { minter: BUYER, tx_hash: NEW_TX, ...signed(BUYER) });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "PAID_NFT_DISABLED");

  // New free mint executes nothing: spot-only stop still applies.
  res = await mint(FREE_POST.id, { minter: BUYER, ...signed(BUYER) });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "SPOT_ONLY_PRODUCT_DISABLED");

  assertReadOnly(pool);
});

test("N3: listing/bid creation keep the head spot-only hard stop; NFT_ENABLED=false still lets signed recovery through", async () => {
  const env = {};
  const { harness, pool, call } = await loadNft(env);

  for (const key of ["POST /nft/listings", "POST /nft/bids"]) {
    const res = await call(key, { params: {}, body: {} });
    assert.equal(res.statusCode, 503, key);
    assert.equal(res.body.code, "SPOT_ONLY_PRODUCT_DISABLED", key);
  }
  assert.equal(pool.queries.length, 0, "creation hard stop runs before DB");

  // Router-level NFT kill switch: recovery retrieval passes through to
  // the handler (which still 503s new actions); everything else 503s.
  env.NFT_ENABLED = "false";
  const middleware = harness.middlewares[0];
  assert.ok(middleware, "router middleware registered");
  const run = (method, path) => {
    const res = response();
    let nexted = false;
    middleware({ method, path }, res, () => { nexted = true; });
    return { res, nexted };
  };
  assert.equal(run("POST", "/nft/listings/lst-1/buy").nexted, true);
  assert.equal(run("POST", "/nft/bids/bid-1/accept").nexted, true);
  assert.equal(run("POST", "/nft/listings").res.statusCode, 503);
  assert.equal(run("GET", "/nft/listings").res.statusCode, 503);
  assert.equal(run("POST", "/nft/listings/lst-1/buy/extra").res.statusCode, 503);
});
