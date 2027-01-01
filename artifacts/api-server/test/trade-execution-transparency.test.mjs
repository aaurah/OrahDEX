// All chain receipts, provider responses and database operations here are MOCKS.
// These tests never connect to a chain, send an order, or move funds.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as unverifiedMoneyPaths from "../src/lib/unverifiedMoneyPaths.mjs";
import * as providerStatusEvidence from "../src/lib/providerStatusEvidence.mjs";

const nodeRequire = createRequire(import.meta.url);
async function load(relativePath, dependencies, globals = {}) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, {
    exports, Buffer, URL, URLSearchParams, AbortSignal, Date, BigInt, console,
    require(name) { return name in dependencies ? dependencies[name] : nodeRequire(name); },
    ...globals,
  });
  return exports;
}

const owner = `0x${"12".repeat(20)}`;
const otherOwner = `0x${"34".repeat(20)}`;
const contract = `0x${"ab".repeat(20)}`;
const orderKey = `0x${"56".repeat(32)}`;
const lockHash = `0x${"78".repeat(32)}`;
const cancelHash = `0x${"90".repeat(32)}`;
const blockHash = `0x${"11".repeat(32)}`;
const fundingRef = `evm-order:1:${contract}:${orderKey}:${lockHash}`;
const evidence = await load("../src/lib/tradeExecutionEvidence.ts", {
  viem: {
    decodeEventLog: ({ data }) => JSON.parse(data, (_key, value) =>
      typeof value === "string" && /^bigint:\d+$/.test(value) ? BigInt(value.slice(7)) : value),
    formatUnits: value => `${value / 10n ** 18n}.${String(value % 10n ** 18n).padStart(18, "0")}`,
  },
  "./evmOrderbookEscrow.js": { ORDERBOOK_ESCROW_ABI: [] },
});

function mockClient(event = "OrderCancelled", changes = {}) {
  const args = event === "OrderOpened"
    ? { orderId: orderKey, maker: owner, escrowAmount: "bigint:374080000000000000000" }
    : event === "OrderSettled"
      ? { buyOrderId: orderKey, sellOrderId: `0x${"99".repeat(32)}`, buyer: owner, seller: otherOwner,
        baseAmount: "bigint:2000000000000000000", grossQuoteAmount: "bigint:6000000000000", feeAmount: "bigint:6000000000" }
      : { orderId: orderKey, maker: owner, refundAmount: "bigint:374080000000000000000" };
  const receipt = { status: "success", blockNumber: 100n, blockHash,
    logs: [{ address: contract, data: JSON.stringify({ eventName: event, args }), topics: [] }] };
  return {
    getChainId: async () => 1,
    getTransactionReceipt: async () => receipt,
    getBlockNumber: async () => 102n,
    getBlock: async () => ({ hash: blockHash }),
    ...changes,
  };
}

test("MOCK: exact buy/sell snapshot amounts never relabel base quantity as quote spend", () => {
  const buy = evidence.exactExecutionAmounts({
    symbol: "A8/ETH", side: "buy", quantity: "374.08", total: "0.000001818577280471",
    filledQuantity: "0.000000000000000001", remainingQuantity: "0.07591459",
  });
  assert.equal(buy.amountIn, "0.000001818577280471 ETH");
  assert.equal(buy.amountFilled, "0.000000000000000001 A8");
  assert.equal(buy.amountRemaining, "0.07591459 A8");
  const sell = evidence.exactExecutionAmounts({ symbol: "A8/ETH", side: "sell", quantity: "374.08", total: null, filledQuantity: "0" });
  assert.equal(sell.amountIn, "374.08 A8");
});

test("MOCK: canonical funding identity rejects arbitrary chain, malformed contract and extra data", () => {
  assert.equal(evidence.parseExecutionFunding(fundingRef).key, orderKey);
  assert.equal(evidence.parseExecutionFunding(fundingRef.replace("evm-order:1:", "evm-order:56:")), null);
  assert.equal(evidence.parseExecutionFunding(`${fundingRef}:extra`), null);
  assert.equal(evidence.parseExecutionFunding("ledger:somewhere"), null);
  assert.equal(evidence.validExecutionId("../escape"), false);
  assert.equal(evidence.executionOwnerMatches(owner.toUpperCase().replace("0X", "0x"), owner), true);
  assert.equal(evidence.executionOwnerMatches("CaseSensitiveSolana", "casesensitivesolana"), false);
});

test("MOCK: original owner and exact escrow cancellation event required for verified refund", async () => {
  const result = await evidence.inspectOrderReceipt({ client: mockClient(), fundingRef, ownerAddress: owner, txHash: cancelHash });
  assert.equal(result.stage, "refund_confirmed");
  assert.equal(result.source, "chain_receipt");
  assert.equal(result.confirmations, 3);
  assert.match(result.detail, /374080000000000000000 base units/);
  const mismatch = await evidence.inspectOrderReceipt({ client: mockClient(), fundingRef, ownerAddress: otherOwner, txHash: cancelHash });
  assert.equal(mismatch.status, "neutral");
  assert.equal(mismatch.stage, "receipt_unmatched");
});

test("MOCK: funding receipt is not a completed trade", async () => {
  const result = await evidence.inspectOrderReceipt({ client: mockClient("OrderOpened"), fundingRef, ownerAddress: owner, txHash: lockHash });
  assert.equal(result.stage, "escrow_funded");
  assert.match(result.detail, /not a completed trade/);
});

test("MOCK: partial fill receipt never implies fully filled order or refreshed balance", async () => {
  const result = await evidence.inspectOrderReceipt({ client: mockClient("OrderSettled"), fundingRef, ownerAddress: owner, txHash: cancelHash });
  assert.equal(result.stage, "settlement_confirmed");
  assert.match(result.detail, /not that the entire order filled/);
});

test("MOCK: insufficient confirmations, RPC outage, and wrong chain cannot turn green", async () => {
  for (const changes of [
    { getBlockNumber: async () => 100n },
    { getChainId: async () => 56 },
    { getBlock: async () => { throw new Error("RPC timeout"); } },
  ]) {
    const result = await evidence.inspectOrderReceipt({ client: mockClient("OrderCancelled", changes), fundingRef, ownerAddress: owner, txHash: cancelHash });
    assert.notEqual(result.status, "verified");
    assert.notEqual(result.status, "failed");
  }
});

test("MOCK: missing/reorganized receipt invalidates prior confirmation, without resubmission", async () => {
  const client = mockClient("OrderCancelled", { getBlock: async () => ({ hash: `0x${"22".repeat(32)}` }) });
  const result = await evidence.inspectOrderReceipt({ client, fundingRef, ownerAddress: owner, txHash: cancelHash });
  assert.equal(result.stage, "chain_reorg");
  assert.equal(result.status, "pending");
  const missing = await evidence.inspectOrderReceipt({
    client: mockClient("OrderCancelled", { getTransactionReceipt: async () => { throw { name: "TransactionReceiptNotFoundError" }; } }),
    fundingRef, ownerAddress: owner, txHash: cancelHash,
  });
  assert.equal(missing.stage, "transaction_unknown");
});

test("MOCK: canonical reverted receipt is a failure, unsupported route is not fabricated", async () => {
  const client = mockClient("OrderCancelled", {
    getTransactionReceipt: async () => ({ status: "reverted", blockNumber: 100n, blockHash, logs: [] }),
  });
  const result = await evidence.inspectOrderReceipt({ client, fundingRef, ownerAddress: owner, txHash: cancelHash });
  assert.equal(result.status, "failed");
  assert.equal(await evidence.inspectOrderReceipt({ client, fundingRef: "evm-sig:any", ownerAddress: owner, txHash: cancelHash }), null);
});

function routeHarness() {
  const routes = new Map();
  const journal = [];
  const connection = {
    async query(sql, params = []) {
      if (sql.startsWith("SELECT sequence,idempotency_key")) {
        const row = journal.filter(x => x.subjectType === params[0] && x.subjectId === params[1] &&
          x.source === params[2] && (x.txHash ?? "") === params[3]).at(-1);
        return { rows: row ? [{ sequence: row.sequence, idempotency_key: row.key }] : [] };
      }
      if (sql.startsWith("INSERT INTO trade_execution_events")) {
        journal.push({ sequence: journal.length + 1, subjectType: params[0], subjectId: params[1],
          key: params[3], stage: params[4], source: params[8], txHash: params[10] });
      }
      return { rows: [] };
    },
    release() {},
  };
  const table = {};
  return { routes, journal, dependencies: {
    express: { Router: () => ({
      get: (path, handler) => routes.set(`GET ${path}`, handler),
      post: (path, handler) => routes.set(`POST ${path}`, handler),
    }) },
    "node:crypto": crypto,
    "@workspace/db": { db: {}, pool: { connect: async () => connection } },
    "@workspace/db/schema": { ordersTable: table, leSwapsTable: table, bsvIntentSessionsTable: table, evmToBsvSwapsTable: table, tradeExecutionEventsTable: table },
    "drizzle-orm": { and() {}, asc() {}, desc() {}, eq() {}, gt() {} },
    "../lib/boundedMap.js": { BoundedMap: class extends Map { constructor() { super(); } } },
    "../lib/walletRequestAuth.js": { verifyWalletRequestProof: async () => { throw new Error("unauthorized"); } },
    "../lib/lePriceCache.js": {}, "../lib/changenow.js": {}, "../lib/stealthex.js": {},
    "../lib/simpleswap.js": {}, "../lib/changelly.js": {}, "../lib/swapzone.js": {},
    "../lib/evmOrderbookEscrow.js": {
      getDeployedOrderbookEscrowConfig: async () => ({ available: true, chainId: 1, address: contract }),
      publicClient: () => ({}),
    },
    "../lib/tokenRegistry.js": {},
    "../lib/providerStatusEvidence.mjs": providerStatusEvidence,
    "../lib/tradeExecutionEvidence.js": evidence,
    "../lib/walletAuth.js": { verifyWalletMessageSignature() { throw new Error("unexpected signature verification"); } },
    "../lib/evmSettlementRecovery.js": { reconcileSettlementProof: async () => false },
  } };
}

test("MOCK: journal deduplicates retries and appends reorg/restoration with increasing sequences", async () => {
  const h = routeHarness();
  const route = await load("../src/routes/tradeExecution.ts", h.dependencies);
  const params = { subjectType: "order", subjectId: "test-order", ownerAddress: owner,
    event: { stage: "refund_confirmed", status: "verified", title: "Refund confirmed", source: "chain_receipt", txHash: cancelHash } };
  await route.appendTradeExecutionEvent(params);
  await route.appendTradeExecutionEvent(params);
  assert.equal(h.journal.length, 1);
  await route.appendTradeExecutionEvent({ ...params, event: { ...params.event, stage: "chain_reorg", status: "pending" } });
  await route.appendTradeExecutionEvent(params);
  assert.deepEqual(h.journal.map(x => x.sequence), [1, 2, 3]);
});

test("MOCK: unsigned event/receipt reads and missing wallet session proof fail closed", async () => {
  const h = routeHarness();
  await load("../src/routes/tradeExecution.ts", h.dependencies);
  for (const path of ["GET /trade-execution/:subjectType/:subjectId", "GET /trade-execution/:subjectType/:subjectId/receipt"]) {
    let code, body;
    await h.routes.get(path)({ params: { subjectType: "order", subjectId: "order" }, header: () => null },
      { status(n) { code = n; return this; }, json(value) { body = value; } });
    assert.equal(code, 401);
    assert.match(body.error, /wallet-authorized/);
  }
  let code;
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/session")({
    params: { subjectType: "order", subjectId: "order" }, body: { walletAddress: owner }, header: () => null,
  }, { status(n) { code = n; return this; }, json() {} });
  assert.equal(code, 400);
});

test("MOCK: signed read sessions are restricted to their original wallet and subject", async () => {
  const h = routeHarness();
  const row = { id: "order-one", walletAddress: owner, symbol: "A8/ETH", side: "sell",
    type: "limit", status: "open", quantity: "374.08", filledQuantity: "0",
    remainingQuantity: "374.08", total: null, fee: "0", feeAsset: "ETH", fundingRef: null,
    chainId: 1, txid: null };
  h.dependencies["@workspace/db"].db = {
    select() { return { from() { return { where() { return { limit: async () => [row] }; } }; } }; },
  };
  h.dependencies["../lib/walletRequestAuth.js"] = { verifyWalletRequestProof: async (params) => {
    assert.equal(params.resourceId, "order/order-one");
    assert.equal(params.resource, "trade-execution-events");
    assert.equal(params.method, "GET");
  } };
  await load("../src/routes/tradeExecution.ts", h.dependencies);
  const request = {
    params: { subjectType: "order", subjectId: "order-one" },
    body: { walletAddress: owner },
    header: name => name === "x-wallet-auth-challenge" ? "mock-challenge" : "mock-signature",
    log: { warn() {} },
  };
  let response, code = 200;
  const res = { status(n) { code = n; return this; }, setHeader() {}, json(value) { response = value; } };
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/session")(request, res);
  assert.equal(code, 200);
  const token = response.accessToken;
  assert.ok(token.length >= 40);
  await h.routes.get("GET /trade-execution/:subjectType/:subjectId")({
    params: { subjectType: "order", subjectId: "another-order" }, header: () => `Bearer ${token}`,
  }, res);
  assert.equal(code, 401);
  code = 200;
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/session")({
    ...request, body: { walletAddress: otherOwner },
  }, res);
  assert.equal(code, 404);
});

test("MOCK: settlement sync requires an order-bound chain-1 signature and preserves exact proof links", async () => {
  const h = routeHarness();
  const row = {
    id: "order-one", walletAddress: owner, symbol: "A8/ETH", side: "sell", type: "limit",
    status: "settlement_pending", quantity: "375.07591459", filledQuantity: "0",
    remainingQuantity: "375.07591459", total: null, fee: "0", feeAsset: "ETH",
    fundingRef, chainId: 1, networkType: "evm", txid: lockHash, matchedOrderId: "counter-order",
  };
  h.dependencies["@workspace/db"].db = {
    select() { return { from() { return { where() { return { limit: async () => [row] }; } }; } }; },
  };
  h.dependencies["@workspace/db/schema"].ordersTable = {};
  h.dependencies["../lib/walletRequestAuth.js"] = { verifyWalletRequestProof: async () => {} };
  const verifiedMessages = [];
  const walletSignature = `0x${"ab".repeat(65)}`;
  h.dependencies["../lib/walletAuth.js"] = {
    verifyWalletMessageSignature(wallet, message, signature) {
      if (signature !== walletSignature) throw new Error("bad signature");
      verifiedMessages.push({ wallet, message });
    },
  };
  const reconciledHashes = [];
  h.dependencies["../lib/evmSettlementRecovery.js"] = {
    async reconcileSettlementProof(hash) {
      reconciledHashes.push(hash);
      row.status = "open";
      row.quantity = "375.07591459";
      row.filledQuantity = "375";
      row.remainingQuantity = "0.07591459";
      return true;
    },
  };
  h.dependencies["../lib/tokenRegistry.js"] = { getTokenInfo: () => null };
  const route = await load("../src/routes/tradeExecution.ts", h.dependencies);
  const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, setHeader() {}, json(value) { this.body = value; } };
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/session")({
    params: { subjectType: "order", subjectId: row.id },
    body: { walletAddress: owner },
    header: name => name === "x-wallet-auth-challenge" ? "read-challenge" :
      name === "x-wallet-auth-signature" ? "read-signature" : null,
    log: { warn() {} },
  }, response);
  assert.equal(response.statusCode, 200);
  const accessToken = response.body.accessToken;
  const request = {
    params: { subjectType: "order", subjectId: row.id },
    header: name => name === "authorization" ? `Bearer ${accessToken}` : null,
    log: { warn() {} },
  };
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/settlement-sync/challenge")(request, response);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  const challenge = response.body;
  assert.equal(challenge.chainId, 1);
  assert.equal(challenge.orderId, row.id);
  assert.match(challenge.message, /Order ID: order-one/);
  assert.match(challenge.message, /Matched order ID: counter-order/);
  assert.match(challenge.message, new RegExp(`Transaction hash: ${lockHash}`));
  assert.match(challenge.message, /Chain ID: 1/);
  assert.match(challenge.message, /No transaction will be sent/);
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/settlement-sync")({
    ...request,
    body: { chainId: 1, nonce: challenge.nonce, signature: `0x${"cd".repeat(65)}` },
  }, response);
  assert.equal(response.statusCode, 401);
  assert.deepEqual(reconciledHashes, []);

  response.statusCode = 200;
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/settlement-sync/challenge")(request, response);
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  const validChallenge = response.body;
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/settlement-sync")({
    ...request,
    body: { chainId: 1, nonce: validChallenge.nonce, signature: walletSignature },
  }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.order.status, "open");
  assert.equal(response.body.order.filledQuantity, "375");
  assert.equal(response.body.order.remainingQuantity, "0.07591459");
  assert.equal(response.body.order.matchedOrderIdPreserved, true);
  assert.equal(response.body.transactionProofPreserved, true);
  assert.equal(row.txid, lockHash);
  assert.equal(row.matchedOrderId, "counter-order");
  assert.deepEqual(reconciledHashes, [lockHash]);
  assert.equal(verifiedMessages.length, 1);
  await h.routes.get("POST /trade-execution/:subjectType/:subjectId/settlement-sync")({
    ...request,
    body: { chainId: 1, nonce: validChallenge.nonce, signature: walletSignature },
  }, response);
  assert.equal(response.statusCode, 401);
  assert.deepEqual(reconciledHashes, [lockHash]);
});

test("MOCK: durable wallet challenges are single-use and bound to the execution path", async () => {
  const challenges = new Map();
  const auth = await load("../src/lib/walletRequestAuth.ts", {
    "node:crypto": crypto,
    "@workspace/db": { pool: {
      async connect() { return { query: (sql, params) => this.query(sql, params), release() {} }; },
      async query(sql, params) {
      if (sql.includes("COUNT(*)")) return { rows: [{ count: String(challenges.size) }] };
      if (sql.includes("INSERT INTO platform_settings")) challenges.set(params[0], params[1]);
      if (sql.includes("RETURNING value")) {
        const value = challenges.get(params[0]); challenges.delete(params[0]);
        return { rows: value ? [{ value }] : [] };
      }
      return { rows: [] };
    } } },
    "./unverifiedMoneyPaths.mjs": unverifiedMoneyPaths,
    "./walletAuth.js": { verifyWalletMessageSignature(wallet, message, signature) {
      assert.equal(signature, `${wallet}:${message}`);
    } },
  });
  const params = { walletAddress: owner, resource: "trade-execution-events", method: "GET", resourceId: "order/order-one" };
  const challenge = await auth.issueWalletRequestChallenge(params);
  assert.match(challenge.message, /Action: GET \/trade-execution\/order\/order-one/);
  await auth.verifyWalletRequestProof({ ...params, challengeId: challenge.challengeId, signature: `${owner}:${challenge.message}` });
  await assert.rejects(auth.verifyWalletRequestProof({ ...params, challengeId: challenge.challengeId, signature: "replay" }), /already used/);
  const otherChallenge = await auth.issueWalletRequestChallenge(params);
  await assert.rejects(auth.verifyWalletRequestProof({
    ...params, resourceId: "order/another-order", challengeId: otherChallenge.challengeId,
    signature: `${owner}:${otherChallenge.message}`,
  }), /does not match/);
});

test("MOCK: provider outcomes are labeled reports, not on-chain refund confirmation", async () => {
  const h = routeHarness();
  const route = await load("../src/routes/tradeExecution.ts", h.dependencies);
  assert.equal(route.providerStatusEvent("letsexchange", "refunded", null).stage, "provider_reports_refunded");
  assert.equal(route.providerStatusEvent("letsexchange", "nonsense", null).status, "neutral");
  assert.equal(route.providerStatusEvent("letsexchange", "failed", null).status, "failed");
  assert.match(route.orderStatusEvent("filled", "2", "0").detail, /does not prove on-chain settlement/);
});

test("source contract: new scope is explicitly allowed, receipt uses an allowlist, downloads carry auth headers", async () => {
  const index = await readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8");
  const route = await readFile(new URL("../src/routes/tradeExecution.ts", import.meta.url), "utf8");
  const tracker = await readFile(new URL("../../bsv-dex/src/components/trading/TradeExecutionTracker.tsx", import.meta.url), "utf8");
  assert.match(index, /"personal-api-keys", "trade-execution-events", "financial-action", "connect-session", "internal-wallet"\]\.includes/);
  assert.match(route, /events: rows\.map\(safeEvent\)/);
  assert.doesNotMatch(route, /signedTx:|secret:|privateKey:|redeemScript:/);
  assert.match(tracker, /Authorization: `Bearer \$\{accessToken\}`/);
  assert.match(tracker, /signMessageAsync\(\{ message: challenge\.message \}\)/);
  assert.match(tracker, /settlement-sync\/challenge/);
  assert.match(tracker, /onSettlementReconciled\?\.\(\)/);
  assert.match(tracker, /No transaction will be sent/);
  assert.doesNotMatch(tracker, /localStorage.*accessToken|accessToken.*localStorage/);
});

test("MOCK: reconnect replay ignores duplicates and arrival timestamps", async () => {
  const history = await load("../../bsv-dex/src/lib/executionEventHistory.ts", {});
  const e = (sequence, status = "pending", stage = "funding") => ({
    sequence, status, stage, source: "chain_receipt", txHash: lockHash, detail: "mock",
  });
  const merged = history.mergeExecutionHistory([e(5), e(2)], [e(2), e(3), e(0)]);
  assert.deepEqual(Array.from(merged, x => x.sequence), [2, 3, 5]);
  const reorganized = history.currentExecutionEvidence([e(1, "verified"), e(2, "pending", "chain_reorg")]);
  assert.equal(reorganized[0].status, "neutral");
  assert.match(reorganized[0].detail, /Historical evidence/);
  const restored = history.currentExecutionEvidence([...reorganized, e(3, "verified")]);
  assert.equal(restored.at(-1).status, "verified");
});

test("MOCK: restart references preserve multiple wallets and never store bearer tokens/signatures", async () => {
  const store = new Map();
  const references = await load("../../bsv-dex/src/lib/executionReferences.ts", {}, {
    localStorage: { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) },
    window: { dispatchEvent() {} }, Event: class { constructor(name) { this.name = name; } },
  });
  references.rememberExecutionReference({ subjectType: "order", id: "one", walletAddress: owner, accessToken: "MUST-NOT-PERSIST" });
  references.rememberExecutionReference({ subjectType: "bsv_intent", id: "two", walletAddress: otherOwner });
  assert.equal(references.executionReferences(owner).length, 1);
  assert.equal(references.executionReferences(otherOwner).length, 1);
  assert.doesNotMatch([...store.values()].join(""), /MUST-NOT-PERSIST|accessToken|signature/);
});
