import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("provider execution handlers refuse before provider, DB or nonce work", async () => {
  const cases = [
    ["../src/routes/swap.ts", await readFile(new URL("../src/routes/swap.ts", import.meta.url), "utf8"), 'router.post("/swap/execute"', "leRequest(\"/v1/transaction\", \"POST\""],
    ["../src/routes/buy.ts", await readFile(new URL("../src/routes/buy.ts", import.meta.url), "utf8"), 'router.post("/buy/execute"', "leRequest(\"/v1/transaction\", \"POST\""],
    ["../src/routes/letsexchange.ts", await readFile(new URL("../src/routes/letsexchange.ts", import.meta.url), "utf8"), 'router.post("/letsexchange/exchange"', "createCNExchange({"],
    ["../src/routes/externalSwap.ts", await readFile(new URL("../src/routes/externalSwap.ts", import.meta.url), "utf8"), 'router.post("/external-swap/execute"', "leRequest(`/v1/transaction/${row.venue_tx_id}/status`"],
  ];
  for (const [path, source, route, laterWork] of cases) {
    const routeAt = source.indexOf(route);
    assert.ok(routeAt >= 0, path);
    const handler = source.slice(routeAt, routeAt + 700);
    assert.match(handler, /providerSwapExecutionDecision\(req\.body\)/, path);
    assert.match(handler, /res\.status\(503\)/, path);
    assert.match(handler, /orderCreated: (?:providerDecision|decision)\.orderCreated/, path);
    assert.ok(source.indexOf("providerSwapExecutionDecision(req.body)", routeAt) < source.indexOf(laterWork, routeAt), path);
  }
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
  assert.match(panel, /Provider execution disabled — estimates only/);
  assert.match(panel, /existing-order status remain available/);
  assert.match(external, /PROVIDER_SWAP_EXECUTION_DISABLED/);
});

test("provider status never probes another vendor and create never changes the quoted provider", async () => {
  const source = await readFile(new URL("../src/routes/letsexchange.ts", import.meta.url), "utf8");
  const createAt = source.indexOf('router.post("/letsexchange/exchange"');
  const statusAt = source.indexOf('router.get("/letsexchange/status/:id"');
  assert.ok(createAt >= 0 && statusAt > createAt);
  const createHandler = source.slice(createAt, statusAt);
  const statusHandler = source.slice(statusAt);
  assert.match(createHandler, /const orderedVenues = \[bestVenue\]/);
  assert.doesNotMatch(createHandler, /VENUE_PRIORITY|fallbackVenue|trying next venue/);
  assert.match(statusHandler, /exact provider venue are required/);
  assert.match(statusHandler, /getSzTransactionStatus\(exchangeId\)/);
  assert.match(statusHandler, /canceled: "cancelled"/);
  assert.doesNotMatch(statusHandler, /Rescue: try all other venues|ALL_VENUES\.filter/);
});

test("frontend presents route-specific quote-only status and cannot continue from a quote", async () => {
  const panel = await readFile(new URL("../../bsv-dex/src/components/LetsExchangePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /executionReason\?: string/);
  assert.match(panel, /activeEstimate\?\.executionReady === true/);
  assert.match(panel, /Quote only — swap unavailable/);
  assert.match(panel, /Quotes are for comparison only/);
  assert.match(panel, /No other provider was checked/);
  assert.match(panel, /Cancelled by provider/);
  assert.match(panel, /Refunded/);
});
