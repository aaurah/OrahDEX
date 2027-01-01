import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("pilot admission requires distinct counterparties and serialized aggregate exposure", async () => {
  const [flags, orders, lock, lockMiddleware, retry, recovery, readiness] = await Promise.all([
    read("../src/lib/spotTradingFlags.mjs"),
    read("../src/routes/orders.ts"),
    read("../src/lib/orderExposureLock.ts"),
    read("../src/lib/advisoryLockMiddleware.mjs"),
    read("../src/routes/orderRetry.ts"),
    read("../src/lib/evmSettlementRecovery.ts"),
    read("../src/routes/tradingReadiness.ts"),
  ]);
  assert.match(flags, /SPOT_PILOT_COUNTERPARTIES_REQUIRED/);
  assert.match(flags, /countDistinctEvmPilotWallets\(config\.userAllowlist\) < 2/);
  // R26-2: lock acquired inside handler after auth/funding, not middleware.
  assert.match(orders, /acquireOrderExposureLock\(\)/);
  assert.ok(!orders.includes('router.post("/orders", orderExposureLock'));
  assert.match(orders, /UPPER\(split_part\(symbol, '\/', 2\)\) = UPPER\(\$3\)/);
  assert.match(orders, /COUNT\(\*\) FILTER \(WHERE \(total IS NULL/);
  assert.match(lock, /createAdvisoryLockMiddleware/);
  assert.match(lockMiddleware, /pg_try_advisory_lock/);
  assert.match(lockMiddleware, /pg_advisory_unlock/);
  assert.match(retry, /orderExposureLock/);
  // ER-R02: retry-sync is signed and delegates to shared reconciliation.
  assert.match(retry, /requireFinancialActionProof/);
  assert.match(retry, /reconcileSettlementProof\(txHash as Hex, \{\s*discover: true, orderId, walletAddress,/);
  assert.match(recovery, /planRecoveredOrderUpdate/);
  assert.match(recovery, /total=\$7/);
  assert.match(readiness, /aggregateHeadroom/);
  // Audit-gap fix: readiness mirrors admission — recovered rows valued
  // filled*price, unknown only with neither total nor price.
  assert.match(readiness, /COALESCE\(total::numeric, filled_quantity::numeric \* price::numeric\)/);
  assert.match(readiness, /aggregate_prior_unknown_rows/);
  assert.match(readiness, /snapshotOnly: true/);
});

test("uncertain matcher claims stay out of automatic retry and are admin-visible", async () => {
  const [orders, trade] = await Promise.all([
    read("../src/routes/orders.ts"),
    read("../src/routes/trade.ts"),
  ]);
  const route = orders.slice(
    orders.indexOf('router.get("/orders/stale-pending"'),
    orders.indexOf('// ── GET /orders ──'),
  );
  assert.match(route, /requireAdminToken/);
  assert.match(route, /status = 'pending'/);
  assert.match(route, /INTERVAL '15 minutes'/);
  assert.match(route, /automaticRetry: false/);
  assert.match(route, /requiresManualReconciliation/);
  assert.match(route, /Do not retry uncertain settlements/);
  for (const path of [
    "/trade/exchange/challenge",
    "/trade/exchange/quote",
    "/trade/exchange/advanced",
    "/trade/exchange",
  ]) {
    assert.equal(trade.split(`router.post("${path}"`).length - 1, 1, `${path} has one route`);
  }
  assert.doesNotMatch(trade, /executeExchangeTrade|issueExchangeChallenge|verifyExchangeSignature/);
});

test("escrow reads and scans have fixed bounds and resumable cursors", async () => {
  const [escrow, orders, discovery] = await Promise.all([
    read("../src/lib/evmOrderbookEscrow.ts"),
    read("../src/routes/orders.ts"),
    read("../src/lib/evmSettlementDiscovery.ts"),
  ]);
  assert.match(escrow, /MAX_RECOVERY_LOG_SCAN_BLOCKS = 1_000n/);
  assert.match(escrow, /MAX_HISTORICAL_LOOKUP_BLOCKS = 50_000n/);
  assert.match(escrow, /fromBlock,\s*toBlock,/);
  assert.match(escrow, /for \(let toBlock = latestBlock; toBlock >= historyFloor;/);
  assert.match(orders, /scannedThroughBlock/);
  assert.match(discovery, /const WINDOW = 1_000n/);
  assert.match(discovery, /value=GREATEST\(platform_settings\.value::numeric,EXCLUDED\.value::numeric\)/);
});

test("fiat and sibling execution fail closed and quote responses stay quote-only", async () => {
  const [stripe, webhooks, coinbase, bridge, external, buy, swap, le] = await Promise.all([
    read("../src/routes/stripeCheckout.ts"),
    read("../src/webhookHandlers.ts"),
    read("../src/routes/coinbase.ts"),
    read("../src/routes/bridgeAgg.ts"),
    read("../src/routes/externalSwap.ts"),
    read("../src/routes/buy.ts"),
    read("../src/routes/swap.ts"),
    read("../src/routes/letsexchange.ts"),
  ]);
  const paymentRoute = stripe.slice(
    stripe.indexOf('router.post("/stripe/create-payment-intent"'),
    stripe.indexOf('router.get("/admin/stripe-orders"'),
  );
  assert.ok(paymentRoute.indexOf('isExecutionSurfaceAvailable("stripePaymentIntents")') <
    paymentRoute.indexOf("getUncachableStripeClient"));
  assert.match(stripe, /FOR UPDATE/);
  assert.match(stripe, /idempotencyKey: `orahdex-refund-\$\{order\.id\}`/);
  assert.match(webhooks, /charge\.refunded/);
  assert.match(webhooks, /charge\.dispute\.created/);
  assert.match(coinbase, /executionSurfaceUnavailable\("coinbaseOnrampTokens"\)/);
  assert.match(bridge, /build-tx/);
  assert.match(bridge, /executionAvailable: false/);
  assert.match(external, /canExecute:\s+false/);
  assert.match(external, /executionStatus:\s+"quote_only"/);
  assert.doesNotMatch(external, /depositAddress:\s+row\.deposit_address/);
  assert.doesNotMatch(external, /UPDATE external_swaps SET status/);
  assert.match(buy, /canExecute:\s+false/);
  assert.match(swap, /result\.best \? \{ \.\.\.result\.best, canExecute: false \}/);
  assert.match(le, /const network_from = normalizeUpper\(body\.network_from\);/);
  assert.match(le, /const network_to = normalizeUpper\(body\.network_to\);/);
  assert.doesNotMatch(le, /normalizeUpper\(body\.network_from\) \|\| from/);
  assert.match(le, /networkVerified/);
  assert.doesNotMatch(le, /marketsTable\.lastPrice\)\s*\.set/);
});

test("account reads and relayer readiness enforce their internal boundaries", async () => {
  const [orders, deposits, portfolio, accountReadRoute, reads, escrow, apiKeys, credit] = await Promise.all([
    read("../src/routes/orders.ts"),
    read("../src/routes/deposit.ts"),
    read("../src/routes/portfolio.ts"),
    read("../src/routes/accountRead.ts"),
    read("../src/lib/walletReadAccess.ts"),
    read("../src/lib/evmOrderbookEscrow.ts"),
    read("../src/middleware/apiKeyPolicy.mjs"),
    read("../src/lib/canonicalCredit.ts"),
  ]);
  assert.match(orders, /requireWalletReadProof\(req, res, walletAddress, "orders"\)/);
  assert.match(reads, /Signed wallet ownership is required/);
  assert.match(reads, /x-wallet-read-bundle/);
  assert.match(deposits, /walletAddress, "deposit-history"/);
  assert.match(deposits, /walletAddress, "deposit-pending"/);
  assert.match(accountReadRoute, /"orders"[\s\S]*"deposit-history"[\s\S]*"deposit-pending"/);
  assert.match(accountReadRoute, /"portfolio"/);
  assert.match(portfolio, /requireWalletReadProof/);
  assert.match(reads, /verifyWalletMessageSignature/);
  assert.match(reads, /READ_PROOF_TTL_SECONDS/);
  const selector = escrow.slice(
    escrow.indexOf("export function selectActiveRelayerKey"),
    escrow.indexOf("type RelayerPreflightAccount"),
  );
  assert.match(selector, /return primary \|\| undefined/);
  assert.doesNotMatch(selector, /EVM_WALLET_SECRET/);
  assert.match(escrow, /relayer_is_escrow_owner/);
  assert.match(escrow, /relayerDistinctFromOwner/);
  assert.match(apiKeys, /bearerLooksLikeKey && !bearerKey/);
  assert.match(credit, /assertCreditInput\(walletAddress, asset, amount\)/);
  assert.match(credit, /INVALID_CANONICAL_CREDIT_AMOUNT/);
});
