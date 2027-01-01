import test from "node:test";
import assert from "node:assert/strict";
import {
  createJournalProviderSwapStore, createProviderSwapAdapters,
  executeProviderSwapIntent, providerSwapIntentStatus,
} from "../src/lib/providerSwapJournal.mjs";
import {
  validateProviderSwapEnvelope, validateProviderSwapRequest,
  createMemoryProviderSwapStore,
} from "../src/lib/providerSwapExecution.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01,
  recipient: EVM, refundAddress: EVM2,
  idempotencyKey: "residual-key-1234567890", ownerWallet: EVM, minReceived: 29,
};
const quote = async () => ({
  estimatedOutput: 30, minAmount: 0.001, maxAmount: 1,
  rateId: "rate-1", rateType: "fixed", expiresAt: NOW + 60_000,
});
const envelope = { valuationProvider: async (v) => ({ assetIdentity: v.assetFrom, priceId: "ethereum", priceUsd: 2500, observedAt: NOW, source: "coingecko:ethereum", nominal: false }), env: {
  PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
  PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20,changenow:ETH/ETH>USDT/ERC20",
  PROVIDER_SWAP_MAX_ORDER_USD: "25", PROVIDER_SWAP_MAX_DAILY_USD: "50",
} };
const openGate = { allowed: true };

function fakeExecutor() {
  const rows = new Map();
  return { rows,
    async insert(row) { if (rows.has(row.idempotencyKey)) return false;
      rows.set(row.idempotencyKey, { ...row, createdAt: new Date(NOW), updatedAt: new Date(NOW) }); return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async updateByKey(k, patch) { rows.set(k, { ...rows.get(k), ...patch }); } };
}
function clients(result) {
  const calls = [];
  const make = () => ({
    async create(args) { calls.push(args);
      if (result) return result;
      return { ok: true, exchange: { id: "ss-1", depositAddress: EVM2, estimatedAmount: 29.5,
        binding: { recipient: args.address, refundAddress: args.refundAddress,
          from: "eth", to: "usdterc20", amountFrom: args.amount } } }; },
    async status() { return { status: "waiting", providerId: "ss-1" }; } });
  return { calls, clients: { simpleswap: make(), changenow: make() } };
}
const run = (over = {}) => executeProviderSwapIntent({
  gate: openGate, store: createJournalProviderSwapStore(fakeExecutor()),
  adapters: createProviderSwapAdapters(clients().clients),
  request: base, quoteProvider: quote, envelope, now: NOW, ...over,
});

test("PS-R01 missing/generic network evidence and wrong refund withhold deposit", async () => {
  for (const binding of [
    { recipient: EVM, refundAddress: EVM2, from: "eth", to: "usdt", amountFrom: 0.01 },
    { recipient: EVM, refundAddress: EVM2, from: "ETH", to: "USDT", amountFrom: 0.01 },
    { recipient: EVM, refundAddress: EVM, from: "eth", to: "usdterc20", amountFrom: 0.01 },
  ]) {
    const r = await run({ adapters: createProviderSwapAdapters(clients(
      { ok: true, exchange: { id: "x", depositAddress: EVM2, estimatedAmount: 30, binding } }).clients) });
    assert.equal(r.code, "PROVIDER_SWAP_PROVIDER_RETURN_INVALID");
    assert.equal(r.intent.depositAddress, null);
  }
  // ChangeNOW without echoed networks withheld.
  const cn = await run({ request: { ...base, venue: "changenow" },
    adapters: createProviderSwapAdapters(clients(
      { ok: true, exchange: { id: "x", depositAddress: EVM2, estimatedAmount: 30,
        binding: { recipient: EVM, refundAddress: EVM2, from: "ETH", to: "USDT", amountFrom: 0.01 } } }).clients) });
  assert.equal(cn.code, "PROVIDER_SWAP_PROVIDER_RETURN_INVALID");
});

test("PS-R02 unknown intent recoverable by owner+key without provider id", async () => {
  const ex = fakeExecutor();
  const store = createJournalProviderSwapStore(ex);
  const adapters = createProviderSwapAdapters(clients(
    { ok: false, error: "timeout", status: 502 }).clients);
  const r = await run({ store, adapters });
  assert.equal(r.intent.state, "unknown_submission");
  const st = await providerSwapIntentStatus({
    store, adapters, idempotencyKey: base.idempotencyKey, providerId: "", ownerWallet: EVM });
  assert.equal(st.ok, true);
  assert.equal(st.recovery, true);
  assert.equal(st.intent.state, "unknown_submission");
  assert.equal(st.intent.depositAddress, null);
  const wrongOwner = await providerSwapIntentStatus({
    store, adapters, idempotencyKey: base.idempotencyKey, providerId: "",
    ownerWallet: "0x3333333333333333333333333333333333333333" });
  assert.equal(wrongOwner.ok, false);
});

test("PS-R03 unresolved exposure retained beyond 24h; concurrent cap atomic", async () => {
  const store = createMemoryProviderSwapStore();
  const old = { idempotencyKey: `${EVM}:old`, ownerWallet: EVM, amountUsd: 40,
    state: "unknown_submission", createdAt: NOW - 48 * 3600_000 };
  await store.put(old);
  const blocked = await store.reserve(
    { idempotencyKey: `${EVM}:new`, ownerWallet: EVM, amountUsd: 25, state: "pending_submission", createdAt: NOW },
    { ownerWallet: EVM, amountUsd: 25, maxDailyUsd: 50, now: NOW });
  assert.deepEqual(blocked, { inserted: false, reason: "daily_cap" });
  const store2 = createMemoryProviderSwapStore();
  const mk = (k) => store2.reserve(
    { idempotencyKey: k, ownerWallet: EVM, amountUsd: 25, state: "pending_submission", createdAt: NOW },
    { ownerWallet: EVM, amountUsd: 25, maxDailyUsd: 50, now: NOW });
  const results = await Promise.all([mk("a"), mk("b"), mk("c")]);
  assert.equal(results.filter((r) => r.inserted).length, 2);
});

test("PS-R05 expired fixed quote rejected before submission; kill during reservation", async () => {
  const { calls, clients: c } = clients();
  const r = await run({ adapters: createProviderSwapAdapters(c),
    nowProvider: () => NOW + 61_000 });
  assert.equal(r.code, "PROVIDER_SWAP_QUOTE_EXPIRED");
  assert.equal(r.intent.state, "failed_definite");
  assert.equal(calls.length, 0);
  const halted = await run({ adapters: createProviderSwapAdapters(c),
    gateProvider: () => ({ allowed: false, code: "SPOT_KILL_SWITCH_ACTIVE", error: "halted" }) });
  assert.equal(halted.status, 503);
  assert.equal(calls.length, 0);
});

test("PS-R06 spot allowlist and missing route config never authorize", () => {
  const v = validateProviderSwapRequest(base, NOW).value;
  assert.equal(validateProviderSwapEnvelope({ value: v, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, now: NOW,
    env: { SPOT_TRADING_USER_ALLOWLIST: EVM,
      PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20" } }).code,
    "PROVIDER_SWAP_OWNER_NOT_ALLOWLISTED");
  assert.equal(validateProviderSwapEnvelope({ value: v, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, now: NOW,
    env: { PROVIDER_SWAP_WALLET_ALLOWLIST: EVM } }).code,
    "PROVIDER_SWAP_PAIR_NOT_ALLOWLISTED");
  assert.equal(validateProviderSwapEnvelope({ value: { ...v, venue: "changelly" }, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, now: NOW,
    env: envelope.env }).code, "PROVIDER_SWAP_PAIR_NOT_ALLOWLISTED");
  assert.equal(validateProviderSwapEnvelope({ value: v, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, now: NOW, env: envelope.env }).ok, true);
});

test("PS-R04 accepted fixed output persisted distinct from estimate", async () => {
  const ex = fakeExecutor();
  const r = await run({ store: createJournalProviderSwapStore(ex) });
  assert.equal(r.status, 201);
  assert.equal(r.intent.estimatedOutput, 30);
  assert.equal(r.intent.acceptedOutput, 29.5);
  const row = [...ex.rows.values()][0];
  assert.equal(row.acceptedOutput, "29.5");
  assert.equal(row.estimatedOutput, "30");
});
