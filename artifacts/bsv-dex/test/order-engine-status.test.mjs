import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/orderEngineStatus.ts", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });
const { getOrderEngineStatus } = exports;
const gates = ["matcherEnabled", "escrowEnabled", "mainnetRpcVerified", "escrowInterfaceVerified", "relayerGasReady"];
const safety = ["ethereumMainnet", "sameChainCounterparty", "activePricedPair", "verifiedEscrowInterface",
  "canonicalTokenContractsAndDecimals", "confirmedWalletLock", "signedLimitPriceProtection", "boundedOnchainFee", "makerRefundAndRecovery"];
function fixture() {
  return {
    symbol: "A8/ETH",
    spotPilot: { allowed: true, code: null, error: null },
    activation: Object.fromEntries(gates.map(key => [key, true])),
    pairIdentity: { state: "verified", canonicalNetwork: { chainId: 1 } },
    routes: { ethereumWalletOrderbook: {
      available: true, routeAvailable: true, pilotEligible: true, walletEligible: null,
      placeability: { state: "wallet_required", code: "PILOT_WALLET_REQUIRED", reason: "Connect allowlisted wallet.", orderSizeChecked: false },
      canPlaceLimit: false, walletCompatible: true, immediateLiquidity: false,
      checks: Object.fromEntries(safety.map(key => [key, true])),
    } },
  };
}

test("ready describes explicit route capability without inventing liquidity or fills", () => {
  const result = getOrderEngineStatus(fixture());
  assert.equal(result.status, "ready");
  assert.match(result.detail, /A8\/ETH/);
  assert.match(result.detail, /No immediate customer liquidity/);
  assert.match(result.detail, /allowlisted pilot wallet/);
  assert.match(result.detail, /Other pairs require their own checks/);
});
for (const key of gates) {
  test(`false ${key} reports disabled; a missing flag reports unknown`, () => {
    const data = fixture();
    data.activation[key] = false;
    assert.equal(getOrderEngineStatus(data).status, "disabled");
    delete data.activation[key];
    assert.equal(getOrderEngineStatus(data).status, "unknown");
  });
}
for (const key of safety) {
  test(`safety check ${key} fails closed`, () => {
    const data = fixture();
    data.routes.ethereumWalletOrderbook.checks[key] = false;
    assert.equal(getOrderEngineStatus(data).status, "disabled");
    delete data.routes.ethereumWalletOrderbook.checks[key];
    assert.equal(getOrderEngineStatus(data).status, "unknown");
  });
}
test("missing evidence, wrong symbol and malformed responses never imply readiness", () => {
  for (const data of [null, {}, { symbol: "A8/ETH" }, { ...fixture(), symbol: "BSV/USDT" }]) {
    assert.equal(getOrderEngineStatus(data).status, "unknown");
  }
});
test("wrong network, unverified identity or unavailable submission disables route", () => {
  for (const mutate of [
    data => { data.pairIdentity.canonicalNetwork.chainId = 8453; },
    data => { data.pairIdentity.state = "unresolved"; },
    data => { data.routes.ethereumWalletOrderbook.routeAvailable = false; },
    data => { data.routes.ethereumWalletOrderbook.pilotEligible = false; },
    data => { data.spotPilot.allowed = false; },
  ]) {
    const data = fixture(); mutate(data);
    assert.equal(getOrderEngineStatus(data).status, "disabled");
  }
});
test("resting orders are not a guaranteed fill", () => {
  const data = fixture();
  data.routes.ethereumWalletOrderbook.immediateLiquidity = true;
  assert.match(getOrderEngineStatus(data).detail, /fill is not guaranteed/);
});
test("status UI no longer depends on disabled synthetic bot and refreshes route checks", async () => {
  const page = await readFile(new URL("../src/pages/StatusPage.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /find\("liquidity-bot"\)/);
  assert.match(page, /order-engine\/status\?\$\{ORDER_ENGINE_STATUS_QUERY\}/);
  assert.match(page, /setTradingReadiness\(null\)/);
  assert.match(page, /\[statusRefreshKey\]/);
});

test("Cloudflare disabled config never inherits a ready Replit state", () => {
  const config = { backend: "cloudflare-orderbook", chainId: 1, available: false, supportedPairs: [] };
  const result = getOrderEngineStatus(config);
  assert.equal(result.status, "disabled");
  assert.match(result.detail, /Replit readiness does not enable/);
});
test("Cloudflare readiness is scoped to chain one and the configured pair", () => {
  const config = { backend: "cloudflare-orderbook", chainId: 1, available: true, supportedPairs: ["A8/ETH"] };
  assert.equal(getOrderEngineStatus(config).status, "ready");
  assert.match(getOrderEngineStatus(config).detail, /Liquidity and fills are not verified/);
  assert.equal(getOrderEngineStatus({ ...config, chainId: 8453 }).status, "unknown");
  assert.equal(getOrderEngineStatus({ ...config, supportedPairs: [] }).status, "disabled");
  assert.equal(getOrderEngineStatus({ ...config, blockers: [{ code: "mainnet_not_approved", message: "Not approved" }] }).status, "disabled");
  assert.equal(getOrderEngineStatus({ ...config, available: undefined }).status, "unknown");
});


test("public status does not require a wallet-specific canPlaceLimit", () => {
  const data = fixture();
  assert.equal(data.routes.ethereumWalletOrderbook.canPlaceLimit, false);
  assert.equal(getOrderEngineStatus(data).status, "ready");
  delete data.spotPilot;
  assert.equal(getOrderEngineStatus(data).status, "unknown");
});
