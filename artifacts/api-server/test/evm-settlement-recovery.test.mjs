import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import * as viem from "viem";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const recoverySource = await readFile(new URL("../src/lib/evmSettlementRecovery.ts", import.meta.url), "utf8");
const escrowSource = await readFile(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
const queueSource = await readFile(new URL("../src/lib/evmSettlementSubmission.ts", import.meta.url), "utf8");
const settleSource = escrowSource.slice(escrowSource.indexOf("export async function settleEvmOrderFill("),
  escrowSource.indexOf("export async function getConfirmedEvmOrderSettlement("));
function evaluate(source, dependencies = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports, Date, setTimeout, clearTimeout, setInterval, clearInterval, ...globals,
    require(name) { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; },
  });
  return exports;
}
const address = n => `0x${n.repeat(40)}`, hash = n => `0x${n.repeat(64)}`;
const escrow = address("1"), buyer = address("2"), seller = address("3"), token = address("4");
const buyKey = hash("a"), sellKey = hash("b"), settlementId = hash("d");
const signed = "0x0123", txHash = viem.keccak256(signed);
const base = viem.parseUnits("374.08", 18), sellBase = viem.parseUnits("374.08020941", 18);
const quote = viem.parseUnits("0.000392784", 18);
const abi = viem.parseAbi([
  "function settle(bytes32 settlementId,bytes32 buyOrderId,bytes32 sellOrderId,uint256 baseAmount,uint256 grossQuoteAmount)",
  "event OrderSettled(bytes32 indexed settlementId,bytes32 indexed buyOrderId,bytes32 indexed sellOrderId,address buyer,address seller,uint256 baseAmount,uint256 grossQuoteAmount,uint256 feeAmount)",
]);
function harness() {
  const row = (id, side, maker, key, amount) => ({
    id, side, symbol: "A8/ETH", wallet_address: maker, chain_id: 1, status: "pending",
    funding_ref: `evm-order:1:${escrow}:${key}:${hash("f")}`,
    quantity: amount, filled_quantity: "0", remaining_quantity: amount,
    txid: null, matched_order_id: id === "buy" ? null : "buy",
  });
  const setup = {
    rows: [row("buy", "buy", buyer, buyKey, "374.08"), row("sell", "sell", seller, sellKey, "374.08020941")],
    calls: [], trades: new Set(), confirms: 3n, receiptStatus: "success", missing: false, failSave: false,
    badKey: false, active: true, backward: false, sendingFails: false, waitingFails: false,
    wasSettled: false,
  };
  let snapshot;
  const connection = {
    async query(sql, params) {
      setup.calls.push([sql, params]);
      if (sql === "BEGIN") snapshot = { rows: structuredClone(setup.rows), trades: new Set(setup.trades) };
      if (sql === "ROLLBACK" && snapshot) { setup.rows = snapshot.rows; setup.trades = snapshot.trades; snapshot = undefined; }
      if (sql === "COMMIT") snapshot = undefined;
      if (sql.startsWith("SELECT id,status")) return { rows: setup.rows };
      if (sql.startsWith("SELECT * FROM orders")) return { rows: setup.rows };
      if (sql.includes("matched_order_id=CASE")) {
        if (setup.failSave) throw Error("Database unavailable");
        setup.rows.forEach(r => { r.status = "processing"; r.txid = params[0]; r.matched_order_id = r.id === "buy" ? "sell" : "buy"; });
      } else if (sql.startsWith("UPDATE orders SET quantity")) {
        const r = setup.rows.find(r => r.id === params[4]);
        [r.quantity, r.filled_quantity, r.remaining_quantity, r.status] = params;
      }
      if (sql.includes("INSERT INTO trades")) setup.trades.add(params[0]);
      return { rows: [] };
    },
    release() {},
  };
  const event = () => ({
    address: escrow,
    topics: viem.encodeEventTopics({ abi, eventName: "OrderSettled",
      args: { settlementId, buyOrderId: setup.badKey ? hash("9") : buyKey, sellOrderId: sellKey } }),
    data: viem.encodeAbiParameters([
      { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" },
    ], [buyer, seller, base, quote, quote * 25n / 10_000n]),
  });
  const client = {
    readContract: async () => setup.wasSettled,
    async waitForTransactionReceipt() {
      setup.calls.push(["wait"]);
      if (setup.waitingFails) throw Error("Receipt timeout");
      return { status: "success" };
    },
    async getTransactionReceipt() {
      if (setup.missing) throw Error("Receipt not found");
      return { status: setup.receiptStatus, blockNumber: 100n, logs: setup.receiptStatus === "success" ? [event()] : [] };
    },
    getTransaction: async () => ({ to: escrow, input: viem.encodeFunctionData({
      abi, functionName: "settle", args: [settlementId, buyKey, sellKey, base, quote],
    }) }),
    getBlockNumber: async () => 99n + setup.confirms,
    getBlock: async () => ({ timestamp: 1_800_000_000n }),
  };
  const funding = ref => { const parts = ref.split(":"); return { address: parts[2], key: parts[3] }; };
  const recovery = evaluate(recoverySource, {
    "@workspace/db": { pool: { connect: async () => connection, query: async () => ({
      rows: setup.rows.filter(r => r.status === "processing").map(r => ({ id: r.id, txid: r.txid })),
    }) } },
    viem,
    "./evmOrderbookEscrow.js": { ORDERBOOK_ESCROW_ABI: abi, publicClient: () => client,
      getDeployedOrderbookEscrowConfig: async () => ({ available: true, address: escrow }) },
    "./evmOrderRetry.js": {
      retryFunding: funding,
      readRetryOrder: async (_address, key) => {
        const buy = key === buyKey, original = buy ? base : sellBase;
        return { maker: buy ? buyer : seller, original,
          remaining: setup.backward || setup.receiptStatus === "reverted" ? original : original - base,
          active: setup.active };
      },
      validateRetryOrder: (row, state) => assert.equal(row.walletAddress, state.maker),
    },
    "./money.js": { formatUnits: viem.formatUnits, parseUnits: viem.parseUnits },
  });
  const queue = evaluate(queueSource);
  const settle = evaluate(settleSource, {}, {
    getEvmOrderbookEscrowConfig: async () => ({ available: true, address: escrow }),
    publicClient: () => client, ORDERBOOK_ESCROW_ABI: abi,
    getConfirmedEvmOrderSettlement: async () => ({ txHash, feeAmount: "0.00000098196" }),
    assetDetails: () => ({ decimals: 18 }),
    toUnits: (value, decimals) => viem.parseUnits(String(value), decimals),
    getRelayerAccount: () => ({ address: address("5") }),
    getEthRpcUrl: () => "https://stub.invalid", http: () => ({}), mainnet: {},
    keccak256: viem.keccak256, encodeFunctionData: viem.encodeFunctionData,
    serializedSettlementSubmission: queue.serializedSettlementSubmission,
    createWalletClient: () => ({
      prepareTransactionRequest: async request => request,
      signTransaction: async () => signed,
      sendRawTransaction: async () => {
        setup.calls.push(["broadcast"]);
        assert.ok(setup.rows.every(r => r.txid === txHash && r.status === "processing"));
        if (setup.sendingFails) throw Error("RPC send response lost");
        return txHash;
      },
    }),
    MIN_CONFIRMATIONS: 3n,
  }).settleEvmOrderFill;
  const params = { settlementId, buyOrderKey: buyKey, sellOrderKey: sellKey,
    base: "A8", quote: "ETH", baseAmount: "374.08", grossQuoteAmount: "0.000392784" };
  return { setup, recovery, settle: () => settle(params, h => recovery.retainSettlementProof("buy", "sell", h)) };
}

test("settlement proof commits for both orders before a transaction is broadcast", async () => {
  const h = harness();
  await h.settle();
  const calls = h.setup.calls.map(c => c[0]);
  assert.ok(calls.indexOf("COMMIT") < calls.indexOf("broadcast"));
  assert.ok(calls.indexOf("broadcast") < calls.indexOf("wait"));
  assert.equal(h.setup.rows[0].txid, txHash);
});

test("a proof-storage failure prevents broadcast and rolls back both order changes", async () => {
  const h = harness(); h.setup.failSave = true;
  await assert.rejects(h.settle, /Database unavailable/);
  assert.ok(!h.setup.calls.some(c => c[0] === "broadcast"));
  assert.ok(h.setup.rows.every(r => r.status === "pending" && !r.txid));
});

test("ambiguous send and confirmation timeouts preserve both processing claims", async () => {
  for (const option of ["sendingFails", "waitingFails"]) {
    const h = harness(); h.setup[option] = true;
    await assert.rejects(h.settle);
    assert.ok(h.setup.rows.every(r => r.status === "processing" && r.txid === txHash));
    h.setup.missing = true;
    await assert.rejects(() => h.recovery.reconcileSettlementProof(txHash));
    assert.ok(h.setup.rows.every(r => r.status === "processing"));
  }
});

test("a restarted process recovers confirmed fills exactly once without broadcasting", async () => {
  const h = harness(); await h.recovery.retainSettlementProof("buy", "sell", txHash);
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), true);
  assert.equal(h.setup.rows[0].status, "filled");
  assert.equal(h.setup.rows[1].status, "open");
  assert.equal(h.setup.rows[1].remaining_quantity, "0.00020941");
  assert.equal(h.setup.trades.size, 1);
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), false);
  assert.equal(h.setup.trades.size, 1);
  assert.ok(!h.setup.calls.some(c => c[0] === "broadcast"));
});

test("a confirmed settlement clears settlement_pending and preserves both proof links", async () => {
  const h = harness();
  await h.recovery.retainSettlementProof("buy", "sell", txHash);
  const before = h.setup.rows.map(row => ({ id: row.id, txid: row.txid, matched_order_id: row.matched_order_id }));
  h.setup.rows.forEach(row => { row.status = "settlement_pending"; });
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), true);
  assert.equal(h.setup.rows.find(row => row.id === "buy").status, "filled");
  const seller = h.setup.rows.find(row => row.id === "sell");
  assert.equal(seller.status, "open");
  assert.equal(seller.filled_quantity, "374.08");
  assert.equal(seller.remaining_quantity, "0.00020941");
  for (const proof of before) {
    const row = h.setup.rows.find(current => current.id === proof.id);
    assert.equal(row.txid, proof.txid);
    assert.equal(row.matched_order_id, proof.matched_order_id);
  }
  assert.equal(h.setup.trades.size, 1);
  assert.ok(!h.setup.calls.some(c => c[0] === "broadcast"));
});

test("unconfirmed receipts and mismatched events never reopen or fill orders", async () => {
  for (const option of ["unconfirmed", "badKey", "backward", "inactive"]) {
    const h = harness(); await h.recovery.retainSettlementProof("buy", "sell", txHash);
    if (option === "unconfirmed") h.setup.confirms = 2n;
    else if (option === "inactive") h.setup.active = false;
    else h.setup[option] = true;
    if (option === "unconfirmed") assert.equal(await h.recovery.reconcileSettlementProof(txHash), false);
    else await assert.rejects(() => h.recovery.reconcileSettlementProof(txHash));
    assert.ok(h.setup.rows.every(r => r.status === "processing"));
    assert.equal(h.setup.trades.size, 0);
  }
});

test("only a confirmed reverted receipt releases active orders without recording a trade", async () => {
  const h = harness(); await h.recovery.retainSettlementProof("buy", "sell", txHash);
  h.setup.receiptStatus = "reverted";
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), true);
  assert.ok(h.setup.rows.every(r => r.status === "open" && r.filled_quantity === "0"));
  assert.equal(h.setup.trades.size, 0);
});

test("recovery cannot race a current settlement owner", async () => {
  const h = harness(); await h.recovery.retainSettlementProof("buy", "sell", txHash);
  const release = h.recovery.ownSettlementOrders(["buy", "sell"]);
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), false);
  assert.throws(() => h.recovery.ownSettlementOrders(["buy"]), /already/);
  release();
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), true);
});

test("an older incoming proof is recovered without overwriting a counter-order's newer transaction", async () => {
  const h = harness(); await h.recovery.retainSettlementProof("buy", "sell", txHash);
  const counter = h.setup.rows.find(r => r.id === "sell");
  counter.status = "open"; counter.txid = hash("9"); counter.matched_order_id = "newer-order";
  counter.filled_quantity = "374.08"; counter.remaining_quantity = "0.00020941";
  assert.equal(await h.recovery.reconcileSettlementProof(txHash), true);
  assert.equal(h.setup.rows[0].status, "filled");
  assert.equal(counter.txid, hash("9"));
  assert.equal(counter.matched_order_id, "newer-order");
  assert.equal(counter.remaining_quantity, "0.00020941");
  assert.equal(h.setup.trades.size, 1);
});

test("submission nonce queue remains serialized after a failed submission", async () => {
  const { serializedSettlementSubmission: submit } = evaluate(queueSource);
  const order = [];
  const first = submit(async () => { order.push("first"); await new Promise(r => setTimeout(r, 10)); throw Error("fail"); });
  const second = submit(async () => { order.push("second"); return 2; });
  await assert.rejects(first);
  assert.equal(await second, 2);
  assert.deepEqual(order, ["first", "second"]);
});

test("matcher retains processing claims on uncertain outcomes and uses deterministic trade history IDs", async () => {
  const route = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.match(route, /await retainSettlementProof\(id, match.id, txHash\)/);
  const catchBlock = route.slice(route.indexOf("} catch (fillErr"), route.indexOf("const broadcastTxid = fillResult"));
  assert.ok(catchBlock.indexOf("if (retainedSettlementHash)") < catchBlock.indexOf('status: "open"'));
  assert.match(catchBlock, /res.status\(202\)/);
  assert.match(route, /tradeId = `evm-settlement:/);
  assert.match(route, /finally \{\s*for \(const release of releaseSettlementOwners\) release\(\)/);
});
