import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import {
  reconstructCumulativeExecutedNotional, recoveredExecutedTotalRaw,
  planRecoveredOrderUpdate, decideNonceAllocation, classifySettlementEvidence,
} from "../src/lib/escrowRelayerGuard.mjs";
import { evaluateAggregateHeadroom } from "../src/lib/auditGaps.mjs";

const E = (n) => BigInt(n) * 10n ** 18n;

test("ER-T01 sell fill above limit: single-event/filled*limit undercount is unknown, full verified events reconstruct", () => {
  // Two sell fills: 100 @2 then 100 @3 (limit 1). Cumulative 200, gross 500.
  const events = [
    { settlementId: "0x01", baseAmountRaw: E(100), grossQuoteAmountRaw: E(200), verified: true },
    { settlementId: "0x02", baseAmountRaw: E(100), grossQuoteAmountRaw: E(300), verified: true },
  ];
  assert.deepEqual(
    reconstructCumulativeExecutedNotional({ cumulativeFilledRaw: E(200), events }),
    { known: true, totalRaw: E(500) });
  // Only the second event known: base sum != cumulative -> unknown, not 300.
  assert.deepEqual(
    reconstructCumulativeExecutedNotional({ cumulativeFilledRaw: E(200), events: [events[1]] }),
    { known: false, totalRaw: null });
  // Unverified or duplicated events never reconstruct.
  assert.equal(reconstructCumulativeExecutedNotional({
    cumulativeFilledRaw: E(200),
    events: [events[0], { ...events[1], verified: false }],
  }).known, false);
  assert.equal(reconstructCumulativeExecutedNotional({
    cumulativeFilledRaw: E(200), events: [events[0], events[0]],
  }).known, false);
  // Reconciling one event against a multi-fill row: exact only with known prior.
  assert.equal(recoveredExecutedTotalRaw({
    previousFilledRaw: 0n, previousTotalRaw: null, cumulativeFilledRaw: E(200),
    eventBaseRaw: E(100), eventGrossRaw: E(300),
  }), null);
  assert.equal(recoveredExecutedTotalRaw({
    previousFilledRaw: E(100), previousTotalRaw: E(200), cumulativeFilledRaw: E(200),
    eventBaseRaw: E(100), eventGrossRaw: E(300),
  }), E(500));
  // Aggregate: NULL-total sell row is unknown (filled*limit would say 200);
  // NULL-total buy row remains bounded by filled*limit.
  const sell = evaluateAggregateHeadroom([
    { symbol: "A8/ETH", walletAddress: "0xAAA", side: "sell", total: null, filledQuantity: "200", price: "1", status: "filled" },
  ], { quoteAsset: "ETH", systemCap: "1000", walletCap: "1000", walletAddress: "0xaaa" });
  assert.equal(sell.system.reliable, false);
  assert.equal(sell.wallet.reliable, false);
  const buy = evaluateAggregateHeadroom([
    { symbol: "A8/ETH", walletAddress: "0xAAA", side: "buy", total: null, filledQuantity: "200", price: "1", status: "filled" },
  ], { quoteAsset: "ETH", systemCap: "1000", walletCap: "1000", walletAddress: "0xaaa" });
  assert.equal(buy.system.reliable, true);
  assert.equal(buy.system.used, "200");
});

const planBase = {
  txHash: "0x" + "c".repeat(64), counterOrderId: "counter",
  originalRaw: E(200), remainingRaw: 0n, active: false,
  previousFilledRaw: E(200), previousTotalRaw: E(500),
  eventBaseRaw: E(100), eventGrossRaw: E(300), receiptSuccess: true,
};

test("ER-T02 shared reconciliation: replay preserves, quarantine/in-flight/cancelled/inactive never overwritten", () => {
  // Replay of an old event against a fully recorded row preserves total.
  const replay = planRecoveredOrderUpdate({
    ...planBase, row: { status: "filled", txid: "0x" + "9".repeat(64), matchedOrderId: "newer" },
  });
  assert.equal(replay.action, "update");
  assert.equal(replay.totalRaw, E(500));
  assert.equal(replay.preserveTxid, true);
  assert.equal(replay.preserveMatchedOrderId, true);
  // Quarantine excluded.
  assert.equal(planRecoveredOrderUpdate({
    ...planBase, row: { status: "recovery_quarantined", txid: null },
  }).action, "reject");
  // Foreign in-flight proof excluded; own proof reconciles.
  for (const status of ["pending", "processing", "settlement_pending"]) {
    assert.equal(planRecoveredOrderUpdate({
      ...planBase, row: { status, txid: "0x" + "9".repeat(64) },
    }).action, "reject", status);
    assert.equal(planRecoveredOrderUpdate({
      ...planBase, row: { status, txid: planBase.txHash },
    }).action, "update", status);
  }
  // Cancelled preserved, never reopened/re-totalled.
  assert.equal(planRecoveredOrderUpdate({
    ...planBase, remainingRaw: E(50), active: false, previousFilledRaw: E(150),
    row: { status: "cancelled", txid: null },
  }).action, "preserve");
  // Inactive with remainder is not inferred cancelled.
  assert.equal(planRecoveredOrderUpdate({
    ...planBase, remainingRaw: E(50), active: false, previousFilledRaw: E(150),
    row: { status: "open", txid: null },
  }).action, "reject");
  // Fill never decreases.
  assert.equal(planRecoveredOrderUpdate({
    ...planBase, remainingRaw: E(50), active: true,
    row: { status: "open", txid: null },
  }).action, "reject");
});

test("ER-T02b retry-sync requires signed ownership and delegates to shared reconciliation", async () => {
  const source = await readFile(new URL("../src/routes/orderRetry.ts", import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const handlers = new Map();
  const calls = [];
  let proofOk = false;
  const exports = {};
  vm.runInNewContext(output, {
    exports,
    require(name) {
      const deps = {
        express: { Router: () => ({ post: (path, ...cb) => handlers.set(path, cb.at(-1)) }) },
        "@workspace/db": { db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } },
        "@workspace/db/schema": { ordersTable: {} },
        "drizzle-orm": Object.fromEntries(["and", "eq", "ne", "asc", "sql"].map(n => [n, (...a) => a])),
        "../lib/evmOrderRetry.js": { prepareRetry: async () => ({}), retryFunding: () => ({}), retryPreparationContext: async () => ({}) },
        "../lib/evmSettlementRecovery.js": {
          reconcileSettlementProof: async (hash, options) => {
            calls.push([hash, options]); options.onReconciled("A8/ETH"); return true;
          },
        },
        "../lib/financialActionAuth.js": {
          requireFinancialActionProof: async (_req, res, wallet, context) => {
            calls.push(["proof", wallet, context]);
            if (!proofOk) { res.status(401).json({ error: "signature required" }); return false; }
            return true;
          },
        },
        "./markets.js": { invalidateMarketOrderCaches() {} },
        "../lib/orderExposureLock.js": { orderExposureLock: (_req, _res, next) => next() },
      };
      assert.ok(name in deps, `Unexpected dependency ${name}`);
      return deps[name];
    },
  });
  const wallet = "0x" + "2".repeat(40), txHash = "0x" + "c".repeat(64);
  const call = async () => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(p) { this.payload = p; }, setHeader() {} };
    await handlers.get("/orders/:id/retry-sync")(
      { body: { walletAddress: wallet, txHash }, params: { id: "buy-id" }, log: { warn() {} } }, res);
    return res;
  };
  // Unsigned: rejected before any reconciliation.
  assert.equal((await call()).code, 401);
  assert.equal(calls.filter(c => c[0] === txHash).length, 0);
  // Signed: proof bound to action+order+hash, shared reconciler only.
  proofOk = true;
  const ok = await call();
  assert.equal(ok.code, 200);
  assert.deepEqual({ ...calls.find(c => c[0] === "proof")[2] },
    { action: "orders.retry-sync", orderId: "buy-id", txHash });
  const [, options] = calls.find(c => c[0] === txHash);
  assert.equal(options.discover, true);
  assert.equal(options.orderId, "buy-id");
  assert.equal(options.walletAddress, wallet);
});

test("ER-T03 nonce allocation examines all rows and clears only on finality", async () => {
  // 25 confirmed rows then a withheld row beyond the old LIMIT 20.
  const rows = Array.from({ length: 25 }, (_, i) => (
    { nonce: i, status: "submitted", txState: "confirmed" }));
  rows.push({ nonce: 25, status: "withheld", txState: "not_found" });
  const blocked = decideNonceAllocation({ rows, chainPendingNonce: 99 });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /withheld.*25/);
  assert.equal(blocked.clear.length, 25);
  // Mempool-known hash does not clear, even with advanced pending nonce.
  for (const txState of ["mempool", "confirming", "not_found", "unknown"]) {
    const d = decideNonceAllocation({
      rows: [{ nonce: 5, status: "signed_unknown", txState }], chainPendingNonce: 9,
    });
    assert.equal(d.allowed, false, txState);
    assert.deepEqual(d.clear, []);
  }
  // Legacy txFound is only a mempool sighting.
  assert.equal(decideNonceAllocation({
    rows: [{ nonce: 5, status: "submitted", txFound: true }], chainPendingNonce: 6,
  }).allowed, false);
  // Terminal finality clears with its true terminal state.
  const cleared = decideNonceAllocation({
    rows: [
      { nonce: 5, status: "submitted", txState: "confirmed" },
      { nonce: 6, status: "signed_unknown", txState: "reverted" },
    ], chainPendingNonce: 7,
  });
  assert.equal(cleared.allowed, true);
  assert.deepEqual(cleared.clearStates, { 5: "confirmed", 6: "reverted" });
  // Submission journal query has no page limit.
  const submission = await readFile(
    new URL("../src/lib/evmSettlementSubmission.ts", import.meta.url), "utf8");
  assert.ok(!/LIMIT 20/.test(submission));
  assert.match(submission, /txFinality/);
});

test("ER-T04 withheld/signed is not broadcast; unknown is neither true nor false", async () => {
  assert.deepEqual(classifySettlementEvidence("withheld"),
    { evidenceState: "withheld", wasRealBroadcast: false });
  assert.deepEqual(classifySettlementEvidence("signed"),
    { evidenceState: "signed", wasRealBroadcast: false });
  assert.deepEqual(classifySettlementEvidence("not_signed"),
    { evidenceState: "not_signed", wasRealBroadcast: false });
  assert.deepEqual(classifySettlementEvidence("unknown"),
    { evidenceState: "unknown", wasRealBroadcast: null });
  assert.deepEqual(classifySettlementEvidence("submitted"),
    { evidenceState: "submitted", wasRealBroadcast: true });
  assert.deepEqual(classifySettlementEvidence("confirmed"),
    { evidenceState: "confirmed", wasRealBroadcast: true });
  const orders = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.ok(!orders.includes(
    'settlement: { evidenceState: "pending_confirmation", wasRealBroadcast: true }'));
  assert.match(orders, /SETTLEMENT_WITHHELD/);
  const escrow = await readFile(
    new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
  assert.match(escrow, /evidenceStage = "withheld"/);
  assert.match(escrow, /settlementEvidenceState: evidence\.evidenceState/);
});

test("ER-T05 aggregate SQL mirrors: sell/in-flight NULL total unknown in admission, signer and readiness", async () => {
  for (const path of ["../src/routes/orders.ts", "../src/lib/evmOrderbookEscrow.ts",
    "../src/routes/tradingReadiness.ts"]) {
    const src = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(src, /side = 'sell'/, path);
    assert.ok(!src.includes("total IS NULL AND price IS NULL"), path);
  }
  // In-flight NULL-total row is unknown in the pure mirror too.
  const inflight = evaluateAggregateHeadroom([
    { symbol: "A8/ETH", walletAddress: "0xAAA", side: "buy", total: null, filledQuantity: "0", price: "1", status: "settlement_pending" },
  ], { quoteAsset: "ETH", systemCap: "1000", walletCap: "1000", walletAddress: "0xaaa" });
  assert.equal(inflight.system.reliable, false);
});
