import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import express from "express";
import * as viem from "viem";

async function load(path, deps = {}) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, URL, AbortSignal, Date, Error, process: { env: {} },
    require(name) {
      if (!(name in deps)) throw Error(`Unexpected import ${name}`);
      return deps[name];
    },
    fetch() { throw Error("Live network calls forbidden in routing tests"); },
  });
  return exports;
}

const safety = await load("../src/lib/routeQuoteSafety.ts");
const lifiChainIdentity = await load("../src/lib/lifiChainIdentity.ts");
const { atomicAmount, decimalAmountToAtomic, exactChainId, slippageBasisPoints, validateEvmQuoteTerms } = safety;
const sender = `0x${"12".repeat(20)}`;
const recipient = `0x${"34".repeat(20)}`;
const token = `0x${"56".repeat(20)}`;
const zero = `0x${"00".repeat(20)}`;
const expected = {
  from: { chainId: 1, address: zero, decimals: 18 },
  to: { chainId: 8453, address: token, decimals: 6 },
  amountAtomic: "1000000000000000001", sender, recipient, slippageBps: 50,
};
const quote = () => ({
  action: {
    fromToken: { ...expected.from }, toToken: { ...expected.to },
    fromAddress: sender, toAddress: recipient, fromAmount: expected.amountAtomic,
  },
  estimate: { fromAmount: expected.amountAtomic, toAmount: "1000000", toAmountMin: "995000" },
  transactionRequest: { chainId: 1, from: sender, to: token, data: "0x12345678", value: expected.amountAtomic },
});

test("exact amounts retain single wei precision beyond Number.MAX_SAFE_INTEGER", () => {
  assert.equal(decimalAmountToAtomic("1.000000000000000001", 18), expected.amountAtomic);
  assert.equal(decimalAmountToAtomic("9007199254740993.123456", 6), "9007199254740993123456");
  assert.equal(decimalAmountToAtomic("375.07591459", 8), "37507591459");
});

test("malformed, overprecision, overflow and unbounded amounts fail closed", () => {
  for (const value of ["1e18", "1x", "-1", "0", "NaN", " 1", "+1", "01", "0.0000001"]) {
    assert.throws(() => decimalAmountToAtomic(value, 6));
  }
  for (const value of [1, null, "", "0", "1.2", "1e3", (2n ** 256n).toString(), "9".repeat(10000)]) {
    assert.throws(() => atomicAmount(value));
  }
});

test("chain and slippage identity never use permissive parsing or defaults", () => {
  for (const value of [null, "1", 0, -1, 1.5, Infinity]) assert.throws(() => exactChainId(value));
  for (const value of [-1, 501, 0.5, "50", NaN]) assert.throws(() => slippageBasisPoints(value));
  assert.equal(exactChainId(8453), 8453);
  assert.equal(slippageBasisPoints(0), 0);
});

test("MOCK: exact sender/recipient, assets, chains and slippage-bound quote terms pass", () => {
  assert.doesNotThrow(() => validateEvmQuoteTerms(quote(), expected));
});

const corruptions = {
  "wrong source chain": q => { q.action.fromToken.chainId = 56; },
  "wrong destination chain": q => { q.action.toToken.chainId = 1; },
  "wrong token": q => { q.action.toToken.address = sender; },
  "wrong decimals": q => { q.action.toToken.decimals = 18; },
  "wrong sender": q => { q.action.fromAddress = recipient; },
  "wrong recipient": q => { q.action.toAddress = sender; },
  "changed action amount": q => { q.action.fromAmount = "1000000000000000000"; },
  "changed estimate amount": q => { q.estimate.fromAmount = "1"; },
  "missing minimum": q => { delete q.estimate.toAmountMin; },
  "slippage breach": q => { q.estimate.toAmountMin = "994999"; },
  "impossible minimum": q => { q.estimate.toAmountMin = "1000001"; },
  "empty output": q => { q.estimate.toAmount = "0"; },
  "wrong transaction chain": q => { q.transactionRequest.chainId = 56; },
  "missing transaction chain": q => { delete q.transactionRequest.chainId; },
  "wrong transaction sender": q => { q.transactionRequest.from = recipient; },
  "invalid calldata": q => { q.transactionRequest.data = "0x"; },
  "missing native funding": q => { q.transactionRequest.value = "1"; },
  "unauthorized additional native spend": q => { q.transactionRequest.value = "1000000000000000002"; },
  "invalid transaction value": q => { q.transactionRequest.value = "-1"; },
  "zero router": q => { q.transactionRequest.to = zero; },
};
for (const [name, corrupt] of Object.entries(corruptions)) {
  test(`MOCK: provider quote rejects ${name}`, () => {
    const q = quote(); corrupt(q);
    assert.throws(() => validateEvmQuoteTerms(q, expected));
  });
}

const catalogModule = await load("../src/lib/pairRouteCatalog.ts", {
  "./universalLiquidity.js": { CANONICAL_ASSETS: [] },
  "./tokenRegistry.js": { TOKEN_REGISTRY: {}, NATIVE_SYMBOLS: {} },
});
test("catalog keeps same-symbol tokens on distinct chains and excludes conflicting decimals", () => {
  const canonical = [{
    id: `eip155:1/erc20:${token}`, chainRef: "eip155:1", symbol: "USDC",
    name: "USDC", decimals: 6, displayNetwork: "Ethereum", legacyNetworkAliases: [], providerIds: {},
  }];
  const rows = catalogModule.mergeRouteAssets(canonical, {
    1: { USDC: { address: token, decimals: 18 } },
    8453: { USDC: { address: token, decimals: 6 } },
  }, { 1: "ETH", 8453: "ETH" });
  assert.equal(rows.some(r => r.id === canonical[0].id), false);
  assert.ok(rows.some(r => r.id === `eip155:8453/erc20:${token}`));
  assert.ok(rows.every(r => r.identityStatus === "configured" && !r.settlementVerified));
  assert.equal(catalogModule.sameRouteAsset(
    { ...canonical[0], chainRef: "eip155:8453", tokenAddress: token },
    { symbol: "USDC", address: token, decimals: 6 },
  ), false);
});

test("MOCK: LI.FI explicit unsupported chain does not fall back to primary token", async () => {
  const lifi = await load("../src/lib/lifi.ts", {
    "./logger.js": { logger: { warn() {}, debug() {} } },
    "./boundedMap.js": { BoundedMap: class extends Map { constructor() { super(); } } },
    "./routeQuoteSafety.js": safety,
    "./lifiChainIdentity.js": lifiChainIdentity,
  });
  assert.equal(lifi.resolveLifiToken("USDC", "unknown-chain"), null);
  assert.equal(await lifi.getLifiQuote({
    fromSymbol: "ETH", toSymbol: "USDC", fromAmount: "1",
    fromChain: "eth", toChain: "eth", fromAddress: "",
  }), null);
});

test("MOCK HTTP: route discovery preserves exact identities and never executes or reserves funds", async () => {
  const from = { id: "eip155:1/slip44:60", chainRef: "eip155:1", symbol: "ETH", decimals: 18 };
  const to = { id: `eip155:1/erc20:${token}`, chainRef: "eip155:1", symbol: "A8", decimals: 18, tokenAddress: token };
  const remote = { ...to, id: `eip155:56/erc20:${token}`, chainRef: "eip155:56" };
  const marketAsset = { ...to, id: "eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    tokenAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: 6 };
  let ready = true;
  let ammAvailable = false;
  let orderbookUnavailable = false;
  const policy = await load("../src/lib/tradingReadinessPolicy.ts");
  const api = await load("../src/routes/pairRoutes.ts", {
    express,
    "express-rate-limit": () => (_req, _res, next) => next(),
    "../lib/pairRouteCatalog.js": {
      getRouteCatalog: () => [from, to, remote, marketAsset], sameRouteAsset: catalogModule.sameRouteAsset,
    },
    "../lib/routeQuoteSafety.js": safety,
    "../lib/universalLiquidity.js": {
      atomicToDecimal: () => "1",
      getProviderQuoteDepth: async () => { throw Error("Provider unavailable"); },
    },
    "../lib/evmOrderbookEscrow.js": {
      getDeployedOrderbookEscrowConfig: async () => ({ available: true, feeBps: 10 }),
      getEvmOrderbookEscrowConfig: async () => ({ available: ready }),
      verifyEthereumMainnetRpc: async () => true,
      getVerifiedEthereumOrderbookAsset: async symbol => ({
        symbol, address: symbol === "ETH" ? null : token, decimals: 18,
      }),
    },
    "../lib/publicRpc.js": {
      // RPC-09: discovery reads use the public-pool client, never the
      // settlement client; the stub proves the route constructs it.
      createPublicEvmReadClient: () => ({ publicPool: true }),
    },
    "../lib/ethereumOrderbookMarkets.js": { getActiveEthereumOrderbookPairs: async () => {
      if (orderbookUnavailable) throw Error("MOCK orderbook DB unavailable");
      return ["A8/ETH"];
    } },
    "../lib/tradingReadinessPolicy.js": policy,
    "../lib/lifi.js": {
      LIFI_CHAINS: {}, resolveLifiToken: () => null,
      getLifiQuote: () => { throw Error("Unexpected provider request"); },
    },
    "../lib/verifiedAmmRoute.js": {
      quoteNativeEthereumAmm: async (_client, args) => {
        if (!ammAvailable || args.to.symbol !== "USDC") throw Error("No approved AMM pool in this fixture");
        return { adapter: "ethereum-v2-native", executionReady: true, fromAmountAtomic: args.amountInAtomic,
          toAmountAtomic: "3000000", toAmountMinAtomic: "2985000" };
      },
    },
  });
  const app = express(); app.use(express.json(), api.default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const input = {
    fromAssetId: from.id, toAssetId: to.id, amountInAtomic: expected.amountAtomic,
    walletAddress: sender, walletChainId: 1, includeProviderSamples: true,
  };
  async function request(body) {
    const r = await fetch(`${endpoint}/trading/routes`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  try {
    const catalog = await fetch(`${endpoint}/trading/routes/assets`);
    assert.equal(catalog.headers.get("cache-control"), "no-store");
    assert.equal((await catalog.json()).assets.length, 4);
    const available = await request(input);
    assert.equal(available.status, 200);
    assert.equal(available.body.amountInAtomic, expected.amountAtomic);
    assert.equal(available.body.transactionSent, false);
    assert.equal(available.body.orderCreated, false);
    assert.deepEqual(available.body.eligibleRouteIds, ["ethereum-orderbook"]);
    const orderbook = available.body.routes.find(r => r.id === "ethereum-orderbook");
    assert.equal(orderbook.href, "/trade/A8-ETH");
    assert.equal(orderbook.immediateFillVerified, false);
    assert.equal(available.body.routes.find(r => r.id === "provider-comparison").eligible, false);
    for (const walletChainId of [56, null]) {
      const result = await request({ ...input, walletChainId });
      assert.deepEqual(result.body.eligibleRouteIds, []);
    }
    ready = false;
    assert.deepEqual((await request(input)).body.eligibleRouteIds, []);
    ready = true;
    assert.deepEqual((await request({ ...input, toAssetId: remote.id })).body.eligibleRouteIds, []);
    assert.deepEqual((await request({ ...input, walletAddress: null })).body.eligibleRouteIds, []);
    for (const change of [
      { fromAssetId: "ETH" }, { toAssetId: from.id }, { amountInAtomic: "1e18" },
      { amountInAtomic: 1 }, { walletChainId: "1" }, { slippageBps: -1 },
    ]) assert.equal((await request({ ...input, ...change })).status, 400);
    ammAvailable = true;
    orderbookUnavailable = true;
    const market = await request({ ...input, toAssetId: marketAsset.id });
    assert.deepEqual(market.body.eligibleRouteIds, ["same-chain-amm"]);
    assert.equal(market.body.routes.find(route => route.id === "same-chain-amm").quote.fromAmountAtomic, expected.amountAtomic);
    assert.equal(market.body.transactionSent, false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

const amm = await load("../src/lib/verifiedAmmRoute.ts", { viem, "./routeQuoteSafety.js": safety });
const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const factory = "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f";
const ammArgs = {
  from: { id: "eip155:1/slip44:60", chainRef: "eip155:1" },
  to: { id: `eip155:1/erc20:${usdc}`, chainRef: "eip155:1", tokenAddress: usdc, decimals: 6 },
  amountInAtomic: "1000000000000000001", recipient: sender, slippageBps: 50,
};
function ammClient(overrides = {}) {
  const reads = {
    factory, WETH: weth, decimals: 6, getPair: token,
    token0: weth, token1: usdc, getReserves: [100000000000000000000n, 300000000000n, 1],
    getAmountsOut: [BigInt(ammArgs.amountInAtomic), 3000000001n],
    ...overrides,
  };
  return {
    getChainId: async () => overrides.chainId ?? 1,
    getBytecode: async () => "0x6000",
    getBlock: async () => ({ number: 100n, timestamp: BigInt(Math.floor(Date.now() / 1000) + (overrides.blockOffset ?? 0)) }),
    readContract: async request => {
      if (!(request.functionName in reads)) throw Error(`Unexpected AMM read ${request.functionName}`);
      return reads[request.functionName];
    },
  };
}
test("MOCK AMM: live-shaped exact pool quote encodes a recipient-bound, expiring native-input swap", async () => {
  const q = await amm.quoteNativeEthereumAmm(ammClient(), ammArgs);
  assert.equal(q.fromAmountAtomic, ammArgs.amountInAtomic);
  assert.equal(q.toAmountMinAtomic, "2985000001");
  const decoded = viem.decodeFunctionData({
    abi: viem.parseAbi(["function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]),
    data: q.data,
  });
  assert.equal(decoded.functionName, "swapExactETHForTokens");
  assert.equal(decoded.args[0], BigInt(q.toAmountMinAtomic));
  assert.equal(decoded.args[2].toLowerCase(), sender);
  assert.equal(decoded.args[3], BigInt(q.deadline));
});
for (const [name, changes] of Object.entries({
  "wrong RPC chain": { chainId: 56 },
  "wrong router factory": { factory: sender },
  "wrong wrapped asset": { WETH: sender },
  "wrong decimals": { decimals: 18 },
  "missing pool": { getPair: zero },
  "wrong pool asset": { token1: sender },
  "empty reserves": { getReserves: [0n, 1n, 1] },
  "changed input": { getAmountsOut: [1n, 3000000000n] },
  "zero quoted output": { getAmountsOut: [BigInt(ammArgs.amountInAtomic), 0n] },
  "stale block": { blockOffset: -1000 },
})) {
  test(`MOCK AMM: rejects ${name}`, async () => {
    await assert.rejects(amm.quoteNativeEthereumAmm(ammClient(changes), ammArgs));
  });
}
test("MOCK AMM: unapproved token behavior and cross-chain output remain blocked", async () => {
  for (const to of [
    { ...ammArgs.to, tokenAddress: token },
    { ...ammArgs.to, chainRef: "eip155:8453" },
  ]) await assert.rejects(amm.quoteNativeEthereumAmm(ammClient(), { ...ammArgs, to }));
});
