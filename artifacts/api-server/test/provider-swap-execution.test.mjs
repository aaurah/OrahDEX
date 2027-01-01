import test from "node:test";
import assert from "node:assert/strict";
import {
  PROVIDER_SWAP_SUPPORTED,
  isSupportedProviderPair,
  validateProviderSwapRequest,
  createProviderSwap,
  getProviderSwapStatus,
  createMemoryProviderSwapStore, applyServerQuote,
} from "../src/lib/providerSwapExecution.mjs";
import { providerSwapExecutionDecision } from "../src/lib/spotTradingFlags.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.1,
  recipient: EVM, refundAddress: EVM2,
  idempotencyKey: "test-key-1234567890", ownerWallet: EVM, minReceived: 290,
};
const quoted = (req = base) => applyServerQuote(
  validateProviderSwapRequest(req, NOW).value,
  { estimatedOutput: 300, minAmount: 0.01, maxAmount: 10, rateId: "r1", rateType: "fixed", expiresAt: NOW + 60_000 }, NOW).value;
const openGate = { allowed: true };

function mockProvider(behavior = {}) {
  const calls = [];
  return {
    calls,
    async create(value) {
      calls.push(value);
      if (behavior.throw) throw behavior.throw;
      return { providerId: "prov-1", depositAddress: EVM2, estimatedAmount: value.estimatedOutput, binding: { recipient: value.recipient, refundAddress: value.refundAddress, from: "eth", to: "usdterc20", amountFrom: value.amount } };
    },
    async status() { return { status: "waiting", providerId: "prov-1" }; },
  };
}

test("registry: supported pairs only, A8 and symbol-only networks rejected", () => {
  assert.equal(isSupportedProviderPair("ETH", "ETH", "USDT", "ERC20"), true);
  assert.equal(isSupportedProviderPair("ETH", "ETH", "A8", "ETH"), false);
  assert.equal(isSupportedProviderPair("A8", "ETH", "ETH", "ETH"), false);
  assert.equal(isSupportedProviderPair("USDT", "TRC20", "ETH", "ETH"), false);
  assert.equal(isSupportedProviderPair("ETH", "ERC20", "BTC", "BTC"), false);
  assert.ok(!("A8" in PROVIDER_SWAP_SUPPORTED));
  const bad = validateProviderSwapRequest({ ...base, coinTo: "A8", networkTo: "ETH" }, NOW);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "PROVIDER_SWAP_PAIR_UNSUPPORTED");
});

test("validation: recipient/refund, quote expiry, min/max, venue, key", () => {
  assert.equal(validateProviderSwapRequest(base, NOW).ok, true);
  assert.equal(validateProviderSwapRequest({ ...base, recipient: "not-an-address" }, NOW).code, "PROVIDER_SWAP_RECIPIENT_INVALID");
  assert.equal(validateProviderSwapRequest({ ...base, refundAddress: "" }, NOW).code, "PROVIDER_SWAP_REFUND_INVALID");
  const v = validateProviderSwapRequest(base, NOW).value;
  assert.equal(applyServerQuote(v, { estimatedOutput: 300, minAmount: 1, maxAmount: 10, rateId: "r", rateType: "fixed", expiresAt: NOW + 60_000 }, NOW).code, "PROVIDER_SWAP_AMOUNT_BELOW_MIN");
  assert.equal(applyServerQuote(v, { estimatedOutput: 300, minAmount: 0.01, maxAmount: 0.05, rateId: "r", rateType: "fixed", expiresAt: NOW + 60_000 }, NOW).code, "PROVIDER_SWAP_AMOUNT_ABOVE_MAX");
  assert.equal(applyServerQuote(v, { estimatedOutput: 300, minAmount: 0.01, maxAmount: null }, NOW).code, "PROVIDER_SWAP_FIXED_RATE_UNAVAILABLE"); // PS-01 floating cannot enforce min
  assert.equal(applyServerQuote(v, { estimatedOutput: 0, minAmount: 0.01, maxAmount: 10 }, NOW).code, "PROVIDER_SWAP_QUOTE_INVALID");
  assert.equal(validateProviderSwapRequest({ ...base, venue: "letsexchange" }, NOW).code, "PROVIDER_SWAP_VENUE_UNSUPPORTED");
  assert.equal(validateProviderSwapRequest({ ...base, idempotencyKey: "short" }, NOW).code, "PROVIDER_SWAP_IDEMPOTENCY_KEY_INVALID");
  assert.equal(applyServerQuote(validateProviderSwapRequest({ ...base, minReceived: 301 }, NOW).value, { estimatedOutput: 300, minAmount: 0.01, maxAmount: 10, rateId: "r", rateType: "fixed", expiresAt: NOW + 60_000 }, NOW).code, "PROVIDER_SWAP_QUOTE_INVALID");
});

test("gate closed by default and under kill switch: no provider call", async () => {
  for (const env of [{}, { TRADING_ENABLED: "true" }, { TRADING_KILL_SWITCH: "true" }, { PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "true" }]) {
    assert.equal(providerSwapExecutionDecision(env).allowed, false);
  }
  const provider = mockProvider();
  const res = await createProviderSwap({
    gate: providerSwapExecutionDecision({ TRADING_KILL_SWITCH: "true" }),
    store: createMemoryProviderSwapStore(), provider, value: quoted(), now: NOW,
  });
  assert.equal(res.status, 503);
  assert.equal(res.orderCreated, false);
  assert.equal(provider.calls.length, 0);
});

test("create once: duplicate key returns same intent, conflict rejected", async () => {
  const store = createMemoryProviderSwapStore();
  const provider = mockProvider();
  const first = await createProviderSwap({ gate: openGate, store, provider, value: quoted(), now: NOW });
  assert.equal(first.status, 201);
  assert.equal(first.intent.state, "created");
  assert.equal(first.intent.depositAddress, EVM2);
  const dup = await createProviderSwap({ gate: openGate, store, provider, value: quoted(), now: NOW });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.intent.providerId, "prov-1");
  assert.equal(provider.calls.length, 1);
  const conflict = await createProviderSwap({
    gate: openGate, store, provider, value: quoted({ ...base, amount: 0.2 }), now: NOW,
  });
  assert.equal(conflict.status, 409);
  assert.equal(provider.calls.length, 1);
});

test("unknown submission is never blind-retried; definite rejection is truthful", async () => {
  const store = createMemoryProviderSwapStore();
  const flaky = mockProvider({ throw: new Error("socket timeout") });
  const res = await createProviderSwap({ gate: openGate, store, provider: flaky, value: quoted(), now: NOW });
  assert.equal(res.code, "PROVIDER_SWAP_UNKNOWN_SUBMISSION");
  assert.equal(res.retrySafe, false);
  const again = await createProviderSwap({ gate: openGate, store, provider: flaky, value: quoted(), now: NOW });
  assert.equal(again.intent.state, "unknown_submission");
  assert.equal(flaky.calls.length, 1);

  const store2 = createMemoryProviderSwapStore();
  const rejecting = mockProvider({ throw: Object.assign(new Error("pair disabled"), { status: 422 }) });
  const rejected = await createProviderSwap({ gate: openGate, store: store2, provider: rejecting, value: quoted(), now: NOW });
  assert.equal(rejected.status, 422);
  assert.equal(rejected.intent.state, "failed_definite");
  assert.equal(rejected.orderCreated, false);
});

test("status bound to recorded intent key + provider id", async () => {
  const store = createMemoryProviderSwapStore();
  const provider = mockProvider();
  await createProviderSwap({ gate: openGate, store, provider, value: quoted(), now: NOW });
  const ok = await getProviderSwapStatus({ store, provider, idempotencyKey: base.idempotencyKey, providerId: "prov-1", ownerWallet: EVM });
  assert.equal(ok.ok, true);
  assert.equal(ok.providerStatus, "waiting");
  const wrong = await getProviderSwapStatus({ store, provider, idempotencyKey: base.idempotencyKey, providerId: "prov-2", ownerWallet: EVM });
  assert.equal(wrong.status, 404);
  const missing = await getProviderSwapStatus({ store, provider, idempotencyKey: "nope-nope-nope-nope", providerId: "prov-1" });
  assert.equal(missing.status, 404);
});
