import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("provider execution handlers refuse before provider, DB or nonce work", async () => {
  const cases = [
    ["../src/routes/swap.ts", 'router.post("/swap/execute"', "leRequest(\"/v1/transaction\", \"POST\""],
    ["../src/routes/buy.ts", 'router.post("/buy/execute"', "leRequest(\"/v1/transaction\", \"POST\""],
    ["../src/routes/letsexchange.ts", 'router.post("/letsexchange/exchange"', "createCNExchange({"],
    ["../src/routes/externalSwap.ts", 'router.post("/external-swap/execute"', "leRequest(`/v1/transaction/${row.venue_tx_id}/status`"],
  ];
  for (const [path, route, laterWork] of cases) {
    const source = await read(path);
    const routeAt = source.indexOf(route);
    assert.ok(routeAt >= 0, path);
    const handler = source.slice(routeAt, routeAt + 700);
    assert.match(handler, /providerSwapExecutionDecision\(\)/, path);
    assert.match(handler, /res\.status\(503\)/, path);
    assert.match(handler, /orderCreated: (?:providerDecision|decision)\.orderCreated/, path);
    assert.ok(source.indexOf("providerSwapExecutionDecision()", routeAt) < source.indexOf(laterWork, routeAt), path);
  }
});

test("preview proxy returns disabled decision instead of forwarding execution", async () => {
  const proxy = await read("../../bsv-dex/functions/api/[[path]].ts");
  assert.match(proxy, /isProviderSwapExecutionRoute/);
  assert.match(proxy, /PROVIDER_SWAP_EXECUTION_DISABLED/);
  assert.match(proxy, /orderCreated: false/);
  assert.doesNotMatch(proxy, /isSwapExecutionRoute/);
  assert.match(proxy, /isSwapEstimateRoute \|\| isSwapRouteCheck/);
});

test("frontend provider execution is disabled while quotes/status remain", async () => {
  const [swap, panel, external] = await Promise.all([
    read("../../bsv-dex/src/pages/Swap.tsx"),
    read("../../bsv-dex/src/components/LetsExchangePanel.tsx"),
    read("../../bsv-dex/src/hooks/useExternalSwap.ts"),
  ]);
  assert.match(swap, /Provider execution disabled — quotes only/);
  assert.match(swap, /const providerExecutionDisabled = true as boolean/);
  assert.match(swap, /const canBuy\s+= !providerExecutionDisabled/);
  assert.match(panel, /Provider execution disabled — estimates only/);
  assert.match(panel, /existing-order status remain available/);
  assert.match(external, /PROVIDER_SWAP_EXECUTION_DISABLED/);
});
