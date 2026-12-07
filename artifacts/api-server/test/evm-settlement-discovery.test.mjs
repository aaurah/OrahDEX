import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { parseAbi } from "viem";

const source = await readFile(new URL("../src/lib/evmSettlementDiscovery.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const address = `0x${"1".repeat(40)}`;
const hash = n => `0x${n.toString(16).padStart(64, "0")}`;
const event = (n, blockNumber) => ({
  address, transactionHash: hash(n), blockNumber, removed: false,
  args: { buyOrderId: hash(n + 100), sellOrderId: hash(n + 200) },
});
function harness() {
  const setup = {
    available: true, chainId: 1, head: 2002n, deployment: 1n, cursor: null,
    enabled: "true",
    logs: [event(1, 1900n), event(2, 200n)], recorded: new Set(),
    known: true, busy: false, fail: false, calls: [], reconciled: [], ranges: [],
  };
  const exports = {};
  const db = { pool: { query: async (sql, params) => {
    setup.calls.push([sql, params]);
    if (sql.startsWith("SELECT value")) return { rows: setup.cursor ? [{ value: setup.cursor }] : [] };
    if (sql.startsWith("SELECT id FROM trades")) return { rows: setup.recorded.has(params[0]) ? [{ id: "trade" }] : [] };
    if (sql.startsWith("SELECT id FROM orders")) return { rows: setup.known ? [{ id: "buy" }, { id: "sell" }] : [] };
    if (sql.startsWith("INSERT INTO platform_settings")) setup.cursor = params[1];
    return { rows: [] };
  } } };
  const dependencies = {
    "@workspace/db": db,
    "./evmOrderbookEscrow.js": {
      ORDERBOOK_ESCROW_ABI: parseAbi(["event OrderSettled(bytes32 indexed settlementId,bytes32 indexed buyOrderId,bytes32 indexed sellOrderId,address buyer,address seller,uint256 baseAmount,uint256 grossQuoteAmount,uint256 feeAmount)"]),
      getDeployedOrderbookEscrowConfig: async () => ({ available: setup.available, address }),
      getDeploymentBlock: () => setup.deployment,
      publicClient: () => ({
        getChainId: async () => setup.chainId,
        getBlockNumber: async () => setup.head,
        getLogs: async range => {
          setup.ranges.push(range);
          return setup.logs.filter(log => log.blockNumber >= range.fromBlock && log.blockNumber <= range.toBlock);
        },
      }),
    },
    "./evmSettlementRecovery.js": { reconcileSettlementProof: async (tx, options) => {
      assert.equal(options.discover, true);
      setup.reconciled.push(tx);
      if (setup.fail) throw Error("Receipt verification failed");
      if (setup.busy) return false;
      setup.recorded.add(tx); options.onReconciled?.("A8/ETH"); return true;
    } },
  };
  vm.runInNewContext(compiled, {
    exports, process: { env: { get EVM_ORDERBOOK_SETTLEMENT_DISCOVERY_ENABLED() { return setup.enabled; } } },
    require: path => { assert.ok(path in dependencies, path); return dependencies[path]; },
  });
  return { setup, discover: exports.discoverConfirmedSettlements };
}

test("discovers recent lost callbacks before backfilling bounded history and persists a contract-specific cursor", async () => {
  const h = harness(), symbols = [];
  await h.discover(symbol => symbols.push(symbol));
  assert.deepEqual(h.setup.reconciled, [hash(1), hash(2)]);
  assert.equal(h.setup.cursor, "1001");
  assert.deepEqual(symbols, ["A8/ETH", "A8/ETH"]);
  assert.ok(h.setup.ranges.every(r => r.toBlock - r.fromBlock < 1000n && r.toBlock <= 2000n));
  assert.ok(h.setup.calls.some(([sql, args]) => sql.includes("GREATEST") && args[0] === `evm-settlement-scan:1:${address}`));
  await h.discover();
  assert.equal(h.setup.reconciled.length, 2);
});

test("busy or invalid known proofs retain the historical cursor for retry", async () => {
  for (const fail of [false, true]) {
    const h = harness(); h.setup.logs = [event(2, 200n)];
    h.setup.fail = fail; h.setup.busy = !fail;
    if (fail) await assert.rejects(() => h.discover(), /verification failed/);
    else await h.discover();
    assert.equal(h.setup.cursor, null);
    h.setup.busy = h.setup.fail = false;
    await h.discover();
    assert.equal(h.setup.recorded.size, 1);
  }
});

test("caps new receipt reconciliation and recovers the remainder on the next pass", async () => {
  const h = harness(); h.setup.logs = Array.from({ length: 7 }, (_, i) => event(i + 1, 1900n));
  await h.discover(); assert.equal(h.setup.recorded.size, 5);
  await h.discover(); assert.equal(h.setup.recorded.size, 7);
});

test("does not import unknown order pairs, unconfirmed or removed events", async () => {
  const h = harness(); h.setup.known = false;
  h.setup.logs.push(event(3, 2001n), { ...event(4, 1901n), removed: true });
  await h.discover();
  assert.equal(h.setup.reconciled.length, 0);
  assert.equal(h.setup.recorded.size, 0);
});

test("requires a verified deployment on Ethereum and does not overlap concurrent passes", async () => {
  const h = harness(); h.setup.available = false; await h.discover();
  assert.equal(h.setup.calls.length, 0);
  h.setup.available = true; h.setup.chainId = 11155111;
  await assert.rejects(() => h.discover(), /chain/);
  assert.equal(h.setup.calls.length, 0);
  h.setup.chainId = 1;
  await Promise.all([h.discover(), h.discover()]);
  assert.equal(h.setup.ranges.length, 2);
});

test("historical discovery is opt-in and a release cannot silently activate data repair", async () => {
  const h = harness(); h.setup.enabled = undefined;
  await h.discover();
  assert.equal(h.setup.calls.length, 0);
  assert.equal(h.setup.ranges.length, 0);
  h.setup.enabled = "true";
  await h.discover();
  assert.equal(h.setup.recorded.size, 2);
});
