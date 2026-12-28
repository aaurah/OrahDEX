import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createJournalProviderSwapStore, createProviderSwapAdapters, executeProviderSwapIntent,
} from "../src/lib/providerSwapJournal.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01,
  recipient: EVM, refundAddress: EVM2,
  idempotencyKey: "ps-key-1234567890abc", ownerWallet: EVM, minReceived: 29,
};
const fixedQuote = async () => ({
  estimatedOutput: 30, minAmount: 0.001, maxAmount: 1,
  rateId: "rate-1", rateType: "fixed", expiresAt: NOW + 60_000,
});
const envelope = { valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2500, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, env: {
  PROVIDER_SWAP_WALLET_ALLOWLIST: EVM, PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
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
function mockClients(behavior = {}) {
  const calls = [];
  return { calls, clients: { simpleswap: {
    async create(args) { calls.push(args);
      if (behavior.result) return behavior.result;
      return { ok: true, exchange: { id: "ss-1", depositAddress: EVM2, estimatedAmount: 30,
        binding: { recipient: args.address, refundAddress: args.refundAddress,
          from: "eth", to: "usdterc20", amountFrom: args.amount } } }; },
    async status() { return { status: "waiting" }; } } } };
}
const run = (over = {}) => executeProviderSwapIntent({
  gate: openGate, store: createJournalProviderSwapStore(fakeExecutor()),
  adapters: createProviderSwapAdapters(mockClients().clients),
  request: base, quoteProvider: fixedQuote, envelope, now: NOW, ...over,
});

test("PS-01 floating quote rejected pre-journal; fixed forwards rateId+minReceived", async () => {
  const ex = fakeExecutor(); const { calls, clients } = mockClients();
  const floating = await run({ store: createJournalProviderSwapStore(ex),
    adapters: createProviderSwapAdapters(clients),
    quoteProvider: async () => ({ estimatedOutput: 30, minAmount: 0.001, maxAmount: 1 }) });
  assert.equal(floating.code, "PROVIDER_SWAP_FIXED_RATE_UNAVAILABLE");
  assert.equal(ex.rows.size, 0); assert.equal(calls.length, 0);

  const ok = await run({ adapters: createProviderSwapAdapters(clients) });
  assert.equal(ok.status, 201);
  assert.equal(calls[0].rateId, "rate-1");
  assert.equal(calls[0].rateType, "fixed");
  assert.equal(calls[0].minReceived, 29);
});

test("PS-02 concurrent reservations cannot exceed daily cap", async () => {
  const executor = fakeExecutor();
  const store = createJournalProviderSwapStore(executor);
  const { calls, clients } = mockClients();
  const adapters = createProviderSwapAdapters(clients);
  // Existing exposure $25 of $50 cap; two concurrent $25 requests: one wins.
  const first = await run({ store, adapters });
  assert.equal(first.status, 201);
  const [a, b] = await Promise.all([
    run({ store, adapters, request: { ...base, idempotencyKey: "ps-key-aaaaaaaaaaaa1" } }),
    run({ store, adapters, request: { ...base, idempotencyKey: "ps-key-bbbbbbbbbbbb2" } }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 403]);
  assert.equal([a, b].find((r) => r.status === 403).code, "PROVIDER_SWAP_DAILY_CAP_EXCEEDED");
  assert.equal(calls.length, 2);
  assert.equal(executor.rows.size, 2);
});

test("PS-03 recovery ignores fresh quote failure and exhausted cap", async () => {
  const store = createJournalProviderSwapStore(fakeExecutor());
  const { calls, clients } = mockClients();
  const adapters = createProviderSwapAdapters(clients);
  const first = await run({ store, adapters });
  assert.equal(first.status, 201);
  const recovered = await run({ store, adapters,
    quoteProvider: async () => { throw new Error("provider down"); },
    envelope: { valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2500, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, dailyUsdUsed: 50, env: envelope.env } });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.duplicate, true);
  assert.equal(recovered.intent.depositAddress, EVM2);
  assert.equal(calls.length, 1);
  const conflict = await run({ store, adapters, request: { ...base, recipient: EVM2 } });
  assert.equal(conflict.status, 409);
});

test("PS-04 response binding mismatch/missing echo withholds deposit", async () => {
  for (const binding of [
    { recipient: EVM2, refundAddress: EVM2, from: "eth", to: "usdterc20", amountFrom: 0.01 },
    { recipient: EVM, refundAddress: EVM, from: "eth", to: "usdterc20", amountFrom: 0.01 },
    { recipient: EVM, refundAddress: EVM2, from: "eth", to: "usdc", amountFrom: 0.01 },
    { recipient: EVM, refundAddress: EVM2, from: "eth", to: "usdterc20", amountFrom: 0.02 },
    null,
  ]) {
    const { clients } = mockClients({ result: { ok: true, exchange: {
      id: "ss-x", depositAddress: EVM2, estimatedAmount: 30, binding } } });
    const r = await run({ adapters: createProviderSwapAdapters(clients) });
    assert.equal(r.code, "PROVIDER_SWAP_PROVIDER_RETURN_INVALID");
    assert.equal(r.intent.depositAddress, null);
    assert.equal(r.intent.state, "unknown_submission");
  }
  // Output below minReceived also withheld even with correct binding.
  const { clients } = mockClients({ result: { ok: true, exchange: {
    id: "ss-y", depositAddress: EVM2, estimatedAmount: 28,
    binding: { recipient: EVM, refundAddress: EVM2, from: "eth", to: "usdterc20", amountFrom: 0.01 } } } });
  const low = await run({ adapters: createProviderSwapAdapters(clients) });
  assert.equal(low.code, "PROVIDER_SWAP_PROVIDER_RETURN_INVALID");
});

test("PS source: DB advisory-lock reserve + fixed venue wiring, gate untouched", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const db = read("../src/lib/providerSwapJournalDb.ts");
  assert.match(db, /pg_advisory_xact_lock/);
  assert.match(db, /db\.transaction/);
  assert.match(db, /fixed: true/);
  assert.match(read("../src/lib/changenow.ts"), /fixed-rate/);
  assert.match(read("../src/lib/changelly.ts"), /createFixTransaction/);
  assert.match(read("../src/lib/changelly.ts"), /getFixRateForAmount/);
  assert.match(read("../src/lib/simpleswap.ts"), /rate_id/);
});
