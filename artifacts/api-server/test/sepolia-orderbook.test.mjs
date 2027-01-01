import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { toFunctionSelector } from "viem";
import vm from "node:vm";
import ts from "typescript";
import { spotGateDecision, spotPilotDecision, evaluatePricedPair, evaluateOrderLimits, parseSpotLimitConfig } from "../src/lib/spotTradingFlags.mjs";

const source = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
const routeStart = source.indexOf('router.post("/orders/recover-evm"');
const routeEnd = source.indexOf('router.post("/orders/recover-locked"', routeStart);
assert.ok(routeStart >= 0 && routeEnd > routeStart, "EVM recovery route must be found");
const recoveryRouteSource = source.slice(routeStart, routeEnd);
const scannerSource = await readFile(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
const compiledScanner = ts.transpileModule(scannerSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const walletAddress = `0x${"1".repeat(40)}`;
const orderKey = `0x${"4".repeat(64)}`;
const escrowAddress = `0x${"3".repeat(40)}`;
const lockTxHash = `0x${"2".repeat(64)}`;
const laterChunkTxHash = `0x${"9".repeat(64)}`;
const recoveredOrder = {
  orderKey,
  lockTxHash,
  escrowAddress,
  side: "buy",
  baseToken: `0x${"0".repeat(40)}`,
  quoteToken: `0x${"5".repeat(40)}`,
  originalBaseAmountRaw: "1000000000000000000",
  remainingBaseAmountRaw: "1000000000000000000",
  // R30 T1 pilot scale: 1 A8 at 0.000001 ETH fits the 0.01 cap.
  limitPriceX18: "1000000000000",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

function createScannerHarness({ failAtRequest, logChunks = new Map() } = {}) {
  const requests = [];
  const decodedEvents = new Map();
  const orderEvent = {
    orderId: orderKey,
    maker: walletAddress,
    side: 0,
    baseToken: `0x${"0".repeat(40)}`,
    quoteToken: `0x${"5".repeat(40)}`,
    baseAmount: 100n,
    escrowAmount: 200n,
    limitPriceX18: 200n,
    expiresAt: BigInt(recoveredOrder.expiresAt),
  };
  const eventLog = { address: escrowAddress, data: "0xopened", topics: [] };
  decodedEvents.set(eventLog.data, orderEvent);
  const rpcClient = {
    async getChainId() { return 1; },
    async getBytecode() {
      return `0x${[
        "openOrder(bytes32,uint8,address,address,uint256,uint256,uint256,uint64)",
        "settle(bytes32,bytes32,bytes32,uint256,uint256)",
        "cancel(bytes32)",
        "isRelayer(address)",
        "paused()",
        "settledFillHashes(bytes32)",
        "deriveOrderId(address,bytes32)",
        "setRelayer(address,bool)",
        "pause()",
        "unpause()",
      ].map(signature => toFunctionSelector(signature).slice(2)).join("")}`;
    },
    async readContract({ functionName }) {
      if (functionName === "feeBps") return 10n;
      if (functionName === "paused") return false;
      if (functionName === "owner") return walletAddress;
      if (functionName === "settledFills") return false;
      return [
        walletAddress,
        orderEvent.baseToken,
        orderEvent.quoteToken,
        orderEvent.baseAmount,
        orderEvent.baseAmount,
        orderEvent.escrowAmount,
        orderEvent.limitPriceX18,
        orderEvent.expiresAt,
        orderEvent.side,
        true,
      ];
    },
    async getBlockNumber() {
      return 125n;
    },
    async request({ method, params }) {
      assert.equal(method, "eth_getLogs");
      const filter = params[0];
      const fromBlock = BigInt(filter.fromBlock);
      const toBlock = BigInt(filter.toBlock);
      requests.push({ fromBlock, toBlock });
      if (requests.length === failAtRequest) throw new Error("simulated failed log chunk");
      return logChunks.get(fromBlock) ?? [];
    },
    async getTransactionReceipt({ hash }) {
      return {
        status: "success",
        blockNumber: 120n,
        logs: [{ ...eventLog, transactionHash: hash }],
      };
    },
  };
  class TestBoundedMap {
    constructor() {}
  }
  const dependencyStubs = {
    createPublicClient: () => rpcClient,
    createWalletClient: () => ({}),
    decodeEventLog: ({ data }) => {
      const args = decodedEvents.get(data);
      if (!args) throw new Error("unrecognized test event");
      return { args };
    },
    encodeAbiParameters: () => `0x${"0".repeat(24)}${walletAddress.slice(2)}`,
    formatEther: String,
    formatUnits: String,
    http: () => ({}),
    isAddress: (value) => /^0x[0-9a-fA-F]{40}$/.test(value),
    keccak256: () => `0x${"a".repeat(64)}`,
    parseAbi: (entries) => entries.map((entry) => ({
      type: entry.startsWith("event ") ? "event" : "function",
      name: entry.match(/^(?:event |function )(\w+)/)?.[1],
    })),
    parseAbiParameters: () => ({}),
    parseUnits: () => 1n,
    stringToHex: (value) => value,
    toBytes: () => new Uint8Array(),
    toFunctionSelector,
    TransactionReceiptNotFoundError: class TransactionReceiptNotFoundError extends Error {},
  };
  const context = vm.createContext({
    exports: {},
    require: (moduleName) => {
      if (moduleName === "viem") return dependencyStubs;
      if (moduleName === "viem/chains") return { mainnet: {} };
      if (moduleName === "viem/accounts") return { privateKeyToAccount: () => ({}) };
      if (moduleName === "./tokenRegistry.js") return { getTokenInfo: () => null, isNativeAsset: () => false };
      if (moduleName === "./boundedMap.js") return { BoundedMap: TestBoundedMap };
      if (moduleName === "./spotTradingFlags.mjs") return { spotPilotDecision, evaluateOrderLimits, planExecutionCappedFill: () => ({ allowed: false }), parseSpotLimitConfig };
      if (moduleName === "./evmSettlementSubmission.js") {
        return { serializedSettlementSubmission: (submit) => submit(),
          assertRelayerNonceClear: async () => {}, recordSignedSettlement: async () => {},
          markSettlementSubmission: async () => {} };
      }
      if (moduleName === "./escrowRelayerGuard.mjs") {
        return { validateSettlementBinding: () => true, assertPriorsNotUndercounted: () => true,
          broadcastAfterProof: async ({ retainProof, assertPolicy, send }) => { await retainProof(); assertPolicy(); return send(); } };
      }
      if (moduleName === "@workspace/db") return { pool: { query: async () => ({ rows: [] }) } };
      if (moduleName === "./evmOrderbookDiagnostics.js") {
        return { hasOrderbookRelayerGasReserve: () => null };
      }
      throw new Error(`Unexpected scanner dependency: ${moduleName}`);
    },
    process: {
      env: {
        EVM_ORDERBOOK_ESCROW_ENABLED: "true",
        EVM_ORDERBOOK_ESCROW_ETH: escrowAddress,
        EVM_ORDERBOOK_ESCROW_ETH_DEPLOY_BLOCK: "100",
        ETH_RPC_URL: "https://rpc.example.invalid",
      },
    },
    setTimeout: (callback) => {
      callback();
      return 0;
    },
  });
  vm.runInContext(compiledScanner, context);
  return {
    findOrders: context.exports.findActiveEvmOrderbookOrders,
    requests,
    decodedEvents,
  };
}

function createDatabase(shared) {
  const ordersTable = new Proxy({}, { get: (_target, key) => String(key) });
  const db = {
    select: () => {
      const query = {
        from: () => query,
        where: (conditions) => {
          conditions = Array.isArray(conditions) ? conditions : [conditions];
          const fundingCondition = conditions.flat().find((condition) => condition?.column === "fundingRef");
          query.recoveryRows = conditions.flat().some((condition) =>
            condition?.sql?.includes("evm-recovered:%"),
          );
          query.fundingRef = fundingCondition?.value;
          query.market = conditions.flat().some(condition => condition?.column === "symbol");
          return query;
        },
        orderBy: () => query,
        limit: async () => {
          if (query.recoveryRows) {
            return [...shared.orders.values()]
              .filter((order) => ["open", "recovery_quarantined"].includes(order.status) && order.id.startsWith("evm-recovered:"))
              .map(({ id }) => ({ id }));
          }
          if (query.market) return shared.market === null ? [] : [shared.market ?? { symbol: "A8/ETH", baseAsset: "A8", quoteAsset: "ETH", status: "active", enabled: true, type: "spot", lastPrice: "0.000001" }];
          const row = [...shared.orders.values()].find((order) => order.fundingRef === query.fundingRef);
          return row ? [{
            id: row.id,
            status: row.status,
            nonce: row.nonce ?? null,
            txid: row.txid ?? null,
            signedTx: row.signedTx ?? null,
            matchedOrderId: row.matchedOrderId ?? null,
          }] : [];
        },
        then(resolve, reject) {
          return query.limit().then(resolve, reject);
        },
      };
      return query;
    },
    update: () => ({
      set: (fields) => ({
        where: (condition) => {
          const conditions = Array.isArray(condition) ? condition : [condition];
          const id = conditions.find((entry) => entry?.column === "id")?.value;
          const apply = () => {
            const row = shared.orders.get(id);
            if (!row) return [];
            shared.beforeRecoveryUpdate?.(row);
            const matches = conditions.every(entry => {
              if (entry?.column) return row[entry.column] === entry.value;
              if (entry?.sql?.includes("lower(")) return String(row[entry.values[0]]).toLowerCase() === entry.values[1];
              if (entry?.sql?.includes("IS NOT DISTINCT FROM")) {
                const [column, observed] = entry.values;
                return (row[column] ?? null) === (observed ?? null);
              }
              throw new Error("Unsupported recovery update condition in test database");
            });
            if (!matches) return [];
            Object.assign(row, fields);
            return [{ id: row.id }];
          };
          return {
            returning: async () => apply(),
            then(resolve, reject) { return Promise.resolve().then(apply).then(resolve, reject); },
          };
        },
      }),
    }),
    insert: () => {
      let values;
      return {
        values: (row) => {
          values = row;
          return {
            onConflictDoNothing: () => ({
              returning: async () => {
                if (shared.orders.has(values.id)) return [];
                shared.orders.set(values.id, values);
                return [{ id: values.id }];
              },
            }),
          };
        },
      };
    },
  };
  return { db, ordersTable };
}

function createRouteProcess(shared) {
  let recoveryHandler;
  shared.settingUpdatedAt ??= new Map();
  const { db, ordersTable } = createDatabase(shared);
  const pool = {
    async query(query, params) {
      if (query.startsWith("UPDATE platform_settings SET updated_at = now()")) {
        const key = params[0];
        const value = shared.settings.get(params[0]);
        if (value !== undefined) shared.settingUpdatedAt.set(key, Date.now());
        return { rows: value === undefined ? [] : [{ value }] };
      }
      if (query.includes("DELETE FROM platform_settings") && query.includes("evm_orderbook_recovery_cursor")) {
        const [cutoff, activeKey] = params;
        for (const [key, updatedAt] of shared.settingUpdatedAt) {
          if (/^evm_orderbook_recovery_cursor:0x[0-9a-f]{40}$/.test(key)
            && key !== activeKey
            && updatedAt < cutoff.getTime()) {
            shared.settings.delete(key);
            shared.settingUpdatedAt.delete(key);
          }
        }
        return { rows: [] };
      }
      if (query.includes("INSERT INTO platform_settings")) {
        if (shared.failNextCursorSave) {
          shared.failNextCursorSave = false;
          throw new Error("simulated stop before cursor commit");
        }
        const [key, value] = params;
        const current = shared.settings.get(key);
        shared.settings.set(key, current === undefined ? value : String(Math.max(Number(current), Number(value))));
        shared.settingUpdatedAt.set(key, Date.now());
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in recovery test: ${query}`);
    },
  };
  const router = {
    post(path, handler) {
      assert.equal(path, "/orders/recover-evm");
      recoveryHandler = handler;
    },
  };
  const scans = shared.scans;
  const context = vm.createContext({
    router,
    db,
    pool,
    evmRecoveryLastAttempt: new Map(),
    EVM_RECOVERY_COOLDOWN_MS: 15_000,
    EVM_ORDERBOOK_RECOVERY_CURSOR_RETENTION_MS: 90 * 24 * 60 * 60 * 1000,
    ordersTable,
    marketsTable: { symbol: "symbol" },
    process: { env: shared.env ?? {} },
    spotGateDecision, spotPilotDecision, evaluatePricedPair, evaluateOrderLimits,
    // R30 T1: independent relayer, disjoint from the trader wallet.
    pilotOptions: () => ({ relayerAddresses: ["0x" + "9".repeat(40)] }),
    supportsEthereumOrderbookPair: () => shared.pairEnabled !== false,
    isActiveEthereumOrderbookPair: async () => shared.pairEnabled !== false,
    getEvmOrderbookEscrowConfig: async () => ({ available: shared.escrowEnabled !== false }),
    invalidateMarketOrderCaches() {},
    requireFinancialActionProof: async (_req, res, _wallet, context) => {
      shared.authContexts ??= [];
      shared.authContexts.push(context);
      if (shared.rejectProof) { res.status(401).json({ error: "Wallet proof required" }); return false; }
      return true;
    },
    and: (...conditions) => conditions,
    desc: (column) => ({ sortColumn: column }),
    eq: (column, value) => ({ column, value }),
    sql: (strings, ...values) => ({ sql: strings.join("?"), values }),
    findActiveEvmOrderbookOrders: async (_wallet, _hashes, startBlock, knownOrderKeys = []) => {
      scans.push(startBlock === undefined ? null : startBlock.toString());
      if (shared.failNextScan) {
        shared.failNextScan = false;
        throw new Error("simulated temporary Ethereum RPC failure");
      }
      const orders = shared.chainOrders ?? [recoveredOrder];
      return {
        orders,
        scannedThroughBlock: shared.scanThroughBlock ?? (startBlock === undefined ? 110n : 120n),
        orphanedOrderKeys: knownOrderKeys.filter((orderKey) => shared.orphanedOrderKeys?.includes(orderKey)),
      };
    },
    ethereumSymbolForAddress: (address) => address === recoveredOrder.baseToken ? "A8" : "ETH",
    formatUnits: (value) => String(Number(value) / 1e18),
    mulDiv: (left, right, divisor) => left * right / divisor,
    Date,
  });
  vm.runInContext(recoveryRouteSource, context);
  assert.equal(typeof recoveryHandler, "function", "recovery route handler should register");
  return recoveryHandler;
}

async function postRecovery(handler, body = {}) {
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await handler({
    body: { walletAddress, ...body },
    log: { info() {}, warn() {}, error() {} },
  }, response);
  return response;
}

test("Ethereum recovery queries adjacent log chunks through latest and recovers later-chunk orders", async () => {
  const logChunks = new Map([[
    120n,
    [{ blockNumber: "120", transactionHash: laterChunkTxHash }],
  ]]);
  const scanner = createScannerHarness({ logChunks });

  const result = await scanner.findOrders(walletAddress, [], 100n);

  assert.deepEqual(
    scanner.requests.map(({ fromBlock, toBlock }) => [fromBlock, toBlock]),
    [[100n, 109n], [110n, 119n], [120n, 125n]],
    "every adjacent ten-block chunk, including the final partial chunk, must be queried",
  );
  assert.equal(result.scannedThroughBlock, 125n, "the cursor should reach the latest scanned block");
  assert.equal(result.orders.length, 1, "the order found in the later chunk should be recovered");
  assert.equal(result.orders[0].orderKey, orderKey);
  assert.equal(result.orders[0].lockTxHash, laterChunkTxHash);
});

test("Ethereum recovery rejects a failed later log chunk so the cursor can be retried", async () => {
  const scanner = createScannerHarness({ failAtRequest: 2 });

  await assert.rejects(
    scanner.findOrders(walletAddress, [], 100n),
    /simulated failed log chunk/,
  );
  assert.deepEqual(
    scanner.requests.map(({ fromBlock, toBlock }) => [fromBlock, toBlock]),
    [[100n, 109n], [110n, 119n]],
    "a failed chunk must stop the scan before it can claim the latest block",
  );
});

test("EVM recovery resumes from a saved block after route recreation and safely replays orders", async () => {
  const shared = {
    settings: new Map(),
    orders: new Map(),
    scans: [],
    failNextCursorSave: true,
  };

  // The order row is committed, but the process fails before saving the cursor.
  // A new route process must replay the same block without inserting a duplicate.
  const firstResponse = await postRecovery(createRouteProcess(shared));
  assert.equal(firstResponse.statusCode, 502);
  assert.equal(shared.orders.size, 1);
  assert.equal(shared.settings.size, 0);

  const replayResponse = await postRecovery(createRouteProcess(shared));
  assert.equal(replayResponse.statusCode, 200);
  assert.equal(shared.orders.size, 1, "replayed recovery must keep one order row");
  assert.equal(shared.settings.get(`evm_orderbook_recovery_cursor:${walletAddress}`), "110");

  // Recreate the route again to simulate an API restart after a successful save.
  const resumedResponse = await postRecovery(createRouteProcess(shared));
  assert.equal(resumedResponse.statusCode, 200);
  assert.deepEqual(shared.scans, [null, null, "47"]);
  assert.equal(shared.settings.get(`evm_orderbook_recovery_cursor:${walletAddress}`), "120");
  assert.equal(shared.orders.size, 1);
});

test("Ethereum recovery preserves a pending settlement proof for the settlement worker", async () => {
  const settlementTxHash = `0x${"a".repeat(64)}`;
  const fundingRef = `evm-order:1:${escrowAddress}:${orderKey}:${lockTxHash}`;
  const pendingOrder = {
    id: "persisted-seller-order",
    fundingRef,
    walletAddress,
    status: "processing",
    txid: settlementTxHash,
    signedTx: "0xretained-signed-proof",
    matchedOrderId: "persisted-buyer-order",
    quantity: "1",
    filledQuantity: "0.25",
    remainingQuantity: "0.75",
  };
  const shared = {
    settings: new Map(),
    orders: new Map([[pendingOrder.id, pendingOrder]]),
    scans: [],
    scanThroughBlock: 110n,
  };

  const response = await postRecovery(createRouteProcess(shared));

  assert.equal(response.statusCode, 200);
  assert.equal(pendingOrder.status, "processing");
  assert.equal(pendingOrder.txid, settlementTxHash);
  assert.equal(pendingOrder.signedTx, "0xretained-signed-proof");
  assert.equal(pendingOrder.matchedOrderId, "persisted-buyer-order");
  assert.equal(pendingOrder.filledQuantity, "0.25");
  assert.equal(pendingOrder.remainingQuantity, "0.75");
});

test("Ethereum recovery does not overwrite proof metadata on an already reconciled partial order", async () => {
  const settlementTxHash = `0x${"c".repeat(64)}`;
  const fundingRef = `evm-order:1:${escrowAddress}:${orderKey}:${lockTxHash}`;
  const partialOrder = {
    id: "persisted-partial-order",
    fundingRef,
    walletAddress,
    status: "open",
    txid: settlementTxHash,
    signedTx: "0xretained-signed-proof",
    matchedOrderId: "persisted-counter-order",
    quantity: "1",
    filledQuantity: "0.4",
    remainingQuantity: "0.6",
  };
  const shared = {
    settings: new Map(),
    orders: new Map([[partialOrder.id, partialOrder]]),
    scans: [],
    scanThroughBlock: 110n,
  };

  const response = await postRecovery(createRouteProcess(shared));

  assert.equal(response.statusCode, 200);
  assert.equal(partialOrder.status, "open");
  assert.equal(partialOrder.txid, settlementTxHash);
  assert.equal(partialOrder.signedTx, "0xretained-signed-proof");
  assert.equal(partialOrder.matchedOrderId, "persisted-counter-order");
  assert.equal(partialOrder.filledQuantity, "0.4");
  assert.equal(partialOrder.remainingQuantity, "0.6");
});

test("Ethereum recovery preserves a concurrent claim or execution proof added after its read", async () => {
  for (const changed of [
    { status: "processing" },
    { txid: `0x${"d".repeat(64)}` },
    { signedTx: "new-concurrent-signed-proof" },
    { matchedOrderId: "concurrently-claimed-counterorder" },
  ]) {
    const row = {
      id: "concurrently-claimed-order",
      fundingRef: `evm-order:1:${escrowAddress}:${orderKey}:${lockTxHash}`,
      walletAddress, status: "recovery_quarantined", txid: null, signedTx: null, matchedOrderId: null,
      quantity: "1", filledQuantity: "0.25", remainingQuantity: "0.75",
    };
    const shared = {
      settings: new Map(), orders: new Map([[row.id, row]]), scans: [],
      scanThroughBlock: 110n,
      beforeRecoveryUpdate: current => Object.assign(current, changed),
    };
    const response = await postRecovery(createRouteProcess(shared));
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.count, 0);
    for (const [key, value] of Object.entries(changed)) assert.equal(row[key], value);
    assert.equal(row.filledQuantity, "0.25");
    assert.equal(row.remainingQuantity, "0.75");
  }
});

test("EVM recovery retries the same block after an Ethereum RPC failure", async () => {
  const cursorKey = `evm_orderbook_recovery_cursor:${walletAddress}`;
  const shared = {
    settings: new Map([[cursorKey, "100"]]),
    orders: new Map(),
    scans: [],
    failNextScan: true,
    scanThroughBlock: 110n,
  };

  const failedResponse = await postRecovery(createRouteProcess(shared));
  assert.equal(failedResponse.statusCode, 502);
  assert.equal(shared.settings.get(cursorKey), "100", "RPC failure must not advance the recovery cursor");

  const retryResponse = await postRecovery(createRouteProcess(shared));
  assert.equal(retryResponse.statusCode, 200);
  assert.deepEqual(shared.scans, ["37", "37"], "retry must repeat the bounded overlapping range");
  assert.equal(shared.settings.get(cursorKey), "110");
  assert.equal(shared.orders.size, 1);
});

test("EVM recovery reconciles a removed event and recovers replacement-chain orders", async () => {
  const cursorKey = `evm_orderbook_recovery_cursor:${walletAddress}`;
  const replacementOrder = {
    ...recoveredOrder,
    orderKey: `0x${"8".repeat(64)}`,
    lockTxHash: `0x${"9".repeat(64)}`,
  };
  const shared = {
    settings: new Map([[cursorKey, "110"]]),
    orders: new Map([[
      `evm-recovered:${orderKey}`,
      {
        id: `evm-recovered:${orderKey}`,
        ...recoveredOrder,
        fundingRef: `evm-order:1:${escrowAddress}:${orderKey}:${lockTxHash}`,
        status: "open",
      },
    ]]),
    scans: [],
    chainOrders: [replacementOrder],
    orphanedOrderKeys: [orderKey],
    scanThroughBlock: 120n,
  };

  const response = await postRecovery(createRouteProcess(shared));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(shared.scans, ["47"], "recovery must revisit the 64-block overlap");
  assert.equal(shared.orders.get(`evm-recovered:${orderKey}`).status, "cancelled");
  assert.equal(shared.orders.get(`evm-recovered:${replacementOrder.orderKey}`).status, "recovery_quarantined");
  assert.equal(shared.orders.size, 2, "the replacement-chain order is recorded once");
  assert.equal(shared.settings.get(cursorKey), "120");

  const replayResponse = await postRecovery(createRouteProcess(shared));
  assert.equal(replayResponse.statusCode, 200);
  assert.equal(shared.orders.size, 2, "replaying the overlap must not duplicate valid orders");
});

test("EVM recovery deletes dormant cursors but preserves active and recently used cursors", async () => {
  const cursorKey = `evm_orderbook_recovery_cursor:${walletAddress}`;
  const recentWallet = `0x${"6".repeat(40)}`;
  const recentCursorKey = `evm_orderbook_recovery_cursor:${recentWallet}`;
  const staleWallet = `0x${"7".repeat(40)}`;
  const staleCursorKey = `evm_orderbook_recovery_cursor:${staleWallet}`;
  const now = Date.now();
  const retentionMs = 90 * 24 * 60 * 60 * 1000;
  const shared = {
    settings: new Map([[cursorKey, "100"], [recentCursorKey, "200"], [staleCursorKey, "300"]]),
    settingUpdatedAt: new Map([
      [cursorKey, now - retentionMs - 1],
      [recentCursorKey, now - 10 * 24 * 60 * 60 * 1000],
      [staleCursorKey, now - retentionMs - 1],
    ]),
    orders: new Map(),
    scans: [],
    scanThroughBlock: 110n,
  };

  const response = await postRecovery(createRouteProcess(shared));
  assert.equal(response.statusCode, 200);
  assert.equal(shared.settings.get(cursorKey), "110", "the active recovery cursor remains and advances");
  assert.equal(shared.settings.get(recentCursorKey), "200", "a recently used wallet cursor is retained");
  assert.equal(shared.settings.has(staleCursorKey), false, "an expired inactive cursor is removed");
  assert.ok(
    shared.settingUpdatedAt.get(cursorKey) >= now,
    "the active cursor is marked as recently used before cleanup",
  );
});

test("recovery refuses missing ownership proof before scan or writes", async () => {
  const shared = { settings: new Map(), orders: new Map(), scans: [], rejectProof: true };
  const response = await postRecovery(createRouteProcess(shared));
  assert.equal(response.statusCode, 401);
  assert.equal(shared.scans.length, 0);
  assert.equal(shared.orders.size, 0);
});

test("discovery quarantines even under kill switch; activation is independently gated", async () => {
  const shared = { settings: new Map(), orders: new Map(), scans: [], env: { TRADING_KILL_SWITCH: "true", TRADING_ENABLED: "true" } };
  const discovery = await postRecovery(createRouteProcess(shared));
  assert.equal(discovery.statusCode, 200);
  const row = shared.orders.get(`evm-recovered:${orderKey}`);
  assert.equal(row.status, "recovery_quarantined");
  const blocked = await postRecovery(createRouteProcess(shared), { activateOrderKey: orderKey, lockTxHash });
  assert.equal(blocked.statusCode, 503);
  assert.equal(row.status, "recovery_quarantined");
  assert.equal(shared.authContexts.length, 1, "blocked activation consumes no proof");
});

test("activation requires existing quarantine, exact lock, proof, active priced pair and cap", async () => {
  const request = { activateOrderKey: orderKey, lockTxHash };
  const pilotEnv = { TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false", EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true", SPOT_MAX_ORDER_NOTIONAL: "0.01", SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05", SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05", SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH", SPOT_TRADING_USER_ALLOWLIST: walletAddress };
  for (const change of [
    { env: {} },
    { env: { ...pilotEnv, SPOT_MAX_ORDER_NOTIONAL: "0.0000001" } },
    { env: { ...pilotEnv, SPOT_TRADING_USER_ALLOWLIST: "0x" + "8".repeat(40) } },
    { env: pilotEnv, market: null },
    { env: pilotEnv, pairEnabled: false },
    { env: pilotEnv, rejectProof: true },
  ]) {
    const shared = { settings: new Map(), orders: new Map(), scans: [] };
    await postRecovery(createRouteProcess(shared));
    Object.assign(shared, change);
    const denied = await postRecovery(createRouteProcess(shared), request);
    assert.ok(denied.statusCode >= 400);
    assert.equal(shared.orders.get(`evm-recovered:${orderKey}`).status, "recovery_quarantined");
  }
  const shared = { settings: new Map(), orders: new Map(), scans: [], env: pilotEnv };
  assert.equal((await postRecovery(createRouteProcess(shared), request)).statusCode, 409);
  assert.equal(shared.orders.size, 0);
  await postRecovery(createRouteProcess(shared));
  assert.equal((await postRecovery(createRouteProcess(shared), { ...request, lockTxHash: laterChunkTxHash })).statusCode, 409);
  const activated = await postRecovery(createRouteProcess(shared), request);
  assert.equal(activated.statusCode, 200);
  assert.equal(activated.body.activated, true);
  assert.equal(shared.orders.get(`evm-recovered:${orderKey}`).status, "open");
  assert.equal(shared.authContexts.at(-1).action, "orders.activate-recovered-evm");
  assert.equal(shared.authContexts.at(-1).orderKey, orderKey);
  assert.equal(shared.authContexts.at(-1).lockTxHash, lockTxHash);
});
