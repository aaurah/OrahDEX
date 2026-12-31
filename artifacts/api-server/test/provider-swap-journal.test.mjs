import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createJournalProviderSwapStore,
  createProviderSwapAdapters,
  executeProviderSwapIntent,
  providerSwapIntentStatus,
  PROVIDER_SWAP_DISCLOSURE,
  PROVIDER_SWAP_KEY_NAMES,
} from "../src/lib/providerSwapJournal.mjs";
import { providerSwapExecutionDecision } from "../src/lib/spotTradingFlags.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.1,
  recipient: EVM, refundAddress: EVM2,
  idempotencyKey: "journal-key-1234567890", ownerWallet: EVM, minReceived: 290,
};
const quoteProvider = async () => ({ estimatedOutput: 300, minAmount: 0.01, maxAmount: 10, rateId: "r1", rateType: "fixed", expiresAt: NOW + 60_000, rateType: "fixed", expiresAt: NOW + 60_000 });
const envelope = { valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 200, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, env: { PROVIDER_SWAP_WALLET_ALLOWLIST: EVM, PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20,changenow:ETH/ETH>USDT/ERC20,changelly:ETH/ETH>USDT/ERC20", PROVIDER_SWAP_MAX_ORDER_USD: "25", PROVIDER_SWAP_MAX_DAILY_USD: "50" } };
const openGate = { allowed: true };

function fakeExecutor() {
  const rows = new Map();
  return {
    rows,
    async insert(row) {
      if (rows.has(row.idempotencyKey)) return false;
      rows.set(row.idempotencyKey, { ...row, createdAt: new Date(NOW), updatedAt: new Date(NOW) });
      return true;
    },
    async selectByKey(key) { return rows.get(key) ?? null; },
    async updateByKey(key, patch) { rows.set(key, { ...rows.get(key), ...patch }); },
  };
}

function mockClients(behavior = {}) {
  const calls = [];
  const make = (venue) => ({
    async create(args) {
      calls.push({ venue, args });
      if (behavior.onCreate) behavior.onCreate(venue, args);
      if (behavior.result) return behavior.result;
      return { ok: true, exchange: { id: `${venue}-1`, depositAddress: EVM2, depositExtraId: null, estimatedAmount: 300, binding: { recipient: args.address, refundAddress: args.refundAddress, from: venue === "changenow" ? args.from : "eth", to: venue === "changenow" ? args.to : (venue === "changelly" ? "usdt20" : "usdterc20"), networkFrom: venue === "changenow" ? "eth" : args.networkFrom, networkTo: venue === "changenow" ? "eth" : args.networkTo, amountFrom: args.amount } } };
    },
    async status() { return { status: "waiting", providerId: `${venue}-1` }; },
  });
  return {
    calls,
    clients: {
      simpleswap: make("simpleswap"), changenow: make("changenow"),
      stealthex: make("stealthex"), changelly: make("changelly"),
    },
  };
}

test("journal row lands before the one provider call; duplicate/conflict safe", async () => {
  const executor = fakeExecutor();
  const store = createJournalProviderSwapStore(executor);
  let journaledBeforeCall = false;
  const { calls, clients } = mockClients({
    onCreate: () => { journaledBeforeCall = executor.rows.size === 1; },
  });
  const adapters = createProviderSwapAdapters(clients);
  const first = await executeProviderSwapIntent({ gate: openGate, store, adapters, request: base, quoteProvider, envelope, now: NOW });
  assert.equal(first.status, 201);
  assert.equal(journaledBeforeCall, true);
  assert.equal(first.intent.state, "created");
  assert.equal(first.intent.providerId, "simpleswap-1");
  assert.match(first.disclosure, /Custodial third-party/);
  const row = [...executor.rows.values()][0];
  assert.equal(row.state, "created");
  assert.equal(row.refundAddress, EVM2);
  assert.equal(row.quoteExpiresAt.getTime(), NOW + 60_000);

  const dup = await executeProviderSwapIntent({ gate: openGate, store, adapters, request: base, quoteProvider, envelope, now: NOW });
  assert.equal(dup.duplicate, true);
  assert.equal(calls.length, 1);
  const conflict = await executeProviderSwapIntent({
    gate: openGate, store, adapters, request: { ...base, amount: 0.2 }, quoteProvider, envelope, now: NOW,
  });
  assert.equal(conflict.status, 409);
  assert.equal(calls.length, 1);
});

test("SimpleSwap-only adapter maps exact network+refund; other venues rejected", async () => {
  for (const venue of ["simpleswap"]) {
    const store = createJournalProviderSwapStore(fakeExecutor());
    const { calls, clients } = mockClients();
    const adapters = createProviderSwapAdapters(clients);
    const res = await executeProviderSwapIntent({
      gate: openGate, store, adapters,
      request: { ...base, venue, idempotencyKey: `journal-${venue}-123456` }, quoteProvider, envelope, now: NOW,
    });
    assert.equal(res.status, 201, venue);
    assert.equal(calls.length, 1, venue);
    assert.equal(calls[0].venue, venue);
    assert.equal(calls[0].args.refundAddress, EVM2);
    assert.equal(calls[0].args.address, EVM);
    if (venue === "simpleswap") {
      assert.equal(calls[0].args.networkFrom, "ETH");
      assert.equal(calls[0].args.networkTo, "ERC20");
    }
  }
  assert.deepEqual(Object.keys(PROVIDER_SWAP_KEY_NAMES), ["simpleswap", "changenow", "changelly"]);
  for (const venue of ["stealthex", "swapzone", "lifi", "openocean", "letsexchange"]) {
    const r = await executeProviderSwapIntent({ gate: openGate,
      store: createJournalProviderSwapStore(fakeExecutor()),
      adapters: createProviderSwapAdapters(mockClients().clients),
      request: { ...base, venue }, quoteProvider, envelope, now: NOW });
    assert.equal(r.code, "PROVIDER_SWAP_VENUE_UNSUPPORTED", venue);
  }
});

test("definite 4xx rejection truthful; unknown never blind-retried", async () => {
  const storeA = createJournalProviderSwapStore(fakeExecutor());
  const rejecting = mockClients({ result: { ok: false, error: "pair disabled", status: 422 } });
  const rejected = await executeProviderSwapIntent({
    gate: openGate, store: storeA, adapters: createProviderSwapAdapters(rejecting.clients),
    request: base, quoteProvider, envelope, now: NOW,
  });
  assert.equal(rejected.status, 422);
  assert.equal(rejected.intent.state, "failed_definite");
  assert.equal(rejected.orderCreated, false);

  const storeB = createJournalProviderSwapStore(fakeExecutor());
  const unknown = mockClients({ result: { ok: false, error: "gateway timeout", status: 504 } });
  const adaptersB = createProviderSwapAdapters(unknown.clients);
  const res = await executeProviderSwapIntent({ gate: openGate, store: storeB, adapters: adaptersB, request: base, quoteProvider, envelope, now: NOW });
  assert.equal(res.code, "PROVIDER_SWAP_UNKNOWN_SUBMISSION");
  const again = await executeProviderSwapIntent({ gate: openGate, store: storeB, adapters: adaptersB, request: base, quoteProvider, envelope, now: NOW });
  assert.equal(again.intent.state, "unknown_submission");
  assert.equal(unknown.calls.length, 1);

  // Missing deposit address in a 200 is unknown, not a created exchange.
  const storeC = createJournalProviderSwapStore(fakeExecutor());
  const malformed = mockClients({ result: { ok: true, exchange: { id: "x-1", depositAddress: "" } } });
  const bad = await executeProviderSwapIntent({
    gate: openGate, store: storeC, adapters: createProviderSwapAdapters(malformed.clients),
    request: base, quoteProvider, envelope, now: NOW,
  });
  assert.equal(bad.code, "PROVIDER_SWAP_UNKNOWN_SUBMISSION");
  assert.equal(bad.orderCreated, "unknown");
});

test("closed gate and kill switch: zero store/provider calls; A8 rejected pre-journal", async () => {
  for (const env of [{}, { TRADING_KILL_SWITCH: "true" }, { PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "true" }]) {
    const executor = fakeExecutor();
    const { calls, clients } = mockClients();
    const res = await executeProviderSwapIntent({
      gate: providerSwapExecutionDecision(env),
      store: createJournalProviderSwapStore(executor),
      adapters: createProviderSwapAdapters(clients),
      request: base, quoteProvider, envelope, now: NOW,
    });
    assert.equal(res.status, 503);
    assert.equal(calls.length, 0);
    assert.equal(executor.rows.size, 0);
  }
  assert.equal(providerSwapExecutionDecision({ TRADING_KILL_SWITCH: "true" }).code, "SPOT_KILL_SWITCH_ACTIVE");
  assert.equal(providerSwapExecutionDecision({}).code, "SPOT_KILL_SWITCH_ACTIVE");

  const executor = fakeExecutor();
  const { calls, clients } = mockClients();
  const a8 = await executeProviderSwapIntent({
    gate: openGate, store: createJournalProviderSwapStore(executor),
    adapters: createProviderSwapAdapters(clients),
    request: { ...base, coinTo: "A8", networkTo: "ETH" }, now: NOW,
  });
  assert.equal(a8.code, "PROVIDER_SWAP_PAIR_UNSUPPORTED");
  assert.equal(calls.length, 0);
  assert.equal(executor.rows.size, 0);
  assert.match(PROVIDER_SWAP_DISCLOSURE, /A8 is not provider-supported/);
});

test("status bound to journaled key + provider id + venue", async () => {
  const store = createJournalProviderSwapStore(fakeExecutor());
  const { clients } = mockClients();
  const adapters = createProviderSwapAdapters(clients);
  await executeProviderSwapIntent({ gate: openGate, store, adapters, request: base, quoteProvider, envelope, now: NOW });
  const ok = await providerSwapIntentStatus({
    store, adapters, idempotencyKey: base.idempotencyKey, providerId: "simpleswap-1", ownerWallet: EVM,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.providerStatus, "waiting");
  const wrong = await providerSwapIntentStatus({
    store, adapters, idempotencyKey: base.idempotencyKey, providerId: "changenow-1", ownerWallet: EVM,
  });
  assert.equal(wrong.status, 404);
});

test("concurrent duplicate insert race returns winner, one provider call", async () => {
  const executor = fakeExecutor();
  const store = createJournalProviderSwapStore(executor);
  const { calls, clients } = mockClients();
  const adapters = createProviderSwapAdapters(clients);
  const [a, b] = await Promise.all([
    executeProviderSwapIntent({ gate: openGate, store, adapters, request: base, quoteProvider, envelope, now: NOW }),
    executeProviderSwapIntent({ gate: openGate, store, adapters, request: base, quoteProvider, envelope, now: NOW }),
  ]);
  assert.equal(calls.length, 1);
  assert.ok([a.status, b.status].includes(201));
  assert.equal(executor.rows.size, 1);
});

test("migration is additive only with unique idempotency journal", () => {
  const sql = readFileSync(new URL("../../../lib/db/drizzle/0004_provider_swap_intents.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "provider_swap_intents"/);
  assert.match(sql, /"idempotency_key" text PRIMARY KEY/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "provider_swap_intents_idempotency_idx"/);
  for (const col of ["fingerprint", "state", "venue", "provider_id", "coin_from", "network_from",
    "coin_to", "network_to", "amount", "estimated_output", "min_received", "quote_expires_at",
    "recipient", "refund_address", "deposit_address", "created_at", "updated_at"]) {
    assert.ok(sql.includes(`"${col}"`), col);
  }
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE|ALTER)\b/i);
});
