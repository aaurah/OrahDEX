import { spotPilotDecision, evaluateOrderLimits, planExecutionCappedFill } from "../src/lib/spotTradingFlags.mjs";
import { validateSettlementBinding, assertPriorsNotUndercounted, broadcastAfterProof, decideNonceAllocation, planRecoveredOrderUpdate, reconstructCumulativeExecutedNotional, classifySettlementEvidence } from "../src/lib/escrowRelayerGuard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import * as viem from "viem";
import { settlementTransitionDecision } from "../src/lib/escrowDwR2.mjs";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const recoverySource = await readFile(new URL("../src/lib/evmSettlementRecovery.ts", import.meta.url), "utf8");
const escrowSource = await readFile(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
const queueSource = await readFile(new URL("../src/lib/evmSettlementSubmission.ts", import.meta.url), "utf8");
const settleSource = escrowSource.slice(escrowSource.indexOf("export interface SettlementPolicyContext"),
  escrowSource.indexOf("export async function getConfirmedEvmOrderSettlement("));
function evaluate(source, dependencies = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports, Date, setTimeout, clearTimeout, setInterval, clearInterval, ...globals,
    require(name) { assert.ok(name in dependencies, `Unexpected dependency ${name}`); return dependencies[name]; },
  });
  return exports;
}
function settlementLockDependencies(state = { locked: false, calls: [] }) {
  return {
    calls: state.calls,
    "./escrowRelayerGuard.mjs": { decideNonceAllocation },
    "./escrowDwR2.mjs": { settlementTransitionDecision },
    "@workspace/db": {
      pool: {
        async query(sql) {
          state.calls.push(sql);
          if (sql.includes("to_regclass('evm_settlement_submissions')")) {
            return { rows: [{ table_ok: true, column_count: 7, index_ok: true }] };
          }
          if (sql.includes("INSERT INTO evm_settlement_submissions")) return { rows: [{ settlement_id: "x" }] };
          if (sql.includes("UPDATE evm_settlement_submissions")) return { rows: [{ settlement_id: "x", status: "submitted" }] };
          if (sql.includes("evm_settlement_submissions")) return { rows: [] };
          throw new Error(`Unexpected settlement-journal SQL: ${sql}`);
        },
        async connect() {
          return {
            async query(sql) {
              state.calls.push(sql);
              if (sql.includes("pg_try_advisory_lock")) {
                if (state.locked) return { rows: [{ locked: false }] };
                state.locked = true;
                return { rows: [{ locked: true }] };
              }
              if (sql.includes("pg_advisory_unlock")) {
                state.locked = false;
                return { rows: [{ pg_advisory_unlock: true }] };
              }
              throw new Error(`Unexpected settlement-lock SQL: ${sql}`);
            },
            release() {},
          };
        },
      },
    },
  };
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
    wasSettled: false, chainId: 1, fillBase: base, fillQuote: quote,
    limitPrice: viem.parseUnits("0.00000105", 18), feeBps: 25n, failInsert: false,
    eventBuyer: buyer, destination: escrow, extraEvents: false,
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
      if (sql.includes("INSERT INTO trades")) {
        if (setup.failInsert) throw Error("Trade insert failed");
        setup.trades.add(params[0]);
      }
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
    ], [setup.eventBuyer, seller, setup.fillBase, setup.fillQuote, setup.fillQuote * setup.feeBps / 10_000n]),
  });
  const client = {
    getChainId: async () => setup.chainId,
    getTransactionCount: async () => 7,
    readContract: async ({ functionName, args } = {}) => functionName === "orders"
      ? (() => { const buy = args[0] === buyKey; return [
          buy ? buyer : seller, token, address("0"),
          viem.parseUnits("1000", 18), viem.parseUnits("1000", 18), viem.parseUnits("1000", 18),
          setup.limitPrice, 2_000_000_000n, buy ? 0 : 1, true]; })()
      : functionName === "settledFillHashes"
      ? (setup.wasSettled
        ? viem.keccak256(viem.encodeAbiParameters(
            viem.parseAbiParameters("bytes32, bytes32, bytes32, uint256, uint256"),
            [settlementId, buyKey, sellKey, base, quote]))
        : hash("0"))
      : setup.wasSettled,
    async waitForTransactionReceipt() {
      setup.calls.push(["wait"]);
      if (setup.waitingFails) throw Error("Receipt timeout");
      return { status: "success" };
    },
    async getTransactionReceipt() {
      if (setup.missing) throw Error("Receipt not found");
      return { status: setup.receiptStatus, blockNumber: 100n,
        logs: setup.receiptStatus === "success" ? setup.extraEvents ? [event(), event()] : [event()] : [] };
    },
    getTransaction: async () => ({ to: setup.destination, input: viem.encodeFunctionData({
      abi, functionName: "settle", args: [settlementId, buyKey, sellKey, base, quote],
    }) }),
    getBlockNumber: async () => 99n + setup.confirms,
    getBlock: async () => ({ timestamp: 1_800_000_000n }),
  };
  const funding = ref => { const parts = ref.split(":"); return { address: parts[2], key: parts[3] }; };
  const recovery = evaluate(recoverySource, {
    "@workspace/db": { pool: { connect: async () => connection, query: async () => ({
      rows: setup.rows.filter(r => ["processing", "settlement_pending"].includes(r.status))
        .map(r => ({ id: r.id, txid: r.txid })),
    }) } },
    viem,
    "./evmOrderbookEscrow.js": { ORDERBOOK_ESCROW_ABI: abi, publicClient: () => client,
      getDeploymentBlock: () => null,
      getDeployedOrderbookEscrowConfig: async () => ({ available: true, address: escrow }) },
    "./escrowRelayerGuard.mjs": { planRecoveredOrderUpdate, reconstructCumulativeExecutedNotional },
    "./evmOrderRetry.js": {
      retryFunding: funding,
      readRetryOrder: async (_address, key) => {
        const buy = key === buyKey;
        const original = viem.parseUnits(setup.rows.find(r => r.side === (buy ? "buy" : "sell")).quantity, 18);
        return { maker: buy ? buyer : seller, original,
          remaining: setup.backward || setup.receiptStatus === "reverted" ? original : original - setup.fillBase,
          price: setup.limitPrice, active: setup.active };
      },
      validateRetryOrder: (row, state) => {
        assert.equal(row.walletAddress, state.maker);
        assert.equal(row.chainId, 1);
      },
    },
    "./money.js": { formatUnits: viem.formatUnits, parseUnits: viem.parseUnits },
  });
  const queue = evaluate(queueSource, settlementLockDependencies());
  const settle = evaluate(settleSource, {}, {
    spotPilotDecision, evaluateOrderLimits, planExecutionCappedFill,
    process: { env: { TRADING_ENABLED: "true", get TRADING_KILL_SWITCH() { return setup.killSwitch ? "true" : "false"; }, EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true", SPOT_MAX_ORDER_NOTIONAL: "0.01", SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05", SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05", SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH", SPOT_TRADING_USER_ALLOWLIST: buyer + "," + seller } },
    getEvmOrderbookEscrowConfig: async () => ({ available: true, address: escrow }),
    publicClient: () => client, ORDERBOOK_ESCROW_ABI: abi,
    getConfirmedEvmOrderSettlement: async () => ({ txHash, feeAmount: "0.00000098196" }),
    assetDetails: (symbol) => ({ decimals: 18, address: symbol === "ETH" ? address("0") : token }),
    toUnits: (value, decimals) => viem.parseUnits(String(value), decimals),
    getRelayerAccount: () => ({ address: address("5") }),
    // R30 T1: independent relayer, disjoint from buyer/seller traders.
    getOrderbookRelayerAddresses: () => [address("5")],
    getEthRpcUrl: () => "https://stub.invalid", http: () => ({}), mainnet: {},
    keccak256: viem.keccak256, encodeFunctionData: viem.encodeFunctionData,
    encodeAbiParameters: viem.encodeAbiParameters, formatUnits: viem.formatUnits,
    parseAbiParameters: viem.parseAbiParameters,
    serializedSettlementSubmission: queue.serializedSettlementSubmission,
    assertRelayerNonceClear: queue.assertRelayerNonceClear,
    recordSignedSettlement: queue.recordSignedSettlement,
    markSettlementSubmission: queue.markSettlementSubmission,
    validateSettlementBinding, assertPriorsNotUndercounted, broadcastAfterProof, classifySettlementEvidence,
    pool: { query: async () => ({ rows: [{ buyer: "0", seller: "0", system: "0",
      buyer_unknown: "0", seller_unknown: "0", system_unknown: "0" }] }) },
    createWalletClient: () => ({
      prepareTransactionRequest: async request => ({ ...request, nonce: 7 }),
      signTransaction: async () => signed,
      sendRawTransaction: async () => {
        setup.calls.push(["broadcast"]);
        assert.ok(setup.rows.every(r => r.txid === txHash && r.status === "processing"));
        if (setup.sendingFails) throw Error("RPC send response lost");
        return txHash;
      },
    }),
    MIN_CONFIRMATIONS: 3n, ZERO_BYTES32: `0x${"00".repeat(32)}`,
  }).settleEvmOrderFill;
  const params = { settlementId, buyOrderKey: buyKey, sellOrderKey: sellKey,
    base: "A8", quote: "ETH", baseAmount: "374.08", grossQuoteAmount: "0.000392784",
    // E01: signer requires full policy context and revalidates caps.
    context: { symbol: "A8/ETH", buyerAddress: buyer, sellerAddress: seller, buyerOrderId: "buy", sellerOrderId: "sell",
      fillPrice: "0.00000105", buyerPriorExecutedNotional: "0", sellerPriorExecutedNotional: "0",
      buyerAggregatePriorNotional: "0", sellerAggregatePriorNotional: "0",
      systemAggregatePriorNotional: "0" } };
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
  const lockDependencies = settlementLockDependencies();
  const { serializedSettlementSubmission: submit } = evaluate(queueSource, lockDependencies);
  const order = [];
  const first = submit(async () => { order.push("first"); await new Promise(r => setTimeout(r, 10)); throw Error("fail"); });
  const second = submit(async () => { order.push("second"); return 2; });
  await assert.rejects(first);
  assert.equal(await second, 2);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(lockDependencies.calls.filter((sql) => sql.includes("pg_try_advisory_lock")).length, 2);
  assert.equal(lockDependencies.calls.filter((sql) => sql.includes("pg_advisory_unlock")).length, 2);
});

test("settlement submission lock rejects a concurrent API instance", async () => {
  const shared = { locked: false, calls: [] };
  const firstSubmit = evaluate(queueSource, settlementLockDependencies(shared)).serializedSettlementSubmission;
  const secondSubmit = evaluate(queueSource, settlementLockDependencies(shared)).serializedSettlementSubmission;
  let enteredSubmit;
  let finishSubmit;
  const entered = new Promise((resolve) => { enteredSubmit = resolve; });
  const hold = new Promise((resolve) => { finishSubmit = resolve; });
  const first = firstSubmit(async () => {
    enteredSubmit();
    await hold;
    return "sent";
  });
  await entered;
  await assert.rejects(
    secondSubmit(async () => "must not send"),
    /Another API instance is submitting/,
  );
  finishSubmit();
  assert.equal(await first, "sent");
  assert.equal(shared.locked, false);
});

test("a lost callback for the exact 375 A8 fill is recovered with integer amounts and its original block time", async () => {
  const h = harness();
  h.setup.fillBase = viem.parseUnits("375", 18);
  h.setup.fillQuote = viem.parseUnits("0.0001875", 18);
  h.setup.limitPrice = viem.parseUnits("0.0000005", 18);
  h.setup.feeBps = 10n;
  h.setup.rows.forEach(row => {
    row.quantity = row.remaining_quantity = "375"; row.status = "open";
    row.txid = hash("f");
  });
  const invalidated = [];
  const options = { discover: true, onReconciled: symbol => invalidated.push(symbol) };
  assert.equal(await h.recovery.reconcileSettlementProof(txHash, options), true);
  assert.ok(h.setup.rows.every(row => row.status === "filled" && row.remaining_quantity === "0"));
  const params = h.setup.calls.find(([sql]) => sql.includes("INSERT INTO trades"))[1];
  assert.deepEqual(Array.from(params.slice(3, 9)), ["0.0000005", "375", "0.0001875", "0.0000001875", "ETH", txHash]);
  assert.equal(params[9].getTime(), 1_800_000_000_000);
  assert.equal(await h.recovery.reconcileSettlementProof(txHash, options), true);
  assert.equal(h.setup.trades.size, 1);
  assert.deepEqual(invalidated, ["A8/ETH", "A8/ETH"]);
  assert.ok(h.setup.calls.some(([sql]) => sql.includes("ORDER BY id LIMIT 3 FOR UPDATE")));
  assert.ok(h.setup.calls.some(([sql]) => sql.includes("WHERE NOT EXISTS") && sql.includes("ON CONFLICT(id)")));
  assert.ok(!h.setup.calls.some(([sql]) => sql === "broadcast"));
});

test("discovery can restore missing history for filled rows without replacing a newer proof", async () => {
  const h = harness();
  h.setup.rows.forEach(row => { row.status = "filled"; row.txid = hash("e"); row.matched_order_id = "newer-link"; });
  assert.equal(await h.recovery.reconcileSettlementProof(txHash, { discover: true }), true);
  assert.equal(h.setup.trades.size, 1);
  assert.ok(h.setup.rows.every(row => row.txid === hash("e") && row.matched_order_id === "newer-link"));
});

test("discovered historical partial fills do not reopen cancelled residuals", async () => {
  const h = harness();
  h.setup.active = false;
  h.setup.rows.forEach(row => { row.status = row.side === "sell" ? "cancelled" : "filled"; });
  assert.equal(await h.recovery.reconcileSettlementProof(txHash, { discover: true }), true);
  assert.equal(h.setup.rows.find(row => row.side === "sell").status, "cancelled");
  assert.equal(h.setup.trades.size, 1);
});

test("failed canonical insert rolls back order updates and does not invalidate successful-fill caches", async () => {
  const h = harness(); h.setup.failInsert = true;
  h.setup.rows.forEach(row => { row.status = "open"; });
  let invalidated = false;
  await assert.rejects(() => h.recovery.reconcileSettlementProof(txHash, {
    discover: true, onReconciled: () => { invalidated = true; },
  }), /Trade insert failed/);
  assert.ok(h.setup.rows.every(row => row.status === "open" && row.filled_quantity === "0"));
  assert.equal(h.setup.trades.size, 0);
  assert.equal(invalidated, false);
});

test("discovery rejects wrong chain, owner, limits and foreign in-flight claims without recording a fill", async () => {
  for (const issue of ["rpc-chain", "order-chain", "maker", "recipient", "destination", "ambiguous",
    "fee", "buy-limit", "sell-limit", "claim", "pending", "unconfirmed"]) {
    const h = harness(); h.setup.rows.forEach(row => { row.status = "open"; });
    if (issue === "rpc-chain") h.setup.chainId = 11155111;
    if (issue === "order-chain") h.setup.rows[0].chain_id = 11155111;
    if (issue === "maker") h.setup.rows[0].wallet_address = address("9");
    if (issue === "recipient") h.setup.eventBuyer = address("9");
    if (issue === "destination") h.setup.destination = address("9");
    if (issue === "ambiguous") h.setup.extraEvents = true;
    if (issue === "fee") h.setup.feeBps = 10_001n;
    if (issue === "buy-limit") h.setup.limitPrice -= 1n;
    if (issue === "sell-limit") h.setup.limitPrice += 1n;
    if (issue === "claim") { h.setup.rows[0].status = "processing"; h.setup.rows[0].txid = hash("9"); }
    if (issue === "pending") h.setup.rows[0].status = "pending";
    if (issue === "unconfirmed") h.setup.confirms = 2n;
    if (issue === "unconfirmed") assert.equal(await h.recovery.reconcileSettlementProof(txHash, { discover: true }), false);
    else await assert.rejects(() => h.recovery.reconcileSettlementProof(txHash, { discover: true }), undefined, issue);
    assert.equal(h.setup.trades.size, 0, issue);
  }
});

test("discovery remains recipient-bound for a wallet-requested sync", async () => {
  const h = harness(); h.setup.rows.forEach(row => { row.status = "open"; });
  await assert.rejects(() => h.recovery.reconcileSettlementProof(txHash, {
    discover: true, orderId: "buy", walletAddress: seller,
  }), /does not belong/);
  assert.equal(h.setup.trades.size, 0);
});

test("the receipt worker includes settlement_pending proofs and refreshes market caches before discovery", async () => {
  const h = harness(); await h.recovery.retainSettlementProof("buy", "sell", txHash);
  h.setup.rows.forEach(row => { row.status = "settlement_pending"; });
  const sequence = [];
  await h.recovery.recoverPendingSettlements({ warn: (...args) => assert.fail(JSON.stringify(args)) },
    symbol => sequence.push(symbol), async () => { sequence.push("discovery"); });
  assert.deepEqual(sequence, ["A8/ETH", "discovery"]);
  assert.equal(h.setup.trades.size, 1);
  assert.ok(h.setup.calls.every(([sql]) => sql !== "broadcast"));
});

test("matcher retains processing claims on uncertain outcomes and uses deterministic trade history IDs", async () => {
  const route = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.match(route, /await retainSettlementProof\(id, match.id, txHash\)/);
  const catchBlock = route.slice(route.indexOf("} catch (fillErr"), route.indexOf("const broadcastTxid = fillResult"));
  assert.ok(catchBlock.indexOf("if (retainedSettlementHash)") < catchBlock.indexOf('status: "open"'));
  assert.match(catchBlock, /res.status\(withheld \? 409 : 202\)/); // ER-R04
  assert.match(route, /tradeId = `evm-settlement:/);
  assert.match(route, /finally \{\s*for \(const release of releaseSettlementOwners\) release\(\)/);
});

 test("pilot kill switch prevents settlement broadcast and proof mutation", async () => {
  const h = harness(); h.setup.killSwitch = true;
  await assert.rejects(h.settle(), /SPOT_KILL_SWITCH_ACTIVE/);
  assert.equal(h.setup.calls.some(c => c[0] === "broadcast"), false);
  assert.equal(h.setup.calls.some(c => c[0] === "BEGIN"), false);
});
