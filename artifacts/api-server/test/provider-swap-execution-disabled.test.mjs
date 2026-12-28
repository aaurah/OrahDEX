import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("provider execution handlers refuse before provider, DB or nonce work", async () => {
  const cases = [
    ["../src/routes/swap.ts", await readFile(new URL("../src/routes/swap.ts", import.meta.url), "utf8"), 'router.post("/swap/execute"', "leRequest(\"/v1/transaction\", \"POST\""],
    ["../src/routes/buy.ts", await readFile(new URL("../src/routes/buy.ts", import.meta.url), "utf8"), 'router.post("/buy/execute"', "leRequest(\"/v1/transaction\", \"POST\""],
    ["../src/routes/externalSwap.ts", await readFile(new URL("../src/routes/externalSwap.ts", import.meta.url), "utf8"), 'router.post("/external-swap/execute"', null],
  ];
  for (const [path, source, route, laterWork] of cases) {
    const routeAt = source.indexOf(route);
    assert.ok(routeAt >= 0, path);
    const handler = source.slice(routeAt, routeAt + 700);
    assert.match(handler, /PROVIDER_SWAP_ROUTE_DISABLED|providerSwapExecutionDecision\(process\.env\)/, path);
    assert.match(handler, /res\.status\(503\)/, path);
    assert.match(handler, /orderCreated: false|orderCreated: decision\.orderCreated/, path);
    if (laterWork) {
      assert.equal(source.indexOf(laterWork, routeAt), -1, path);
    } else {
      assert.doesNotMatch(handler, /leRequest|create(?:CN|Ss|SX|Changelly).*Exchange|db\.|recordConsumed/);
    }
  }

  // Journal-wired exchange handler: gate decision is taken first and passed
  // into executeProviderSwapIntent (which makes zero store/provider calls
  // while closed — proven behaviourally in provider-swap-journal.test.mjs).
  // No venue create call or auto-fallback loop remains in the route itself.
  const le = await readFile(new URL("../src/routes/letsexchange.ts", import.meta.url), "utf8");
  const routeAt = le.indexOf('router.post("/provider-swap/exchange"');
  assert.ok(routeAt >= 0);
  const handler = le.slice(routeAt, le.indexOf('router.get("/provider-swap/intent-status"', routeAt));
  assert.match(handler, /providerSwapExecutionDecision\(process\.env\)/);
  assert.match(handler, /executeProviderSwapIntent\(\{\s*gate: providerDecision,/);
  assert.ok(handler.indexOf("providerSwapExecutionDecision(process.env)") < handler.indexOf("executeProviderSwapIntent"));
  assert.doesNotMatch(handler, /create(?:CN|Ss|SX|Changelly).*Exchange|leRequest\("\/v1\/transaction", "POST"|VENUE_PRIORITY|orderedVenues/);
  assert.match(handler, /orderCreated: result\.orderCreated/);
});

test("preview proxy returns disabled decision instead of forwarding execution", async () => {
  const proxy = await readFile(new URL("../../bsv-dex/functions/api/[[path]].ts", import.meta.url), "utf8");
  assert.match(proxy, /isProviderSwapExecutionRoute/);
  assert.match(proxy, /PROVIDER_SWAP_EXECUTION_DISABLED/);
  assert.match(proxy, /orderCreated: false/);
  assert.doesNotMatch(proxy, /isSwapExecutionRoute/);
  assert.match(proxy, /isSwapEstimateRoute \|\| isSwapRouteCheck/);
});

test("frontend provider execution is disabled while quotes/status remain", async () => {
  const [swap, panel, external] = await Promise.all([
    readFile(new URL("../../bsv-dex/src/pages/Swap.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../bsv-dex/src/components/LetsExchangePanel.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../bsv-dex/src/hooks/useExternalSwap.ts", import.meta.url), "utf8"),
  ]);
  assert.match(swap, /Provider execution disabled — quotes only/);
  assert.match(swap, /const providerExecutionDisabled = true as boolean/);
  assert.match(swap, /const canBuy\s+= !providerExecutionDisabled/);
  assert.match(panel, /Provider swap execution is gated OFF — quote comparison only; no signature and no deposit address while disabled/);
  assert.match(panel, /A8 is not provider-listed, so ETH ⇄ A8 has no provider liquidity here/);
  assert.match(panel, /Existing-order status remains available via sign-to-refresh/);
  assert.match(external, /PROVIDER_SWAP_EXECUTION_DISABLED/);
  assert.match(swap, /custodial third-party exchanges/);
  assert.match(swap, /A8 is not provider-supported/);
  assert.doesNotMatch(swap, /"1INCH","AAVE"/);
});
