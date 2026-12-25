import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";

const policySource = await readFile(
  new URL("../src/lib/tradingReadinessPolicy.ts", import.meta.url),
  "utf8",
);
const transformed = await transform(policySource, { loader: "ts", format: "esm" });
const policy = await import(
  `data:text/javascript;base64,${Buffer.from(transformed.code).toString("base64")}`
);
const matchingSource = await readFile(
  new URL("../src/lib/evmOrderMatching.ts", import.meta.url),
  "utf8",
);
const transformedMatching = await transform(matchingSource, { loader: "ts", format: "esm" });
const matching = await import(
  `data:text/javascript;base64,${Buffer.from(transformedMatching.code).toString("base64")}`
);
const readinessRoute = await readFile(
  new URL("../src/routes/tradingReadiness.ts", import.meta.url),
  "utf8",
);
const ordersRoute = await readFile(
  new URL("../src/routes/orders.ts", import.meta.url),
  "utf8",
);
const orderbookRoute = await readFile(
  new URL("../src/routes/markets.ts", import.meta.url),
  "utf8",
);
const externalDepthRoute = await readFile(
  new URL("../src/routes/externalDepth.ts", import.meta.url),
  "utf8",
);
const escrowRoute = await readFile(
  new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url),
  "utf8",
);
const virtualAmmRoute = await readFile(
  new URL("../src/routes/virtualAmm.ts", import.meta.url),
  "utf8",
);
const genesisPage = await readFile(
  new URL("../../bsv-dex/src/pages/GenesisLiquidity.tsx", import.meta.url),
  "utf8",
);
const liquidityBot = await readFile(
  new URL("../src/lib/liquidityBot.ts", import.meta.url),
  "utf8",
);
const orderMatchingRoute = await readFile(
  new URL("../src/routes/orders.ts", import.meta.url),
  "utf8",
);
const tradeRoute = await readFile(
  new URL("../src/routes/trade.ts", import.meta.url),
  "utf8",
);
const swapRoute = await readFile(
  new URL("../src/routes/swap.ts", import.meta.url),
  "utf8",
);
const buyRoute = await readFile(
  new URL("../src/routes/buy.ts", import.meta.url),
  "utf8",
);
const sorRoute = await readFile(
  new URL("../src/routes/sor.ts", import.meta.url),
  "utf8",
);
const mobileTrade = await readFile(
  new URL("../../bsv-dex/src/pages/mobile/MobileTrade.tsx", import.meta.url),
  "utf8",
);
const spotPage = await readFile(
  new URL("../../bsv-dex/src/pages/Spot.tsx", import.meta.url),
  "utf8",
);

const fullyVerifiedSameChainEvidence = {
  walletChainId: 1,
  counterpartyChainId: 1,
  activePricedPair: true,
  ethereumRpcVerified: true,
  escrowInterfaceVerified: true,
  canonicalAssetsVerified: true,
  confirmedWalletLockSupported: true,
  signedLimitProtectionSupported: true,
  feeReadAndBounded: true,
  makerRefundRecoverySupported: true,
};

test("mock-only same-chain Ethereum route requires every readiness check", () => {
  const result = policy.evaluateEthereumOrderbookReadiness(fullyVerifiedSameChainEvidence);
  assert.equal(result.available, true);
  assert.equal(result.walletCompatible, true);
  assert.equal(result.state, "ready");
  assert.ok(Object.values(result.checks).every(Boolean));
});

test("mock-only cross-chain EVM route is denied even when other evidence passes", () => {
  const result = policy.evaluateEthereumOrderbookReadiness({
    ...fullyVerifiedSameChainEvidence,
    walletChainId: 56,
    counterpartyChainId: 56,
  });
  assert.equal(result.available, false);
  assert.equal(result.walletCompatible, false);
  assert.match(result.reason, /same verified chain|Ethereum mainnet/i);
});

test("unknown wallet chain cannot be described as ready to place", () => {
  const result = policy.evaluateEthereumOrderbookReadiness({
    ...fullyVerifiedSameChainEvidence,
    walletChainId: null,
  });
  assert.equal(result.available, true);
  assert.equal(result.walletCompatible, false);
  assert.match(result.reason, /connect and verify a wallet on Ethereum mainnet/i);
});

test("mock-only matcher accepts a same-chain EVM counter-order and rejects cross-chain orders", () => {
  const candidate = {
    walletAddress: "0x1111111111111111111111111111111111111111",
    networkType: "evm",
    fundingRef: "evm-sig:sample",
    chainId: 1,
  };
  assert.equal(
    matching.isSameChainExternalEvmCounterOrder(candidate, 1, "BOT_LIQUIDITY_ENGINE"),
    true,
  );
  assert.equal(
    matching.isSameChainExternalEvmCounterOrder({ ...candidate, chainId: 56 }, 1, "BOT_LIQUIDITY_ENGINE"),
    false,
  );
  assert.equal(
    matching.isSameChainExternalEvmCounterOrder({ ...candidate, fundingRef: "ledger:sample" }, 1, "BOT_LIQUIDITY_ENGINE"),
    false,
  );
});

test("mock-only disabled checks fail closed and report a specific reason", () => {
  const result = policy.evaluateEthereumOrderbookReadiness({
    ...fullyVerifiedSameChainEvidence,
    canonicalAssetsVerified: false,
  });
  assert.equal(result.available, false);
  assert.match(result.reason, /canonical Ethereum token contracts/i);
});

test("pair identity is verified only from exact live Ethereum asset identities", () => {
  const verified = policy.resolvePairNetworkIdentity({
    marketExists: true,
    expectedAssets: ["A8", "ETH"],
    verifiedEthereumAssets: [
      { symbol: "A8", address: "0x1111111111111111111111111111111111111111", decimals: 18 },
      { symbol: "ETH", address: null, decimals: 18 },
    ],
  });
  assert.equal(verified.state, "verified");
  assert.deepEqual(verified.canonicalNetwork, { family: "evm", chainId: 1, name: "Ethereum" });

  const ambiguous = policy.resolvePairNetworkIdentity({
    marketExists: true,
    expectedAssets: ["BSV", "USDT"],
    verifiedEthereumAssets: [],
  });
  assert.equal(ambiguous.state, "unresolved");
  assert.equal(ambiguous.canonicalNetwork, null);
  assert.match(ambiguous.reason, /ticker alone does not identify a network/i);

  const missing = policy.resolvePairNetworkIdentity({
    marketExists: false,
    expectedAssets: ["UNKNOWN", "USDT"],
    verifiedEthereumAssets: [],
  });
  assert.equal(missing.state, "not_listed");
});

test("successful empty orderbook query differs from an ingestion failure", () => {
  assert.equal(policy.classifyOrderbookObservation({ querySucceeded: true, eligibleOrderCount: 0 }), "empty");
  assert.equal(policy.classifyOrderbookObservation({ querySucceeded: false, eligibleOrderCount: 0 }), "unavailable");
  assert.equal(policy.classifyOrderbookObservation({ querySucceeded: true, eligibleOrderCount: 2 }), "resting_orders");
});

test("readiness route never upgrades provider quotes or configured HTLC addresses into orderbook support", () => {
  assert.match(readinessRoute, /configurationAloneEnablesTrading: false/);
  assert.match(readinessRoute, /orderbookLiquidity: false/);
  assert.match(readinessRoute, /Cross-chain orderbook fills are not enabled/);
  assert.match(readinessRoute, /External BSV orders do not yet pass a spendable UTXO/);
  assert.match(ordersRoute, /isSameChainExternalEvmCounterOrder/);
  assert.match(readinessRoute, /onchainAmm: \{/);
  assert.match(readinessRoute, /internalLedgerAmm: \{/);
  assert.match(readinessRoute, /simulationAvailable: true/);
  assert.match(readinessRoute, /liveTradingAvailable: false/);
  assert.match(readinessRoute, /simulationOnly: true/);
  assert.match(readinessRoute, /executable: false/);
  assert.match(readinessRoute, /walletToWalletOrderbook/);
  assert.match(readinessRoute, /canPlaceLimit: canPlaceEthereumLimit/);
  assert.match(readinessRoute, /pilotReadinessEligibility/);
  assert.match(readinessRoute, /walletAddress must be a valid EVM address/);
  assert.match(readinessRoute, /routeAvailable/);
  assert.match(readinessRoute, /pilotEligible:/);
  assert.match(readinessRoute, /walletEligible:/);
  assert.match(readinessRoute, /orderSizeChecked: false/);
  assert.match(readinessRoute, /placeability\.state === "eligible"/);
  assert.match(readinessRoute, /state: "execution-disabled"/);
  assert.match(readinessRoute, /pairIdentity,/);
  for (const networkId of ["bsv", "btc", "bch", "ltc", "doge", "sol", "tron", "xrp", "ton", "near", "sui", "apt", "ada", "xlm", "atom", "dot", "algo", "xmr"]) {
    assert.match(readinessRoute, new RegExp(`id: "${networkId}"`));
  }
});

test("visible orderbook remains sourced only from verified open orders", () => {
  assert.match(orderbookRoute, /Only verified, escrow-backed open orders/);
  assert.match(orderbookRoute, /gt\(ordersTable\.expiry/);
  assert.match(orderbookRoute, /res\.status\(503\)\.json\(\{ error: "Order book temporarily unavailable" \}\)/);
  assert.equal((orderbookRoute.match(/syntheticOrderBook\(/g) ?? []).length, 1);
  assert.match(orderbookRoute, /ne\(ordersTable\.walletAddress, BOT_ADDRESS\)/);
  assert.match(readinessRoute, /ne\(ordersTable\.walletAddress, BOT_ADDRESS\)/);
  assert.match(liquidityBot, /Synthetic liquidity bot disabled/);
  const startFn = liquidityBot.match(/export function startLiquidityBot\(\): void \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(startFn, "liquidity bot start function exists");
  assert.doesNotMatch(startFn, /guardedInterval|seedMarketsIfNeeded|runCycle\(/);
  assert.match(orderMatchingRoute, /ne\(ordersTable\.walletAddress, BOT_ADDRESS\)/);
  assert.match(tradeRoute, /router\.post\("\/trade\/wallet\/quote", \(_req, res\) => \{\s*res\.status\(503\)/);
  assert.match(tradeRoute, /router\.post\("\/trade\/wallet", \(_req, res\) => \{\s*res\.status\(503\)/);
  assert.match(tradeRoute, /router\.post\("\/trade\/exchange", internalLiquidityUnavailable\)/);
  assert.match(swapRoute, /router\.post\("\/swap\/quote", \(_req, res\) => \{\s*res\.status\(503\)/);
  assert.match(swapRoute, /router\.post\("\/swap", \(_req, res\) => \{\s*res\.status\(503\)/);
  // Exactly one registration each: a shadowed second handler must not exist
  // behind the 503 stub (re-audit 13 N2).
  assert.equal((swapRoute.match(/router\.post\("\/swap\/quote"/g) ?? []).length, 1);
  assert.equal((swapRoute.match(/router\.post\("\/swap",/g) ?? []).length, 1);
  assert.doesNotMatch(swapRoute, /settleSwap/);
  assert.match(swapRoute, /isUnverifiedInternalSwapSource\(source\)/);
  assert.match(swapRoute, /chosenVenue === "simpleswap" \|\| chosenVenue === "swapzone"/);
  assert.match(swapRoute, /providerQuoteRequired: true/);
  assert.match(buyRoute, /code: "UNVERIFIED_INTERNAL_LIQUIDITY"/);
  assert.match(sorRoute, /router\.use\("\/sor",/);
  assert.match(externalDepthRoute, /display-only, NOT executable/);
  assert.match(readinessRoute, /verified-open-orders-only/);
});

test("public Ethereum readiness reports only safe activation booleans", () => {
  assert.match(readinessRoute, /activation:\s*\{/);
  for (const field of [
    "matcherEnabled",
    "escrowEnabled",
    "relayerGasReady",
    "mainnetRpcVerified",
    "escrowInterfaceVerified",
  ]) {
    assert.match(readinessRoute, new RegExp(`${field}\\s*[:,]`));
  }
  assert.doesNotMatch(readinessRoute, /privateKey|signerAddress|relayerBalance/);
});

test("Ethereum pair eligibility checks live chain identity, token code, and decimals", () => {
  assert.match(escrowRoute, /verifyEthereumMainnetRpc/);
  assert.match(escrowRoute, /getBytecode\(\{ address \}\)/);
  assert.match(escrowRoute, /Number\(decimals\) === token\.decimals/);
  assert.match(escrowRoute, /functionName: "settledFills"/);
  assert.match(escrowRoute, /hasRequiredOrderbookWriteFunctions/);
  assert.match(escrowRoute, /"cancel\(bytes32\)"/);
  assert.match(escrowRoute, /"settle\(bytes32,bytes32,bytes32,uint256,uint256\)"/);
  assert.match(virtualAmmRoute, /virtual depth target/);
  assert.match(genesisPage, /Simulated trading only — no real assets are transferred/);
});

test("desktop and mobile trade screens display route readiness", () => {
  assert.match(spotPage, /<TradingRouteReadiness/);
  assert.match(mobileTrade, /<TradingRouteReadiness/);
  assert.match(mobileTrade, /No verified wallet-orderbook escrow settlement and refund\/recovery path/);
  assert.match(policySource, /A ticker alone does not identify a network/);
  assert.match(mobileTrade, /walletAddress=\{address\}/);
  assert.match(spotPage, /walletAddress=\{address\}/);
  assert.match(spotPage, /walletChainId=\{network === "evm" \? walletChainId : null\}/);
  assert.match(spotPage, /Trade uses only actual customer orders on verified settlement routes/);
  assert.doesNotMatch(spotPage, /place first order/);
});

test("public readiness exposes a safe relayer reason without key material", () => {
  assert.match(readinessRoute, /const escrowReason = escrowConfig\.available/);
  assert.match(readinessRoute, /relayerReason: escrowReason/);
  assert.match(readinessRoute, /escrowConfig\.reason/);
  assert.doesNotMatch(readinessRoute, /privateKey|RELAYER_KEY/);
});
