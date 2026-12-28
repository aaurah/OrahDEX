import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

test("old open orders are observed without status mutations or wallet transactions", async () => {
  const source = await readFile(new URL("../src/lib/selfHealing.ts", import.meta.url), "utf8");
  const entry = source.slice(source.indexOf("export function startOrderReconciler"));
  const orders = [
    { id: "funded", symbol: "A8/ETH", status: "open" },
    { id: "ledger", symbol: "BSV/USDT", status: "open" },
  ];
  let cycle;
  let mutations = 0;
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async n => orders.slice(0, n) }) }) }),
    update: () => { mutations++; throw new Error("Unverified order mutation"); },
  };
  const exports = {};
  const operators = Object.fromEntries(["lt", "eq", "and", "not"].map(name => [name, (...args) => args]));
  vm.runInNewContext(compile(entry), {
    exports,
    require: name => {
      if (name === "@workspace/db") return { db };
      if (name === "@workspace/db/schema") return { ordersTable: {} };
      if (name === "drizzle-orm") return operators;
      throw new Error(`Unexpected dependency: ${name}`);
    },
    logger: { info() {}, warn(error) { throw error; }, debug() {} },
    guardedInterval: (_name, callback) => { cycle = callback; },
  });
  exports.startOrderReconciler();
  await cycle();
  assert.equal(mutations, 0);
  assert.equal(orders[0].status, "open");
  assert.equal(orders[1].status, "open");
});

test("admin bulk repair endpoints reject without touching funds or database", async () => {
  const source = await readFile(new URL("../src/routes/adminDiagnostics.ts", import.meta.url), "utf8");
  const handlers = new Map();
  let queries = 0;
  const router = {
    get() {},
    post: (path, handler) => handlers.set(path, handler),
  };
  vm.runInNewContext(compile(source), {
    exports: {},
    require: name => {
      if (name === "express") return { Router: () => router };
      if (name === "@workspace/db") return { pool: { query() { queries++; throw new Error("Unsafe mutation"); } } };
      return {};
    },
  });
  for (const path of ["/repair/stuck-orders", "/repair/cancel-ghost-orders"]) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await handlers.get(path)({ body: {} }, res);
    assert.equal(res.code, 409);
    assert.equal(res.body.code, "VERIFIED_CANCELLATION_REQUIRED");
  }
  assert.equal(queries, 0);
});

test("Ethereum cancellation verifies proof even for a previously cancelled database row", async () => {
  const source = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  // Both verified-cancellation paths (DELETE /orders/:orderId and
  // POST /orders/:orderId/reconcile-evm-cancellation) must accept the same
  // cancellable statuses, including recovery_quarantined rows restored by
  // recovery: a quarantined order whose escrow cancellation is proven
  // on-chain must be reconcilable to cancelled, never stranded.
  // R26-9: in-flight settlement rows (pending/processing) and filled rows
  // must never be flipped to cancelled — that hid fills from the recovery
  // scan and the aggregate cap. They 409 until reconciliation finishes.
  const cancellable = "status IN ('open', 'partial', 'cancelled', 'recovery_quarantined')";
  assert.equal(source.split(cancellable).length - 1, 2);

  // DELETE path: ownership is checked before the evm-order branch, and the
  // on-chain cancellation proof is verified before the status CAS. The CAS
  // itself stays scoped to the owner wallet and the exact funding ref, so
  // widening the status list grants no credit and activates nothing.
  const deleteStart = source.indexOf('router.delete("/orders/:orderId"');
  const start = source.indexOf('if (existingOrder.fundingRef?.startsWith("evm-order:"))', deleteStart);
  const end = source.indexOf('\n    if (existingOrder.status === "cancelled")', start);
  assert.ok(deleteStart >= 0 && start > deleteStart && end > start);
  const ownership = source.slice(deleteStart, start);
  assert.ok(ownership.includes("sameWalletAddress(existingOrder.walletAddress, String(body.walletAddress))"));
  const handler = source.slice(start, end);
  assert.ok(handler.includes("await verifyEvmOrderbookCancelTx("));
  assert.ok(!handler.slice(0, handler.indexOf("await verifyEvmOrderbookCancelTx(")).includes('existingOrder.status === "cancelled"'));
  assert.ok(handler.indexOf("await verifyEvmOrderbookCancelTx(") < handler.indexOf(cancellable));
  assert.ok(handler.includes("AND LOWER(wallet_address) = LOWER($2)"));
  assert.ok(handler.includes("AND funding_ref = $4"));
  assert.match(handler, /status IN \('open', 'partial', 'cancelled', 'recovery_quarantined'\)/);

  // Reconcile path: same ownership + confirmed-cancellation proof before the
  // same CAS, and it still never credits an internal balance.
  const reconcileStart = source.indexOf('router.post("/orders/:orderId/reconcile-evm-cancellation"');
  const reconcileEnd = source.indexOf('router.delete("/orders/:orderId"', reconcileStart);
  assert.ok(reconcileStart >= 0 && reconcileEnd > reconcileStart);
  const reconcile = source.slice(reconcileStart, reconcileEnd);
  assert.ok(reconcile.includes("sameWalletAddress(order.walletAddress, walletAddress)"));
  assert.ok(reconcile.includes("await findConfirmedEvmOrderbookCancellation("));
  assert.ok(reconcile.indexOf("sameWalletAddress(order.walletAddress, walletAddress)") < reconcile.indexOf("await findConfirmedEvmOrderbookCancellation("));
  assert.ok(reconcile.indexOf("await findConfirmedEvmOrderbookCancellation(") < reconcile.indexOf(cancellable));
  assert.ok(reconcile.includes("AND LOWER(wallet_address) = LOWER($2)"));
  assert.ok(reconcile.includes("AND funding_ref = $4"));
  assert.ok(reconcile.includes("balanceCredited: false"));
});

for (const file of ["Spot.tsx", "mobile/MobileTrade.tsx", "mobile/MobilePortfolio.tsx"]) {
  test(`${file} leaves the real order status intact while cancellation is pending`, async () => {
    const source = await readFile(new URL(`../../bsv-dex/src/pages/${file}`, import.meta.url), "utf8");
    const start = source.indexOf("onMutate:");
    const followingCallbacks = ["onSuccess:", "onError:"]
      .map((name) => source.indexOf(name, start))
      .filter((index) => index > start);
    const end = Math.min(...followingCallbacks);
    assert.ok(start > 0 && end > start);
    const callback = source.slice(start + "onMutate:".length, end).trim().replace(/,$/, "");
    const cache = [{ id: "funded", status: "open" }];
    let pendingId;
    const onMutate = vm.runInNewContext(`(${callback})`, {
      setCancellingId: id => { pendingId = id; },
      setCancellingIds: setter => { pendingId = [...setter(new Set())][0]; },
      queryClient: { setQueryData() { throw new Error("Unconfirmed order mutation"); } },
    });
    await onMutate({ orderId: "funded" });
    assert.equal(pendingId, "funded");
    assert.equal(cache[0].status, "open");
  });
}
