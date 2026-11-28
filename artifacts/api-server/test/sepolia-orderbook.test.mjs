import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
const routeStart = source.indexOf('router.post("/orders/recover-evm"');
const routeEnd = source.indexOf('router.post("/orders/recover-locked"', routeStart);
assert.ok(routeStart >= 0 && routeEnd > routeStart, "EVM recovery route must be found");
const recoveryRouteSource = source.slice(routeStart, routeEnd);

const walletAddress = `0x${"1".repeat(40)}`;
const orderKey = `0x${"4".repeat(64)}`;
const escrowAddress = `0x${"3".repeat(40)}`;
const lockTxHash = `0x${"2".repeat(64)}`;
const recoveredOrder = {
  orderKey,
  lockTxHash,
  escrowAddress,
  side: "buy",
  baseToken: `0x${"0".repeat(40)}`,
  quoteToken: `0x${"5".repeat(40)}`,
  originalBaseAmountRaw: "1000000000000000000",
  remainingBaseAmountRaw: "1000000000000000000",
  limitPriceX18: "2000000000000000000",
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

function createDatabase(shared) {
  const ordersTable = new Proxy({}, { get: (_target, key) => String(key) });
  const db = {
    select: () => {
      const query = {
        from: () => query,
        where: (conditions) => {
          const fundingCondition = conditions.flat().find((condition) => condition?.column === "fundingRef");
          query.recoveryRows = conditions.flat().some((condition) =>
            condition?.sql?.includes("evm-recovered:%"),
          );
          query.fundingRef = fundingCondition?.value;
          return query;
        },
        limit: async () => {
          if (query.recoveryRows) {
            return [...shared.orders.values()]
              .filter((order) => order.status === "open" && order.id.startsWith("evm-recovered:"))
              .map(({ id }) => ({ id }));
          }
          const row = [...shared.orders.values()].find((order) => order.fundingRef === query.fundingRef);
          return row ? [{ id: row.id }] : [];
        },
        then(resolve, reject) {
          return query.limit().then(resolve, reject);
        },
      };
      return query;
    },
    update: () => ({
      set: (fields) => ({
        where: async (condition) => {
          const conditions = Array.isArray(condition) ? condition : [condition];
          const id = conditions.find((entry) => entry?.column === "id")?.value;
          const status = conditions.find((entry) => entry?.column === "status")?.value;
          const row = shared.orders.get(id);
          if (row && (!status || row.status === status)) Object.assign(row, fields);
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
    and: (...conditions) => conditions,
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
    ethereumSymbolForAddress: (address) => address === recoveredOrder.baseToken ? "ETH" : "USDT",
    formatUnits: (value) => String(Number(value) / 1e18),
    mulDiv: (left, right, divisor) => left * right / divisor,
    Date,
  });
  vm.runInContext(recoveryRouteSource, context);
  assert.equal(typeof recoveryHandler, "function", "recovery route handler should register");
  return recoveryHandler;
}

async function postRecovery(handler) {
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
    body: { walletAddress },
    log: { info() {}, warn() {}, error() {} },
  }, response);
  return response;
}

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
  assert.equal(shared.orders.get(`evm-recovered:${replacementOrder.orderKey}`).status, "open");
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
