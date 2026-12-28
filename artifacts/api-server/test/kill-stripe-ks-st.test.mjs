import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  spotKillSwitchActive, spotGateDecision, providerSwapExecutionDecision, spotReadinessStatus,
} from "../src/lib/spotTradingFlags.mjs";
import { stripeWebhookTransitionAllowed, stripePaymentMatchesOrder } from "../src/lib/stripeWebhookPolicy.mjs";
import { createProviderSwap } from "../src/lib/providerSwapExecution.mjs";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("KS-01/02 only exact false releases halt everywhere", () => {
  for (const env of [{}, { TRADING_KILL_SWITCH: "" }, { TRADING_KILL_SWITCH: "TRUE" },
    { TRADING_KILL_SWITCH: "1" }, { TRADING_KILL_SWITCH: "yes" }, { TRADING_KILL_SWITCH: "true" }]) {
    assert.equal(spotKillSwitchActive(env), true);
    assert.equal(spotGateDecision("trading", { ...env, TRADING_ENABLED: "true" }).allowed, false);
    assert.equal(providerSwapExecutionDecision({ ...env, PROVIDER_SWAP_EXECUTION_ENABLED: "true" }).code, "SPOT_KILL_SWITCH_ACTIVE");
  }
  assert.equal(spotKillSwitchActive({ TRADING_KILL_SWITCH: "false" }), false);
  const r = spotReadinessStatus({});
  assert.equal(r.killSwitch.active, true);
  assert.equal(r.execution.stripe.buy.allowed, false);
  assert.equal(r.execution.stripe.fulfillment.allowed, false);
  assert.equal(r.execution.reconciliation.allowed, true);
});

test("KS-03 provider submission rechecks fresh gate, zero provider calls", async () => {
  let calls = 0; const rows = new Map();
  const store = {
    get: async (k) => rows.get(k) ?? null,
    put: async (v) => rows.set(v.idempotencyKey, v),
    update: async (k, patch) => rows.set(k, { ...rows.get(k), ...patch }),
  };
  const value = { journalKey: "k1", idempotencyKey: "k1", ownerWallet: "0xabc", fingerprint: "f",
    venue: "simpleswap", coinFrom: "ETH", networkFrom: "eth", coinTo: "USDT", networkTo: "eth",
    amount: "0.01", recipient: "0xabc", refundAddress: "0xabc", estimatedOutput: 15, minReceived: 14 };
  const result = await createProviderSwap({
    gate: { allowed: true }, gateProvider: () => ({ allowed: false, code: "SPOT_KILL_SWITCH_ACTIVE", error: "halted" }),
    store, provider: { create: async () => { calls++; } }, value,
  });
  assert.equal(result.status, 503); assert.equal(calls, 0);
  assert.equal(rows.get("k1").state, "failed_definite");
});

test("ST-02 webhook transitions monotonic + amount/currency binding", () => {
  assert.equal(stripeWebhookTransitionAllowed("payment_intent.succeeded", "pending"), true);
  assert.equal(stripeWebhookTransitionAllowed("payment_intent.succeeded", "completed"), false);
  assert.equal(stripeWebhookTransitionAllowed("payment_intent.payment_failed", "paid_review"), false);
  assert.equal(stripeWebhookTransitionAllowed("charge.refunded", "completed"), true);
  assert.equal(stripeWebhookTransitionAllowed("charge.refunded", "refunded"), false);
  assert.equal(stripePaymentMatchesOrder({ amount_received: 1000, currency: "USD" },
    { fiat_amount_cents: 1000, fiat_currency: "usd" }), true);
  assert.equal(stripePaymentMatchesOrder({ amount_received: 999, currency: "usd" },
    { fiat_amount_cents: 1000, fiat_currency: "usd" }), false);
});

test("ST-01/03 admin fulfill early 503 and config availability truth", async () => {
  const stripe = await read("../src/routes/stripeCheckout.ts");
  const fulfill = stripe.slice(stripe.indexOf('"/admin/stripe-orders/:id/fulfill"'));
  assert.ok(fulfill.indexOf("stripeProviderFulfillment") < fulfill.indexOf("ensureStripeOrdersSchema"));
  assert.match(stripe, /availability: \{[\s\S]*buy: \{ allowed: false/);
  const webhook = await read("../src/webhookHandlers.ts");
  assert.match(webhook, /LOWER\(status\) IN \('pending', 'failed'\)/);
  assert.match(webhook, /fiat_amount_cents = \$4/);
  assert.match(webhook, /fulfillment_event_id IS DISTINCT FROM/);
  const modal = await read("../../bsv-dex/src/components/DirectBuyModal.tsx");
  assert.match(modal, /availability\?\.buy\?\.allowed === true/);
});
