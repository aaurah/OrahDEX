import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  estimateVenueFeeUsd,
  hasExactProviderNetworks,
} from "../src/lib/providerQuotePolicy.mjs";
import {
  stripeOrderBelongsToWallet,
  stripeOrderCancellationBlocker,
  stripeOrderStatusView,
} from "../src/lib/stripeOrderAccess.mjs";
import { insertOrderThenRecordNonce } from "../src/lib/orderNonceCommit.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("wallet-scoped Stripe order access compares EVM case-insensitively and other wallets exactly", () => {
  assert.equal(
    stripeOrderBelongsToWallet(
      { wallet_address: "0xAa00000000000000000000000000000000000001" },
      "0xaa00000000000000000000000000000000000001",
    ),
    true,
  );
  assert.equal(
    stripeOrderBelongsToWallet({ wallet_address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT" },
      "1boatslrhTKNngkdXEeobR76b53LETtpyT"),
    false,
  );
  assert.equal(
    stripeOrderBelongsToWallet({ wallet_address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT" }, ""),
    false,
  );
});

test("Stripe order cancellation refuses paid/provider-active records and preserves audit rows", async () => {
  assert.equal(stripeOrderCancellationBlocker({ status: "pending", fulfillment_state: "idle" }), null);
  assert.match(
    stripeOrderCancellationBlocker({ status: "paid", fulfillment_state: "idle" }),
    /completed and processing purchases are permanent/,
  );
  assert.match(
    stripeOrderCancellationBlocker({
      status: "pending",
      fulfillment_state: "idle",
      le_transaction_id: "provider-reference",
    }),
    /provider fulfillment/,
  );
  const route = await read("../src/routes/stripeCheckout.ts");
  const deleteRoute = route.slice(
    route.indexOf('router.delete("/stripe/orders/:id"'),
    route.indexOf('/* GET /api/admin/stripe-orders'),
  );
  assert.match(deleteRoute, /requireStripeWalletDeleteProof/);
  assert.match(deleteRoute, /SELECT .* FOR UPDATE/s);
  assert.match(deleteRoute, /SET status = 'cancelled'/);
  assert.doesNotMatch(deleteRoute, /DELETE FROM crypto_orders/);
});

test("Stripe status projection returns only its explicit account-safe fields", () => {
  const projection = stripeOrderStatusView({
    id: "order-1",
    status: "pending",
    le_deposit_address: "deposit",
    stripe_payment_intent_id: "must-not-escape",
    user_wallet: "must-not-escape",
    secret: "must-not-escape",
  });
  assert.deepEqual(projection, {
    id: "order-1",
    status: "pending",
    le_deposit_address: "deposit",
  });
});

test("provider quotes require exact networks and calculate fee from input-side USD value", () => {
  assert.equal(hasExactProviderNetworks("ethereum", "base"), true);
  assert.equal(hasExactProviderNetworks("ethereum", ""), false);
  assert.equal(hasExactProviderNetworks(undefined, "base"), false);
  assert.equal(estimateVenueFeeUsd(2, 3000, 0.01), 60);
  assert.equal(estimateVenueFeeUsd(0, 3000, 0.01), 0);
  assert.equal(estimateVenueFeeUsd(2, Number.NaN, 0.01), 0);
  assert.equal(estimateVenueFeeUsd(2, 3000, -0.01), 0);
});

test("a failed durable order insert does not burn its in-memory nonce", async () => {
  let nonceCommits = 0;
  await assert.rejects(
    insertOrderThenRecordNonce(
      async () => { throw new Error("mock database insert failure"); },
      () => { nonceCommits += 1; },
    ),
    /mock database insert failure/,
  );
  assert.equal(nonceCommits, 0);
  const inserted = await insertOrderThenRecordNonce(
    async () => ({ id: "order-1" }),
    () => { nonceCommits += 1; },
  );
  assert.deepEqual(inserted, { id: "order-1" });
  assert.equal(nonceCommits, 1);
});

test("money-path boundaries reject unscoped or non-executable paths before side effects", async () => {
  const [app, orders, dex, v1, externalSwap, spot] = await Promise.all([
    read("../src/app.ts"),
    read("../src/routes/orders.ts"),
    read("../src/routes/dex.ts"),
    read("../src/routes/v1.ts"),
    read("../src/routes/externalSwap.ts"),
    read("../../bsv-dex/src/pages/Spot.tsx"),
  ]);
  assert.match(app, /const exchangeLimiter = rateLimit\(\{[\s\S]*?max:\s+30/);
  assert.match(app, /keyGenerator: \(req\) => ipKeyGenerator\(req\.ip/);
  const nonceRecord = orders.indexOf("recordConsumedOrderNonce(");
  const insertOrder = orders.indexOf("() => db.insert(ordersTable).values(newOrder)");
  assert.match(orders, /await insertOrderThenRecordNonce\(/);
  assert.ok(insertOrder >= 0 && nonceRecord > insertOrder, "nonce is recorded only after durable insert");

  const openOceanStart = dex.indexOf('router.get("/aggregator/swap"');
  const openOceanSwap = dex.slice(openOceanStart, dex.indexOf("// ─── GET /api/coins", openOceanStart));
  assert.match(openOceanSwap, /executionSurfaceUnavailable\("openOceanSwapCalldata"\)/);
  assert.doesNotMatch(openOceanSwap, /fetch\(/);
  assert.match(v1, /router\.get\("\/quote", \(_req, res\) => \{\s+res\.status\(503\)/);
  assert.match(v1, /REFERENCE_ESTIMATE_DISABLED/);
  assert.match(externalSwap, /router\.get\("\/external-swap\/:swapId", \(_req, res\) => \{\s+res\.status\(503\)/);
  assert.doesNotMatch(spot, /useZoraCoins/);
  assert.match(spot, /network \?\? ""\)\.toLowerCase\(\) !== "zora-network"/);
  assert.match(spot, /Number\(\(m as any\)\.chainId \?\? 0\) !== 7_777_777/);
});

test("LetsExchange status reads one exact provider and do not mutate local swap records", async () => {
  const route = await read("../src/routes/letsexchange.ts");
  const statusRoute = route.slice(route.indexOf('router.get("/letsexchange/status/:id"'));
  assert.match(statusRoute, /allowedVenues\.has\(venue\)/);
  assert.match(statusRoute, /tryGetStatus\(venue, id\)/);
  assert.match(statusRoute, /normalizeStatus\(String\(result\.status/);
  assert.doesNotMatch(statusRoute, /db\.update|recordBridgeFee|for \(const venue/);
});

test("Stripe delete challenge resource is issuable by wallet-request route", async () => {
  const index = await read("../src/routes/index.ts");
  const challengeRoute = index.slice(
    index.indexOf('router.post("/wallet-request/challenge"'),
    index.indexOf('router.get("/notifications"'),
  );
  assert.match(challengeRoute, /"stripe-order-delete"/);
});
