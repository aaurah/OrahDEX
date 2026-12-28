import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  EXECUTION_SURFACE_AVAILABILITY,
  executionSurfaceUnavailable,
  isExecutionSurfaceAvailable,
} from "../src/lib/executionSurfacePolicy.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("unverified payment, fulfillment, Coinbase, and bridge execution stay code-disabled", () => {
  for (const surface of [
    "stripePaymentIntents",
    "stripeProviderFulfillment",
    "coinbaseOnrampTokens",
    "bridgeTransactions",
    "openOceanSwapCalldata",
  ]) {
    assert.equal(EXECUTION_SURFACE_AVAILABILITY[surface], false, surface);
    assert.equal(isExecutionSurfaceAvailable(surface), false, surface);
    assert.equal(executionSurfaceUnavailable(surface).available, false, surface);
  }
  assert.equal(isExecutionSurfaceAvailable("unknownSurface"), false);
});

test("Stripe checkout and provider fulfillment refuse before external or database work", async () => {
  const [checkout, fulfillment] = await Promise.all([
    read("../src/routes/stripeCheckout.ts"),
    read("../src/lib/stripeFulfillmentCore.ts"),
  ]);
  const createRoute = checkout.slice(
    checkout.indexOf('router.post("/stripe/create-payment-intent"'),
    checkout.indexOf('router.get("/admin/stripe-orders"'),
  );
  assert.ok(createRoute.indexOf('isExecutionSurfaceAvailable("stripePaymentIntents")') >= 0);
  assert.ok(createRoute.indexOf('isExecutionSurfaceAvailable("stripePaymentIntents")') < createRoute.indexOf("getUncachableStripeClient"));
  const refundRoute = checkout.slice(checkout.indexOf('router.post("/admin/stripe-orders/:id/refund"'));
  assert.match(refundRoute, /FOR UPDATE/);
  assert.match(refundRoute, /status = 'refund_pending'/);
  assert.match(refundRoute, /idempotencyKey: `orahdex-refund-\$\{order\.id\}`/);
  assert.match(refundRoute, /hasProviderTransaction/);

  const webhook = await read("../src/webhookHandlers.ts");
  const fulfillFunction = webhook.slice(webhook.indexOf("export async function fulfillOrder"));
  const fulfillmentGuard = fulfillFunction.indexOf('executionSurfaceUnavailable("stripeProviderFulfillment")');
  assert.ok(fulfillmentGuard >= 0);
  assert.ok(fulfillmentGuard < fulfillFunction.indexOf("ensureStripeOrdersSchema"));
  assert.ok(fulfillmentGuard < fulfillFunction.indexOf("claimAndRunStripeFulfillment"));
  assert.match(webhook, /status = 'paid_review'/);
  assert.match(webhook, /event\.type === "charge\.refunded"/);
  assert.match(webhook, /event\.type === "charge\.dispute\.created"/);
  assert.doesNotMatch(webhook, /await fulfillOrder\(pi\.id/);
});

test("Coinbase and bridge routes return quote-only/unavailable responses before upstream work", async () => {
  const [coinbase, bridge] = await Promise.all([
    read("../src/routes/coinbase.ts"),
    read("../src/routes/bridgeAgg.ts"),
  ]);
  assert.doesNotMatch(coinbase, /fetch\(/);
  assert.match(coinbase, /token: null/);
  const buildRoute = bridge.slice(bridge.indexOf('router.post("/build-tx"'));
  assert.match(buildRoute, /executionSurfaceUnavailable\("bridgeTransactions"\)/);
  assert.doesNotMatch(buildRoute, /provider\.buildTx|getProvider/);
  assert.match(bridge, /executionStatus: "quote_only"/);
});

test("third-party fiat purchases and Reown swap/on-ramp tools stay disabled in code", async () => {
  const [policy, transak, buyModal, fiatPanel, reown] = await Promise.all([
    read("../src/lib/executionSurfacePolicy.mjs"),
    read("../src/routes/transak.ts"),
    read("../../bsv-dex/src/components/BuyCryptoModal.tsx"),
    read("../../bsv-dex/src/components/FiatBuySellPanel.tsx"),
    read("../../bsv-dex/src/lib/reown-appkit.ts"),
  ]);
  assert.match(policy, /thirdPartyFiatOnramps: false/);
  assert.match(transak, /executionSurfaceUnavailable\("thirdPartyFiatOnramps"\)/);
  assert.match(buyModal, /const FIAT_ONRAMP_EXECUTION_ENABLED = false/);
  assert.match(fiatPanel, /const FIAT_ONRAMP_EXECUTION_ENABLED = false/);
  assert.match(fiatPanel, /if \(mode === "buy" && !FIAT_ONRAMP_EXECUTION_ENABLED\) return/);
  assert.match(reown, /onramp:\s+false/);
  assert.match(reown, /swaps:\s+false/);
  assert.match(reown, /export async function openReownOnRamp\([^)]*\): Promise<boolean> \{\s+return false;/);
});

test("estimate endpoints label quotes non-executable and do not update market prices", async () => {
  const [letsexchange, buy, swap] = await Promise.all([
    read("../src/routes/letsexchange.ts"),
    read("../src/routes/buy.ts"),
    read("../src/routes/swap.ts"),
  ]);
  assert.doesNotMatch(letsexchange, /canExecute:\s*true/);
  assert.match(letsexchange, /executionStatus:\s*"quote_only"/);
  assert.match(letsexchange, /networkFrom,\s*networkTo,\s*providerTickerFrom,\s*providerTickerTo/);
  assert.doesNotMatch(letsexchange, /db\.update\(marketsTable\)/);
  assert.match(buy, /executionStatus:\s*"quote_only"/);
  assert.match(swap, /executionStatus:\s*"quote_only"/);
  assert.match(swap, /all:\s+result\.all\.map\(\(quote\) => \(\{ \.\.\.quote, canExecute: false \}\)\)/);
});

test("order exposure checks are serialized and quote-asset scoped", async () => {
  const [orders, retry, lock, lockMiddleware] = await Promise.all([
    read("../src/routes/orders.ts"),
    read("../src/routes/orderRetry.ts"),
    read("../src/lib/orderExposureLock.ts"),
    read("../src/lib/advisoryLockMiddleware.mjs"),
  ]);
  // R26-2: lock acquired inside handler after auth/funding, not middleware.
  assert.match(orders, /acquireOrderExposureLock\(\)/);
  assert.ok(!orders.includes('router.post("/orders", orderExposureLock'));
  assert.match(retry, /router\.post\("\/orders\/:id\/retry-sync", orderExposureLock/);
  assert.match(lock, /createAdvisoryLockMiddleware/);
  assert.match(lockMiddleware, /pg_try_advisory_lock/);
  assert.match(orders, /UPPER\(split_part\(symbol, '\/', 2\)\) = UPPER\(\$3\)/);
  assert.match(orders, /COUNT\(\*\) FILTER \(WHERE total IS NULL AND price IS NULL/);
  assert.match(retry, /const recoveredTotal =[\s\S]*?:\s*null/);
});

test("direct on-chain DEX execution refuses before any wallet signing path", async () => {
  const swap = await read("../../bsv-dex/src/pages/Swap.tsx");
  assert.match(swap, /const ONCHAIN_AMM_EXECUTION_ENABLED = false/);
  assert.equal((swap.match(/if \(!ONCHAIN_AMM_EXECUTION_ENABLED\)/g) ?? []).length, 3);
  assert.match(swap, /DEX execution unavailable · quotes only/);
  assert.match(swap, /Quotes are display-only; wallet execution is unavailable/);
});

test("OpenOcean swap-calldata proxy refuses before provider requests", async () => {
  const dex = await read("../src/routes/dex.ts");
  const routeStart = dex.indexOf('router.get("/aggregator/swap"');
  const route = dex.slice(routeStart, dex.indexOf("// ─── GET /api/coins", routeStart));
  assert.match(route, /executionSurfaceUnavailable\("openOceanSwapCalldata"\)/);
  assert.match(route, /res\.status\(503\)/);
  assert.doesNotMatch(route, /fetch\(/);
});
