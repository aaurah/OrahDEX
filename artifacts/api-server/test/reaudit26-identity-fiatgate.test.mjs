import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function load(relativePath, dependencies = {}) {
  const source = await read(relativePath);
  const exports = {};
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    Buffer,
    URL,
    URLSearchParams,
    Date,
    BigInt,
    console,
    crypto,
    process: { env: {} },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name in dependencies) return dependencies[name];
      throw new Error(`Unexpected test dependency: ${name}`);
    },
  });
  return exports;
}

function routerHarness() {
  const routes = new Map();
  const router = new Proxy({}, {
    get(_target, method) {
      return (path, ...handlers) => {
        routes.set(`${String(method).toUpperCase()} ${path}`, handlers);
        return router;
      };
    },
  });
  return { routes, express: { Router: () => router } };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.headersSent = true; return this; },
    setHeader() {},
  };
}

class TestBoundedMap extends Map {
  constructor(max = 1000) { super(); this.max = max; }
  set(key, value) {
    if (!this.has(key) && this.size >= this.max) this.delete(this.keys().next().value);
    return super.set(key, value);
  }
}

const walletAuth = await load("../src/lib/walletAuth.ts", {
  "@noble/secp256k1": secp,
  "@noble/hashes/sha3.js": { keccak_256 },
  "@noble/ed25519": ed,
  "@noble/hashes/sha2.js": { sha512 },
  "./bsvNetworkConfig.js": { BSV_NET: "main" },
  "./boundedMap.js": { BoundedMap: TestBoundedMap },
  "node:crypto": crypto,
});
const socialAuth = await load("../src/lib/socialMutationAuth.ts", {
  "./walletAuth.js": walletAuth,
});

async function proofFor(walletAddress, action, context, signer = privateKeyToAccount(generatePrivateKey())) {
  const challenge = walletAuth.issueSocialMutationChallenge({ walletAddress, action, context });
  const signature = await signer.signMessage({ message: challenge.message });
  return { signer, nonce: challenge.nonce, signature };
}

const schema = {
  keepersTable: {
    walletAddress: "keepers.walletAddress",
    roles: "keepers.roles",
    active: "keepers.active",
    registeredAt: "keepers.registeredAt",
  },
  keeperEarningsTable: { walletAddress: "keeperEarnings.walletAddress" },
  ordersTable: { walletAddress: "orders.walletAddress", status: "orders.status" },
  liquidityPositionsTable: {
    walletAddress: "liquidityPositions.walletAddress",
    status: "liquidityPositions.status",
  },
  walletsTable: { address: "wallets.address" },
  supportChatConversationsTable: {
    id: "supportChats.id",
    accessTokenHash: "supportChats.accessTokenHash",
    displayName: "supportChats.displayName",
    wallet: "supportChats.wallet",
    status: "supportChats.status",
  },
  supportChatMessagesTable: {
    id: "supportMessages.id",
    conversationId: "supportMessages.conversationId",
    senderRole: "supportMessages.senderRole",
    senderName: "supportMessages.senderName",
    text: "supportMessages.text",
    createdAt: "supportMessages.createdAt",
  },
  marketsTable: {},
  htlcLocksTable: {},
};

const drizzle = {
  eq: (...args) => ({ op: "eq", args }),
  and: (...args) => ({ op: "and", args }),
  sum: (...args) => ({ op: "sum", args }),
  count: (...args) => ({ op: "count", args }),
  desc: (...args) => ({ op: "desc", args }),
  ilike: (...args) => ({ op: "ilike", args }),
  or: (...args) => ({ op: "or", args }),
  ne: (...args) => ({ op: "ne", args }),
  sql(strings, ...values) { return { strings: [...strings], values }; },
};

function makeKeeperDb() {
  const state = { writes: 0, rows: new Map(), selectedTables: [] };
  const db = {
    insert() {
      return {
        values(values) {
          return {
            onConflictDoUpdate({ set }) {
              return {
                async returning() {
                  state.writes++;
                  const existing = state.rows.get(values.walletAddress);
                  const row = existing ? { ...existing, ...set } : { ...values };
                  state.rows.set(row.walletAddress, row);
                  return [row];
                },
              };
            },
          };
        },
      };
    },
    select() {
      return {
        from(table) {
          return {
            async where() {
              state.selectedTables.push(table);
              if (table === schema.ordersTable) return [{ v: "0", totalVolume: "0" }];
              if (table === schema.keepersTable) {
                return [{ roles: ["LiquidityKeeper", "OracleKeeper"], active: true }];
              }
              return [];
            },
          };
        },
      };
    },
  };
  return { db, state };
}

test("keeper profile writes require own-wallet proof and cannot grant roles or fee tiers", async () => {
  const harness = routerHarness();
  const { db, state } = makeKeeperDb();
  await load("../src/routes/keeper.ts", {
    express: harness.express,
    "@workspace/db": { db },
    "@workspace/db/schema": schema,
    "drizzle-orm": drizzle,
    "../lib/logger.js": { logger },
    "../lib/htlcWatcher.js": {
      getActiveHtlcs() {}, getHtlcEvents() {}, getKeeperActions() {}, registerRelayerKeeper() {},
    },
    "../lib/keeperReputation.js": { computeKeeperReputation: async () => ({}) },
    "../middleware/adminAuth.js": { requireAdminToken() {} },
    "../lib/socialMutationAuth.js": socialAuth,
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
  });
  const register = harness.routes.get("POST /keeper/register").at(-1);
  const base = { walletAddress: "0x1111111111111111111111111111111111111111", uri: "", displayName: "Keeper", avatarUrl: "" };
  let res = response();
  await register({ body: base }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(state.writes, 0);

  res = response();
  await register({ body: { ...base, roles: ["Relayer"] } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(state.writes, 0);

  const attacker = privateKeyToAccount(generatePrivateKey());
  const victim = "0x2222222222222222222222222222222222222222";
  const crossContext = {
    purpose: "keeper-register", walletAddress: victim, uri: "", displayName: "Keeper", avatarUrl: "",
  };
  const crossProof = await proofFor(attacker.address, "post", crossContext, attacker);
  res = response();
  await register({ body: { ...base, walletAddress: victim, ...crossProof } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(state.writes, 0);

  const owner = privateKeyToAccount(generatePrivateKey());
  const ownContext = {
    purpose: "keeper-register",
    walletAddress: owner.address.toLowerCase(),
    uri: "",
    displayName: "Keeper",
    avatarUrl: "",
  };
  const ownProof = await proofFor(owner.address, "post", ownContext, owner);
  res = response();
  await register({ body: { ...base, walletAddress: owner.address, ...ownProof } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.roles.length, 1);
  assert.equal(res.body.roles[0], "Trader");
  assert.equal(res.body.tier, 0);
  assert.equal(res.body.feeBps, 30);
  assert.equal(state.writes, 1);

  const legacy = state.rows.get(owner.address.toLowerCase());
  state.rows.set(owner.address.toLowerCase(), {
    ...legacy, roles: ["LiquidityKeeper", "OracleKeeper"], active: false,
  });
  const updateContext = { ...ownContext, displayName: "Updated" };
  const updateProof = await proofFor(owner.address, "post", updateContext, owner);
  res = response();
  await register({
    body: { walletAddress: owner.address, uri: "", displayName: "Updated", avatarUrl: "", ...updateProof },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Array.from(state.rows.get(owner.address.toLowerCase()).roles), ["LiquidityKeeper", "OracleKeeper"]);
  assert.equal(state.rows.get(owner.address.toLowerCase()).active, false);
  assert.equal(res.body.tier, 0);
  assert.equal(res.body.feeBps, 30);
  assert.equal(state.writes, 2);
});

test("chat rejects unsigned and cross-wallet posts; verified signer owns the displayed identity", async () => {
  const harness = routerHarness();
  await load("../src/routes/chat.ts", {
    express: harness.express,
    "../lib/logger.js": { logger },
    "../lib/notifier.js": { notifyNewTicket: async () => {} },
    "../middleware/adminAuth.js": { requireAdminToken() {} },
    "../lib/boundedMap.js": { BoundedMap: TestBoundedMap },
    "../lib/socialMutationAuth.js": socialAuth,
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
  });
  const post = harness.routes.get("POST /channels/:channel/messages").at(-1);
  const owner = privateKeyToAccount(generatePrivateKey());
  const text = "hello OrahDEX";
  const context = {
    purpose: "chat-message",
    wallet: owner.address.toLowerCase(),
    channel: "global",
    text,
    replyTo: null,
  };

  let res = response();
  await post({ params: { channel: "global" }, body: { text, wallet: owner.address } }, res);
  assert.equal(res.statusCode, 401);

  const attacker = privateKeyToAccount(generatePrivateKey());
  const crossProof = await proofFor(owner.address, "comment", context, owner);
  res = response();
  await post({
    params: { channel: "global" },
    body: { text, wallet: attacker.address, ...crossProof },
  }, res);
  assert.equal(res.statusCode, 401);

  const ownProof = await proofFor(owner.address, "comment", context, owner);
  res = response();
  await post({
    params: { channel: "global" },
    body: {
      text, wallet: owner.address, displayName: "Impersonated Admin", role: "support", ...ownProof,
    },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.message.wallet, owner.address.toLowerCase());
  const normalizedAddress = owner.address.toLowerCase();
  assert.equal(res.body.message.displayName, `${normalizedAddress.slice(0, 6)}…${normalizedAddress.slice(-4)}`);
  assert.equal(res.body.message.role, "trader");
});

test("wallet ping requires a purpose-bound signed EVM wallet before database upsert", async () => {
  const writes = [];
  const db = {
    insert() {
      return {
        values(values) {
          writes.push(values);
          return {
            onConflictDoUpdate() {
              return { returning: async () => [{ address: values.address }] };
            },
          };
        },
      };
    },
  };
  const route = await load("../src/routes/walletPing.ts", {
    "@workspace/db": { db },
    "@workspace/db/schema": schema,
    "../lib/socialMutationAuth.js": socialAuth,
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
    "../lib/logger.js": { logger },
  });
  const owner = privateKeyToAccount(generatePrivateKey());
  const body = { address: owner.address, network: "evm", provider: "walletconnect", chainId: 1 };

  let res = response();
  await route.walletPingHandler({ body }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(writes.length, 0);

  const attacker = privateKeyToAccount(generatePrivateKey());
  const ownerContext = {
    purpose: "wallet-ping",
    address: owner.address.toLowerCase(),
    network: "evm",
    provider: "walletconnect",
    chainId: "1",
  };
  const attackerContext = { ...ownerContext, address: attacker.address.toLowerCase() };
  const crossProof = await proofFor(attacker.address, "follow-official", attackerContext, attacker);
  res = response();
  await route.walletPingHandler({
    body: { ...body, address: owner.address, ...crossProof },
  }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(writes.length, 0);

  const ownProof = await proofFor(owner.address, "follow-official", ownerContext, owner);
  res = response();
  await route.walletPingHandler({ body: { ...body, ...ownProof } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.address, owner.address.toLowerCase());
  assert.equal(writes.length, 1);
  assert.equal(writes[0].networkType, "evm");
  assert.equal(writes[0].chainId, "1");
});

test("support chat derives wallet identity from a signed session and blocks legacy wallet sessions", async () => {
  const harness = routerHarness();
  const state = { conversation: null, messageWrites: 0 };
  const id = "11111111-1111-4111-8111-111111111111";
  const tx = {
    async execute() {},
    insert() {
      return {
        values(values) {
          return {
            returning: async () => {
              state.messageWrites++;
              return [{ id: "support-message-1", createdAt: new Date(), ...values }];
            },
          };
        },
      };
    },
    update() {
      return { set: () => ({ where: async () => {} }) };
    },
  };
  const db = {
    insert(table) {
      return {
        values(values) {
          if (table === schema.supportChatConversationsTable) {
            state.conversation = {
              id,
              ...values,
              status: "open",
            };
            return {
              returning: async () => [{ id, displayName: values.displayName }],
            };
          }
          return { returning: async () => [] };
        },
      };
    },
    select() {
      return {
        from() {
          return {
            where() {
              return { limit: async () => state.conversation ? [state.conversation] : [] };
            },
          };
        },
      };
    },
    transaction: callback => callback(tx),
  };
  await load("../src/routes/supportChats.ts", {
    express: harness.express,
    "express-rate-limit": () => (_req, _res, next) => next(),
    "@workspace/db": { db },
    "@workspace/db/schema": schema,
    "drizzle-orm": drizzle,
    "../middleware/adminAuth.js": { requireAdminToken() {} },
    "../lib/logger.js": { logger },
    "../lib/socialMutationAuth.js": socialAuth,
    "../lib/walletReadAccess.js": { requireWalletReadProof: () => true },
    "node:crypto": crypto,
  });

  const create = harness.routes.get("POST /support/chats").at(-1);
  const owner = privateKeyToAccount(generatePrivateKey());
  const ownerContext = {
    purpose: "support-chat-create",
    wallet: owner.address.toLowerCase(),
  };
  let res = response();
  await create({ body: { wallet: owner.address, displayName: "Impersonated Admin" } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(state.conversation, null);

  const attacker = privateKeyToAccount(generatePrivateKey());
  const attackerContext = { purpose: "support-chat-create", wallet: attacker.address.toLowerCase() };
  const crossProof = await proofFor(attacker.address, "follow-official", attackerContext, attacker);
  res = response();
  await create({ body: { wallet: owner.address, ...crossProof } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(state.conversation, null);

  const ownProof = await proofFor(owner.address, "follow-official", ownerContext, owner);
  res = response();
  await create({
    body: { wallet: owner.address, displayName: "Impersonated Admin", ...ownProof },
  }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(state.conversation.wallet, owner.address.toLowerCase());
  assert.equal(state.conversation.displayName, `${owner.address.toLowerCase().slice(0, 6)}…${owner.address.slice(-4).toLowerCase()}`);
  const accessToken = res.body.accessToken;
  assert.equal(accessToken.startsWith("sc2_"), true);

  const postMessage = harness.routes.get("POST /support/chats/:id/messages").at(-1);
  const oldToken = "o".repeat(43);
  state.conversation.accessTokenHash = crypto.createHash("sha256").update(oldToken).digest("hex");
  res = response();
  await postMessage({
    params: { id },
    header: () => `Bearer ${oldToken}`,
    body: { text: "Old unverified wallet session" },
  }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(state.messageWrites, 0);

  state.conversation.accessTokenHash = crypto.createHash("sha256").update(accessToken).digest("hex");
  res = response();
  await postMessage({
    params: { id },
    header: () => `Bearer ${accessToken}`,
    body: { text: "Verified support request" },
  }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(state.messageWrites, 1);

  const createAnonymous = harness.routes.get("POST /support/chats/anonymous").at(-1);
  res = response();
  await createAnonymous({ body: { wallet: owner.address, displayName: "Impersonated Admin" } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(state.conversation.wallet, "anonymous");
  assert.equal(state.conversation.displayName, "Guest");
});

test("v1 keeper tier ignores legacy role bonuses and uses filled volume only", async () => {
  const harness = routerHarness();
  const selectedTables = [];
  const db = {
    select() {
      return {
        from(table) {
          return {
            where: async () => {
              selectedTables.push(table);
              if (table === schema.ordersTable) return [{ totalVolume: "0" }];
              return [{ roles: ["LiquidityKeeper", "OracleKeeper"], active: true }];
            },
          };
        },
      };
    },
  };
  await load("../src/routes/v1.ts", {
    express: harness.express,
    "@workspace/db": { db },
    "@workspace/db/schema": schema,
    "drizzle-orm": drizzle,
    "../lib/logger.js": { logger },
    "../lib/priceUpdater.js": { FALLBACK_PRICES: {}, COINGECKO_IDS: {} },
    "../lib/bsvNetworkConfig.js": { BSV_NET: "main" },
  });
  const getTier = harness.routes.get("GET /keeper/:address").at(-1);
  const res = response();
  await getTier({ params: { address: "0x1111111111111111111111111111111111111111" } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.tier, 0);
  assert.equal(res.body.feeBps, 30);
  assert.deepEqual(selectedTables, [schema.ordersTable]);
});
