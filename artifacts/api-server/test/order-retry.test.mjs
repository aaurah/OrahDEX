import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as viem from "viem";

async function load(path, dependencies = {}, globals = {}) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(output, {
    exports, Date, ...globals,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}
const money = await load("../src/lib/money.ts");
const amounts = await load("../src/lib/orderMatchingAmounts.ts", { "./money.js": money });
const addr = digit => `0x${digit.repeat(40)}`;
const hash = digit => `0x${digit.repeat(64)}`;
const escrow = addr("1"), buyer = addr("2"), seller = addr("3"), token = addr("4"), relayer = addr("7");
const buyKey = hash("a"), sellKey = hash("b"), txHash = hash("c"), settlementId = hash("d");
const abi = viem.parseAbi([
  "function orders(bytes32) view returns (address maker,address baseToken,address quoteToken,uint256 originalBaseAmount,uint256 remainingBaseAmount,uint256 remainingEscrowAmount,uint256 limitPriceX18,uint64 expiresAt,uint8 side,bool active)",
  "function settle(bytes32 settlementId,bytes32 buyOrderId,bytes32 sellOrderId,uint256 baseAmount,uint256 grossQuoteAmount)",
  "function isRelayer(address) view returns (bool)",
  "event OrderSettled(bytes32 indexed settlementId,bytes32 indexed buyOrderId,bytes32 indexed sellOrderId,address buyer,address seller,uint256 baseAmount,uint256 grossQuoteAmount,uint256 feeAmount)",
]);
const quantity = viem.parseUnits("374.08", 18);
const sellQuantity = viem.parseUnits("374.08020941", 18);
const quote = viem.parseUnits("0.000392784", 18);
function stored(id, side, wallet, key, amount) {
  return {
    id, symbol: "A8/ETH", walletAddress: wallet, wallet_address: wallet,
    side, price: "0.00000105", fundingRef: `evm-order:1:${escrow}:${key}:${hash("f")}`,
    chainId: 1, chain_id: 1, status: "open", isBot: false, isSynthetic: false,
    quantity: amount, filled_quantity: "0", remaining_quantity: amount,
  };
}
async function harness() {
  const buy = stored("buy-id", "buy", buyer, buyKey, "374.079999999999984084");
  const sell = stored("sell-id", "sell", seller, sellKey, "374.080209410000009029");
  for (const row of [buy, sell]) row.funding_ref = row.fundingRef;
  const states = new Map([
    [buyKey, [buyer, token, addr("0"), quantity, quantity, quote, 1050000000000n, 2000000000n, 0, true]],
    [sellKey, [seller, token, addr("0"), sellQuantity, sellQuantity, sellQuantity, 1050000000000n, 2000000000n, 1, true]],
  ]);
  const setup = {
    buy, sell, states, rows: [buy, sell], trades: new Set(), calls: [], simulations: [],
    confirmations: 3n, receiptStatus: "success", sender: buyer, eventOwner: buyer, extraLogs: false,
  };
  const eventLog = () => ({
    address: escrow,
    topics: viem.encodeEventTopics({ abi, eventName: "OrderSettled", args: {
      settlementId, buyOrderId: buyKey, sellOrderId: sellKey,
    } }),
    data: viem.encodeAbiParameters([
      { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" },
    ], [setup.eventOwner, seller, quantity, quote, quote * 25n / 10000n]),
  });
  const client = {
    getBlock: async () => ({ number: 100n, timestamp: 1800000000n }),
    getBlockNumber: async () => 99n + setup.confirmations,
    readContract: async ({ functionName, args }) =>
      functionName === "isRelayer" ? args[0].toLowerCase() === relayer : states.get(args[0]),
    simulateContract: async request => { setup.simulations.push(request); },
    getTransactionReceipt: async () => ({
      blockNumber: 100n, status: setup.receiptStatus,
      logs: setup.extraLogs ? [eventLog(), eventLog()] : [eventLog()],
    }),
    getTransaction: async () => ({ from: setup.sender, to: escrow }),
  };
  const env = { EVM_ORDERBOOK_MATCHING_ENABLED: "true" };
  const service = await load("../src/lib/evmOrderRetry.ts", {
    viem,
    "./evmOrderbookEscrow.js": {
      getDeployedOrderbookEscrowConfig: async () => ({ available: true, address: escrow, feeBps: 25 }),
      getEvmOrderbookEscrowConfig: async () => ({
        available: true, address: escrow, feeBps: 25, relayerAddress: relayer,
      }),
      ORDERBOOK_ESCROW_ABI: abi, publicClient: () => client,
    },
    "./orderMatchingAmounts.js": amounts, "./money.js": money,
    "./tokenRegistry.js": {
      getTokenInfo: (_chain, symbol) => symbol === "A8" ? { address: token, decimals: 18 } : null,
      isNativeAsset: (_chain, symbol) => symbol === "ETH",
    },
  }, { process: { env } });
  const handlers = new Map();
  let draft, draftTrades;
  const connection = {
    async query(sql, params) {
      setup.calls.push(sql);
      if (sql === "BEGIN") { draft = structuredClone(setup.rows); draftTrades = new Set(setup.trades); }
      else if (sql === "COMMIT") { setup.rows = draft; setup.trades = draftTrades; }
      else if (sql === "ROLLBACK") { draft = null; }
      else if (sql.startsWith("SELECT * FROM orders")) return { rows: draft };
      else if (sql.includes("UPDATE orders")) {
        Object.assign(draft.find(row => row.id === params[7]), {
          quantity: params[0], filled_quantity: params[1], remaining_quantity: params[2], status: params[3],
          total: params[6],
        });
      } else if (sql.includes("INSERT INTO trades")) draftTrades.add(params[0]);
      return { rows: [] };
    },
    release() {},
  };
  let selection = 0;
  const select = {
    from() { return this; }, where() { return this; }, orderBy() { return this; },
    async limit() { return selection++ === 0 ? [buy] : [sell]; },
  };
  await load("../src/routes/orderRetry.ts", {
    express: { Router: () => ({ post: (path, ...callbacks) => handlers.set(path, callbacks.at(-1)) }) },
    "@workspace/db": { db: { select: () => select }, pool: { connect: async () => connection } },
    "@workspace/db/schema": { ordersTable: {} },
    "drizzle-orm": Object.fromEntries(["and", "eq", "ne", "asc", "sql"].map(name => [name, (...args) => args])),
    viem, "../lib/evmOrderRetry.js": service,
    "../lib/orderExposureLock.js": { orderExposureLock: (_req, _res, next) => next() },
    "../lib/financialActionAuth.js": {
      requireFinancialActionProof: async (_req, res, wallet, context) => {
        setup.proof = { wallet, context };
        if (setup.proofOk === false) { res.status(401).json({ error: "signature required" }); return false; }
        return true;
      },
    },
    "../lib/evmSettlementRecovery.js": {
      // Counter/trade behaviour of the shared reconciler is covered
      // behaviourally in evm-settlement-recovery.test.mjs; here we verify
      // signed delegation and pending/failure mapping only.
      reconcileSettlementProof: async (hash, options) => {
        setup.reconcileCalls = [...(setup.reconcileCalls ?? []), [hash, options]];
        if (setup.reconcileError) throw new Error(setup.reconcileError);
        if (setup.reconcileResult === false) return false;
        options.onReconciled("A8/ETH");
        return true;
      },
    },
    "./markets.js": { invalidateMarketOrderCaches() {} },
  });
  setup.prepare = () => service.prepareRetry(buy, sell, buyer);
  setup.service = service;
  setup.env = env;
  setup.sync = async (body = {}, id = "buy-id") => {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; }, setHeader() {} };
    await handlers.get("/orders/:id/retry-sync")({
      body: { walletAddress: buyer, txHash, ...body }, params: { id }, log: { warn() {} },
    }, response);
    return response;
  };
  setup.prepareRoute = async () => {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; }, setHeader() {} };
    await handlers.get("/orders/:id/retry-prepare")({
      body: { walletAddress: buyer }, params: { id: "buy-id" }, log: { warn() {} },
    }, response);
    return response;
  };
  setup.confirmChain = () => {
    states.get(buyKey)[4] = 0n; states.get(buyKey)[5] = 0n; states.get(buyKey)[9] = false;
    states.get(sellKey)[4] = sellQuantity - quantity;
    states.get(sellKey)[5] = sellQuantity - quantity;
  };
  return setup;
}

test("prepares the real legacy quantities from chain state without sending or changing rows", async () => {
  const h = await harness();
  const result = await h.prepareRoute();
  assert.equal(result.code, 200);
  assert.equal(result.payload.baseAmount, "374.08");
  assert.equal(result.payload.quoteAmount, "0.000392784");
  assert.equal(h.calls.length, 0);
  assert.equal(h.simulations.length, 1);
  assert.equal(h.simulations[0].account, relayer, "simulation is as the authorised relayer, never the user");
  const decoded = viem.decodeFunctionData({ abi, data: result.payload.data });
  assert.equal(decoded.functionName, "settle");
  assert.equal(decoded.args[3], quantity);
  assert.equal(decoded.args[4], quote);
  assert.equal((await h.prepare()).settlementId, result.payload.settlementId, "repeated review uses the same id");
});

test("prepare rejects wrong owners, self-trades, chains, escrow and paused matching", async () => {
  const h = await harness();
  await assert.rejects(() => h.service.prepareRetry(h.buy, h.sell, seller), /cannot be matched/);
  await assert.rejects(() => h.service.prepareRetry(h.buy, { ...h.sell, walletAddress: buyer }, buyer), /cannot be matched/);
  await assert.rejects(() => h.service.prepareRetry({ ...h.buy, chainId: 56 }, h.sell, buyer), /does not match/);
  await assert.rejects(() => h.service.prepareRetry({ ...h.buy, fundingRef: h.buy.fundingRef.replace(escrow, addr("5")) }, h.sell, buyer), /cannot be matched/);
  h.env.EVM_ORDERBOOK_MATCHING_ENABLED = "false";
  await assert.rejects(h.prepare, /paused/);
  assert.equal(h.calls.length, 0);
});

test("prepare rejects inactive, expired, spoofed or insufficient escrow", async () => {
  const h = await harness();
  h.states.get(buyKey)[9] = false;
  await assert.rejects(h.prepare, /no longer active/);
  h.states.get(buyKey)[9] = true; h.states.get(buyKey)[7] = 1n;
  await assert.rejects(h.prepare, /no longer active/);
  h.states.get(buyKey)[7] = 2000000000n; h.states.get(buyKey)[0] = seller;
  await assert.rejects(h.prepare, /does not match/);
  h.states.get(buyKey)[0] = buyer; h.states.get(buyKey)[5] = 1n;
  await assert.rejects(h.prepare, /No executable amount/);
});

test("ER-R02 signed retry-sync delegates to shared reconciliation, idempotently", async () => {
  const h = await harness();
  const result = await h.sync();
  assert.equal(result.code, 200);
  assert.equal(result.payload.confirmed, true);
  assert.equal(h.proof.context.action, "orders.retry-sync");
  assert.equal(h.proof.context.orderId, "buy-id");
  assert.equal(h.proof.context.txHash, txHash);
  assert.equal(h.reconcileCalls.length, 1);
  assert.equal(h.reconcileCalls[0][1].discover, true);
  assert.equal(h.reconcileCalls[0][1].walletAddress, buyer);
  assert.equal((await h.sync()).code, 200);
  assert.equal(h.reconcileCalls.length, 2);
});

test("ER-R02 unsigned retry-sync is rejected before reconciliation", async () => {
  const h = await harness(); h.proofOk = false;
  assert.equal((await h.sync()).code, 401);
  assert.equal(h.reconcileCalls, undefined);
});

test("ER-R02 pending or rejected reconciliation maps to 409, never a fill", async () => {
  const pending = await harness(); pending.reconcileResult = false;
  const pendingResult = await pending.sync();
  assert.equal(pendingResult.code, 409);
  assert.equal(pendingResult.payload.code, "SETTLEMENT_SYNC_PENDING");
  const rejected = await harness();
  rejected.reconcileError = "Quarantined order requires signed activation, not settlement sync.";
  const rejectedResult = await rejected.sync();
  assert.equal(rejectedResult.code, 409);
  assert.match(rejectedResult.payload.error, /Quarantined/);
});

async function browserHarness() {
  const storage = new Map();
  const h = { storage, sent: 0, fetched: 0, failSync: false, rejected: false, storageBlocked: false };
  const pending = {
    chainId: 1, orderId: "buy-id", counterOrderId: "sell-id", escrowAddress: escrow,
    settlementId, buyOrderKey: buyKey, sellOrderKey: sellKey, buyer, seller,
    baseAmountRaw: quantity.toString(), quoteAmountRaw: quote.toString(),
  };
  const source = await readFile(new URL("../../bsv-dex/src/lib/orderRetry.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source.replace("import.meta.env.BASE_URL", '"/"'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, AbortSignal,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) { if (h.storageBlocked) throw new Error("Storage blocked"); storage.set(key, value); },
      removeItem: key => storage.delete(key),
    },
    fetch: async () => {
      h.fetched++;
      return { ok: !h.failSync, json: async () => h.failSync ? { error: "RPC is lagging" } : { confirmed: true } };
    },
    require: () => { throw new Error("orderRetry must not import a wallet settle path"); },
  });
  h.api = exports;
  h.params = { plan: pending, walletAddress: buyer, isOrahWallet: false };
  return h;
}

test("confirm without a saved hash refuses relayer-only settlement and sends nothing", async () => {
  const h = await browserHarness();
  await assert.rejects(() => h.api.confirmOrderRetry(h.params), /relayer-only/);
  assert.equal(h.sent, 0);
  assert.equal(h.api.pendingRetry("buy-id", buyer), null, "no submission marker is written");
});

test("a saved settlement hash syncs without another transaction", async () => {
  const h = await browserHarness();
  h.storage.set(`orahdex:order-retry:v1:${buyer}:buy-id`,
    JSON.stringify({ settlementId, txHash }));
  h.failSync = true;
  await assert.rejects(() => h.api.confirmOrderRetry(h.params), /RPC is lagging/);
  assert.equal(h.api.pendingRetry("buy-id", buyer).txHash, txHash);
  h.failSync = false;
  await h.api.confirmOrderRetry(h.params);
  assert.equal(h.sent, 0);
  assert.equal(h.api.pendingRetry("buy-id", buyer), null);
});

test("double clicks sync once, and a submitted proof cannot be overwritten or cleared", async () => {
  const h = await browserHarness(); h.failSync = true;
  h.storage.set(`orahdex:order-retry:v1:${buyer}:buy-id`,
    JSON.stringify({ settlementId, txHash }));
  const results = await Promise.allSettled([
    h.api.confirmOrderRetry(h.params), h.api.confirmOrderRetry(h.params),
  ]);
  assert.ok(results.every(result => result.status === "rejected"));
  assert.equal(h.sent, 0);
  await assert.rejects(() => h.api.syncOrderRetry("buy-id", buyer, hash("e")), /different hash/);
  assert.throws(() => h.api.clearUnsentRetry("buy-id", buyer), /must be synced/);
});

test("a page reload with an ambiguous earlier wallet request must not send again", async () => {
  const h = await browserHarness();
  h.storage.set(`orahdex:order-retry:v1:${buyer}:buy-id`, JSON.stringify({ settlementId }));
  await assert.rejects(() => h.api.confirmOrderRetry(h.params), /earlier request/);
  assert.equal(h.sent, 0);
});
