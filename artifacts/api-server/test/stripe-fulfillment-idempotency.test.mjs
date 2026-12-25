import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const coreSource = await readFile(new URL("../src/lib/stripeFulfillmentCore.ts", import.meta.url), "utf8");
const repositorySource = await readFile(new URL("../src/lib/stripeFulfillmentRepository.ts", import.meta.url), "utf8");
const schemaSource = await readFile(new URL("../src/lib/stripeOrdersSchema.ts", import.meta.url), "utf8");
const webhookSource = await readFile(new URL("../src/webhookHandlers.ts", import.meta.url), "utf8");
const checkoutSource = await readFile(new URL("../src/routes/stripeCheckout.ts", import.meta.url), "utf8");
const appSource = await readFile(new URL("../src/app.ts", import.meta.url), "utf8");
const adminUiSource = await readFile(new URL("../../bsv-dex/src/pages/admin/StripeOrders.tsx", import.meta.url), "utf8");

const compiled = ts.transpileModule(coreSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const coreExports = {};
vm.runInNewContext(compiled, { exports: coreExports }, { timeout: 1_000 });
const { claimAndRunStripeFulfillment, classifyProviderFailure } = coreExports;

function makeOrder(overrides = {}) {
  return {
    id: "order-1",
    stripe_payment_intent_id: "pi_1",
    wallet_address: "0x1111111111111111111111111111111111111111",
    coin_symbol: "ETH",
    fiat_amount_cents: 12_300,
    provider: "letsexchange",
    status: "pending",
    fulfillment_state: "idle",
    fulfillment_event_id: null,
    fulfillment_attempt_id: null,
    le_transaction_id: null,
    ss_transaction_id: null,
    ...overrides,
  };
}

function makeStore(initialOrder = makeOrder()) {
  const order = { ...initialOrder };
  const store = {
    order,
    async claim(attempt) {
      if (order.id !== attempt.orderId || order.stripe_payment_intent_id !== attempt.paymentIntentId) {
        return { kind: "not_found" };
      }
      if (attempt.eventId && order.fulfillment_event_id === attempt.eventId) {
        return { kind: "duplicate_event" };
      }
      const hasProviderRef = Boolean(order.le_transaction_id || order.ss_transaction_id);
      if (Number(order.fiat_amount_cents) !== attempt.paidAmountCents) {
        if (order.status === "pending" && order.fulfillment_state === "idle" && !hasProviderRef) {
          order.status = "failed";
          order.fulfillment_state = "review";
          order.fulfillment_event_id = attempt.eventId ?? null;
          order.fulfillment_attempt_id = attempt.attemptId;
          return { kind: "amount_mismatch" };
        }
        return { kind: "ineligible", currentState: order.fulfillment_state };
      }
      const safeRetry =
        attempt.source === "admin" &&
        attempt.retryRejected === true &&
        order.status === "failed" &&
        order.fulfillment_state === "rejected" &&
        !hasProviderRef;
      const firstAttempt =
        !attempt.retryRejected &&
        order.status === "pending" &&
        order.fulfillment_state === "idle" &&
        !order.fulfillment_event_id &&
        !hasProviderRef;
      if (!safeRetry && !firstAttempt) {
        return { kind: "ineligible", currentState: order.fulfillment_state };
      }
      order.status = "processing";
      order.fulfillment_state = "in_progress";
      order.fulfillment_event_id ??= attempt.eventId ?? null;
      order.fulfillment_attempt_id = attempt.attemptId;
      order.fulfillment_source = attempt.source;
      return { kind: "claimed", order: { ...order } };
    },
    async recordOutcome(attempt, _claimedOrder, outcome) {
      if (order.fulfillment_attempt_id !== attempt.attemptId || order.fulfillment_state !== "in_progress") {
        throw new Error("stale attempt");
      }
      order.fulfillment_state = outcome.state;
      order.status = outcome.state === "rejected" ? "failed" : "processing";
      order.error_message = outcome.error ?? null;
      if (outcome.providerTransactionId) {
        if (order.provider === "simpleswap") order.ss_transaction_id = outcome.providerTransactionId;
        else order.le_transaction_id = outcome.providerTransactionId;
      }
    },
  };
  return store;
}

function attempt(overrides = {}) {
  return {
    orderId: "order-1",
    paymentIntentId: "pi_1",
    paidAmountCents: 12_300,
    eventId: "evt_1",
    attemptId: `attempt-${Math.random().toString(36).slice(2)}`,
    source: "stripe_webhook",
    ...overrides,
  };
}

test("parallel Stripe webhooks claim one order and issue one provider request", async () => {
  const store = makeStore();
  let providerCalls = 0;
  let releaseProvider;
  let providerStarted;
  const started = new Promise((resolve) => { providerStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseProvider = resolve; });
  const createExchange = async () => {
    providerCalls++;
    providerStarted();
    await blocked;
    return { state: "accepted", providerTransactionId: "le_tx_1", depositAddress: "0xdeposit" };
  };

  const first = claimAndRunStripeFulfillment(attempt(), { store, createExchange });
  await started;
  const replay = await claimAndRunStripeFulfillment(attempt({ attemptId: "attempt-2" }), { store, createExchange });
  const separateEvent = await claimAndRunStripeFulfillment(
    attempt({ eventId: "evt_2", attemptId: "attempt-3" }),
    { store, createExchange },
  );
  releaseProvider();
  const completed = await first;

  assert.equal(providerCalls, 1);
  assert.equal(replay.action, "duplicate_event");
  assert.equal(separateEvent.action, "ineligible");
  assert.equal(completed.action, "accepted");
  assert.equal(store.order.le_transaction_id, "le_tx_1");
});

test("replayed Stripe event IDs cannot create a second exchange after acceptance", async () => {
  const store = makeStore();
  let providerCalls = 0;
  const createExchange = async () => {
    providerCalls++;
    return { state: "accepted", providerTransactionId: "le_tx_1", depositAddress: "0xdeposit" };
  };

  await claimAndRunStripeFulfillment(attempt(), { store, createExchange });
  const replay = await claimAndRunStripeFulfillment(attempt({ attemptId: "attempt-2" }), { store, createExchange });

  assert.equal(replay.action, "duplicate_event");
  assert.equal(providerCalls, 1);
  assert.equal(store.order.fulfillment_event_id, "evt_1");
});

test("admin retry is allowed only after a definite rejection and remains single-use", async () => {
  const store = makeStore();
  let providerCalls = 0;
  const rejected = await claimAndRunStripeFulfillment(attempt(), {
    store,
    async createExchange() {
      providerCalls++;
      return { state: "rejected", error: "Provider rejected the request." };
    },
  });
  const retry = await claimAndRunStripeFulfillment(attempt({
    source: "admin",
    retryRejected: true,
    eventId: null,
    attemptId: "attempt-admin-1",
  }), {
    store,
    async createExchange() {
      providerCalls++;
      return { state: "accepted", providerTransactionId: "le_tx_retry", depositAddress: "0xdeposit" };
    },
  });
  const retryAgain = await claimAndRunStripeFulfillment(attempt({
    source: "admin",
    retryRejected: true,
    eventId: null,
    attemptId: "attempt-admin-2",
  }), {
    store,
    async createExchange() {
      providerCalls++;
      return { state: "accepted", providerTransactionId: "le_tx_duplicate", depositAddress: "0xduplicate" };
    },
  });

  assert.equal(rejected.action, "rejected");
  assert.equal(retry.action, "accepted");
  assert.equal(retryAgain.action, "ineligible");
  assert.equal(providerCalls, 2);
  assert.equal(store.order.le_transaction_id, "le_tx_retry");
});

test("completed and provider-backed orders cannot be reset or manually fulfilled", async () => {
  for (const completedOrder of [
    makeOrder({ status: "completed", fulfillment_state: "completed" }),
    makeOrder({ status: "failed", fulfillment_state: "provider_failed", le_transaction_id: "le_tx_existing" }),
  ]) {
    const store = makeStore(completedOrder);
    let providerCalls = 0;
    const result = await claimAndRunStripeFulfillment(attempt({
      source: "admin",
      retryRejected: true,
    }), {
      store,
      async createExchange() {
        providerCalls++;
        return { state: "accepted", providerTransactionId: "le_tx_new", depositAddress: "0xdeposit" };
      },
    });
    assert.equal(result.action, "ineligible");
    assert.equal(providerCalls, 0);
  }
});

test("ambiguous provider response remains reviewable and cannot be retried blindly", async () => {
  const store = makeStore();
  let providerCalls = 0;
  const first = await claimAndRunStripeFulfillment(attempt(), {
    store,
    async createExchange() {
      providerCalls++;
      throw new Error("provider timed out after request dispatch");
    },
  });
  const retry = await claimAndRunStripeFulfillment(attempt({
    source: "admin",
    retryRejected: true,
    eventId: null,
    attemptId: "attempt-admin",
  }), {
    store,
    async createExchange() {
      providerCalls++;
      return { state: "accepted", providerTransactionId: "le_tx_duplicate", depositAddress: "0xdeposit" };
    },
  });

  assert.equal(first.action, "review");
  assert.match(first.detail, /timed out/);
  assert.equal(store.order.status, "processing");
  assert.equal(store.order.fulfillment_state, "review");
  assert.equal(retry.action, "ineligible");
  assert.equal(providerCalls, 1);
});

test("a crash after the durable claim does not submit on replay", async () => {
  const store = makeStore();
  const claimed = await store.claim(attempt());
  assert.equal(claimed.kind, "claimed");
  let providerCalls = 0;
  const replay = await claimAndRunStripeFulfillment(attempt({ attemptId: "after-restart" }), {
    store,
    async createExchange() {
      providerCalls++;
      return { state: "accepted", providerTransactionId: "le_tx_duplicate", depositAddress: "0xdeposit" };
    },
  });

  assert.equal(replay.action, "duplicate_event");
  assert.equal(providerCalls, 0);
  assert.equal(store.order.fulfillment_state, "in_progress");
});

test("provider success without transaction and deposit details requires review", async () => {
  const store = makeStore();
  const result = await claimAndRunStripeFulfillment(attempt(), {
    store,
    async createExchange() {
      return { state: "accepted", providerTransactionId: "le_tx_1" };
    },
  });

  assert.equal(result.action, "review");
  assert.equal(store.order.fulfillment_state, "review");
  assert.equal(store.order.status, "processing");
});

test("a rejected provider response with exchange details cannot be retried", async () => {
  const store = makeStore();
  const result = await claimAndRunStripeFulfillment(attempt(), {
    store,
    async createExchange() {
      return {
        state: "rejected",
        providerTransactionId: "le_tx_partial",
        error: "Provider returned an error after creating an exchange.",
      };
    },
  });
  const retry = await claimAndRunStripeFulfillment(attempt({
    source: "admin",
    retryRejected: true,
    eventId: null,
    attemptId: "manual-retry",
  }), {
    store,
    async createExchange() {
      throw new Error("must not dispatch");
    },
  });

  assert.equal(result.action, "review");
  assert.equal(store.order.fulfillment_state, "review");
  assert.equal(store.order.le_transaction_id, "le_tx_partial");
  assert.equal(retry.action, "ineligible");
});

test("only explicit non-transient provider rejection is eligible for retry", () => {
  assert.equal(classifyProviderFailure(400, true), "rejected");
  assert.equal(classifyProviderFailure(422, true), "rejected");
  assert.equal(classifyProviderFailure(408, true), "review");
  assert.equal(classifyProviderFailure(409, true), "review");
  assert.equal(classifyProviderFailure(429, true), "review");
  assert.equal(classifyProviderFailure(500, true), "review");
  assert.equal(classifyProviderFailure(0, false), "rejected");
  assert.equal(classifyProviderFailure(0, true), "review");
});

test("production routes persist event claims and never reset provider-backed orders", () => {
  assert.match(repositorySource, /SELECT \* FROM crypto_orders[\s\S]*?FOR UPDATE/);
  assert.match(repositorySource, /fulfillment_attempt_id = \$2[\s\S]*?fulfillment_state = 'in_progress'/);
  assert.match(repositorySource, /stripe_payment_intent_id = \$2/);
  assert.match(repositorySource, /order\.le_deposit_address/);
  assert.match(schemaSource, /crypto_orders_fulfillment_event_uidx/);
  assert.match(schemaSource, /fulfillment_event_id/);
  assert.match(schemaSource, /fulfillment_attempt_id/);
  assert.match(webhookSource, /status = 'paid_review'/);
  assert.match(webhookSource, /charge\.refunded/);
  assert.match(webhookSource, /charge\.dispute\.created/);
  assert.doesNotMatch(webhookSource, /await fulfillOrder\(pi\.id/);
  assert.doesNotMatch(webhookSource, /void fulfillOrder/);
  assert.match(appSource, /instanceof StripeSignatureVerificationError \? 400 : 500/);
  assert.doesNotMatch(checkoutSource, /SET status = 'pending', error_message = NULL/);
  assert.match(checkoutSource, /order\.fulfillment_state === "rejected"/);
  assert.match(repositorySource, /fulfillmentState === "rejected"/);
  assert.match(checkoutSource, /paymentIntents\.retrieve/);
  assert.match(checkoutSource, /AND fulfillment_event_id IS NULL/);
  assert.match(checkoutSource, /Only untouched pending orders can be canceled/);
  assert.match(checkoutSource, /unresolved provider attempts can be deleted/);
  assert.match(checkoutSource, /COALESCE\(fulfillment_state, 'idle'\) IN \('idle', 'rejected'\)/);
  assert.match(adminUiSource, /Needs manual review — do not retry/);
  assert.match(adminUiSource, /canFulfill/);
});
