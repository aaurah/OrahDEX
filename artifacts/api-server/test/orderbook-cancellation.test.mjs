import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const walletAddress = `0x${"1".repeat(40)}`;
const txHash = `0x${"2".repeat(64)}`;
const fundingRef = `evm-order:1:0x${"3".repeat(40)}:0x${"4".repeat(64)}`;
const source = await readFile(new URL("../../bsv-dex/src/lib/orderbookCancellation.ts", import.meta.url), "utf8");
const apiRouteSource = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source.replace("import.meta.env.BASE_URL", '"/"'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness({
  responses = [],
  saved = [],
  cancelError,
  onchain = { maker: walletAddress, remainingBaseAmount: 10n, remainingEscrowAmount: 10n, active: true },
} = {}) {
  const storage = new Map([
    ["orahdex:pending-evm-orderbook-cancellations:v1", JSON.stringify(saved)],
  ]);
  const requests = [];
  let walletTransactions = 0;
  const exports = {};
  const context = vm.createContext({
    exports,
    require: (name) => {
      if (String(name).includes("walletReadProof")) {
        return {
          getWalletReadProof: async () => ({ sig: "test-sig", bundleId: "test-bundle", nonce: "test-nonce", expiresAt: 9999999999999 }),
        };
      }
      if (String(name).includes("tradeAuth")) {
        return { signWalletMessage: async () => "test-sig" };
      }
      return {
        cancelOrderbookOrder: async (params) => {
          walletTransactions += 1;
          params.onSubmitted?.(txHash);
          if (cancelError) throw cancelError;
          return { txHash, explorerUrl: `https://etherscan.io/tx/${txHash}` };
        },
        readEvmOrderbookOrder: async () => onchain,
      };
    },
    window: { localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) } },
    AbortSignal,
    URLSearchParams,
    setTimeout: (callback) => { callback(); return 0; },
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (!response) throw new Error("No response configured");
      return { ok: response.status < 400, status: response.status, json: async () => response.body };
    },
  });
  vm.runInContext(compiled, context);
  return { api: exports, requests, walletTransactions: () => walletTransactions, pending: () => JSON.parse(storage.values().next().value) };
}

const orderResponse = { status: 200, body: { walletAddress, status: "open" } };
const successResponse = { status: 200, body: { status: "cancelled" } };
const params = { orderId: "test-order", walletAddress, fundingRef, isOrahWallet: false };

test("confirmed cancel retries a failed API update using the same hash", async () => {
  const h = harness({ responses: [orderResponse, new Error("network unavailable"), { status: 503, body: {} }, successResponse] });
  const result = await h.api.cancelEvmOrderbookOrder(params);
  assert.equal(result.status, "cancelled");
  assert.equal(h.walletTransactions(), 1);
  assert.match(h.requests[0].url, /\/api\/orders\/test-order\?/);
  assert.ok(h.requests[0].url.includes(`walletAddress=${walletAddress}`));
  // Bearer proof travels in headers only, never in the URL.
  assert.ok(!h.requests[0].url.includes("test-sig"), "proof sig leaked into URL");
  assert.ok(!h.requests[0].url.includes("test-nonce"), "proof nonce leaked into URL");
  assert.ok(!h.requests[0].url.includes("expiresAt"), "proof expiry leaked into URL");
  assert.equal(h.requests[0].headers["x-wallet-read-sig"], "test-sig");
  assert.equal(h.requests[0].headers["x-wallet-read-nonce"], "test-nonce");
  assert.equal(h.requests[0].headers["x-wallet-read-bundle"], "test-bundle");
  assert.equal(h.requests[0].headers["x-wallet-read-expires"], "9999999999999");
  assert.equal(h.requests.filter((request) => request.method === "DELETE").length, 3);
  for (const request of h.requests.filter((request) => request.method === "DELETE")) {
    assert.equal(JSON.parse(request.body).orderbookCancelTxHash, txHash);
    assert.ok(request.signal);
  }
  assert.equal(h.pending().length, 0);
});

test("a saved submitted hash retries only the API after reload", async () => {
  const h = harness({
    saved: [{ orderId: params.orderId, walletAddress, txHash, createdAt: Date.now() }],
    responses: [successResponse],
  });
  await h.api.cancelEvmOrderbookOrder(params);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, "DELETE");
});

test("wallet handoff confirmation failure retains the submitted hash", async () => {
  const h = harness({ responses: [orderResponse], cancelError: new Error("receipt timeout") });
  await assert.rejects(h.api.cancelEvmOrderbookOrder(params), /receipt timeout/);
  assert.equal(h.pending()[0].txHash, txHash);
  assert.equal(h.walletTransactions(), 1);
});

test("manual reconciliation verifies the proof without contacting the wallet", async () => {
  const h = harness({ responses: [successResponse] });
  await h.api.reconcileEvmOrderbookCancellation({ orderId: params.orderId, walletAddress, txHash });
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.pending().length, 0);
});

test("background recovery retains proof on a lagging provider failure", async () => {
  const h = harness({
    saved: [{ orderId: params.orderId, walletAddress, txHash, createdAt: Date.now() }],
    responses: [{ status: 400, body: { error: "Receipt not found", code: "ORDERBOOK_CANCEL_INVALID" } }],
  });
  await h.api.retryPendingEvmOrderbookCancellations(walletAddress);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.pending().length, 1);
});

test("a rejected manual proof cannot remove the order or submit a transaction", async () => {
  const h = harness({ responses: [{ status: 400, body: { error: "Wrong maker", code: "ORDERBOOK_CANCEL_INVALID" } }] });
  await assert.rejects(h.api.reconcileEvmOrderbookCancellation({ orderId: params.orderId, walletAddress, txHash }), /Wrong maker/);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.pending().length, 0);
});

test("an active escrow can be cancelled even when the database says cancelled", async () => {
  const h = harness({
    responses: [
      { status: 200, body: { walletAddress, status: "cancelled" } },
      successResponse,
    ],
  });
  const result = await h.api.cancelEvmOrderbookOrder(params);
  assert.equal(result.status, "cancelled");
  assert.equal(h.walletTransactions(), 1);
  assert.equal(h.requests.filter((request) => request.method === "DELETE").length, 1);
});

test("confirmed on-chain cancellation reconciles without a second wallet transaction", async () => {
  const h = harness({
    onchain: { maker: walletAddress, remainingBaseAmount: 0n, remainingEscrowAmount: 0n, active: false },
    responses: [
      { status: 200, body: { walletAddress, status: "cancelled" } },
      {
        status: 200,
        body: { status: "cancelled", cancellationTxHash: txHash, refundConfirmed: true, balanceCredited: false },
      },
    ],
  });
  const result = await h.api.cancelEvmOrderbookOrder(params);
  assert.equal(result.txHash, txHash);
  assert.equal(result.refundConfirmed, true);
  assert.equal(result.balanceCredited, false);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.requests[1].method, "POST");
  assert.match(h.requests[1].url, /reconcile-evm-cancellation/);
});

test("escrow owned by a different wallet is never cancelled", async () => {
  const h = harness({
    onchain: { maker: `0x${"9".repeat(40)}`, remainingBaseAmount: 10n, remainingEscrowAmount: 10n, active: true },
    responses: [orderResponse],
  });
  await assert.rejects(h.api.cancelEvmOrderbookOrder(params), /owner does not match/);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.requests.length, 1);
});

test("no funds locked or confirmed refund means no retry transaction", async () => {
  const h = harness({
    onchain: { maker: walletAddress, remainingBaseAmount: 0n, remainingEscrowAmount: 0n, active: false },
    responses: [
      { status: 200, body: { walletAddress, status: "filled" } },
      { status: 409, body: { error: "No confirmed cancellation refund was found." } },
    ],
  });
  await assert.rejects(h.api.cancelEvmOrderbookOrder(params), /no active escrow funds remain/i);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.requests[1].method, "POST");
});

test("partial fills may cancel only while the contract still reports escrow", async () => {
  const h = harness({
    onchain: { maker: walletAddress, remainingBaseAmount: 4n, remainingEscrowAmount: 4n, active: true },
    responses: [
      { status: 200, body: { walletAddress, status: "partial", filledQuantity: "6", remainingQuantity: "4" } },
      successResponse,
    ],
  });
  await h.api.cancelEvmOrderbookOrder(params);
  assert.equal(h.walletTransactions(), 1);
});

test("failed placement with no saved order never submits a cancellation", async () => {
  const h = harness({ responses: [{ status: 404, body: { error: "Order not found" } }] });
  await assert.rejects(h.api.cancelEvmOrderbookOrder(params), /verify this order/);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.requests.length, 1);
});

test("server refund reconciliation requires a confirmed contract event and never credits ledger funds", () => {
  const start = apiRouteSource.indexOf('router.post("/orders/:orderId/reconcile-evm-cancellation"');
  const end = apiRouteSource.indexOf('// ── DELETE /orders/:orderId ──', start);
  assert.ok(start >= 0 && end > start, "refund reconciliation route exists");
  const route = apiRouteSource.slice(start, end);
  assert.match(route, /findConfirmedEvmOrderbookCancellation/);
  assert.match(route, /refundConfirmed:\s*true/);
  assert.match(route, /balanceCredited:\s*false/);
  assert.doesNotMatch(route, /unlockFunds|recordPlatformFee|UPDATE user_balances|INSERT INTO user_balances/);
});

test("a saved proof can reconcile an incorrectly cancelled server row", async () => {
  const h = harness({
    saved: [{ orderId: params.orderId, walletAddress, txHash, createdAt: Date.now() }],
    responses: [successResponse],
  });
  const result = await h.api.cancelEvmOrderbookOrder(params);
  assert.equal(result.txHash, txHash);
  assert.equal(h.walletTransactions(), 0);
  assert.equal(h.requests[0].method, "DELETE");
});
