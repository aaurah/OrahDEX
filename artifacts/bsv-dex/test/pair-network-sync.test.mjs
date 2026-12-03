import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/pairNetwork.ts", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports, Error });
const { resolvePairNetwork, describeUnavailablePairRoute, resolveSourceNetwork, pairNetworkAttemptKey, parseProviderChainId, isVerifiedPairSupported, verifyWalletSession, createWalletOperationGuard } = exports;

const address = `0x${"a".repeat(40)}`;
const other = `0x${"b".repeat(40)}`;
const metadata = { available: true, chainId: 1, address, supportedPairs: ["A8/ETH"] };

test("network identity comes from an explicit verified pair, never a ticker or wallet default", () => {
  assert.equal(resolvePairNetwork("a8/eth", metadata).chainId, 1);
  for (const pair of ["BTC/ETH", "USDT/USDC", "BNB/USDT", "A8/ETH-PERP", "A8", "ETH/A8"]) {
    assert.equal(resolvePairNetwork(pair, metadata), null);
  }
  for (const value of [null, {}, { ...metadata, available: false }, { ...metadata, available: "true" },
    { ...metadata, chainId: "1" }, { ...metadata, chainId: -1 }, { ...metadata, chainId: 1.5 },
    { ...metadata, address: `0x${"0".repeat(40)}` }, { ...metadata, supportedPairs: undefined }]) {
    assert.equal(resolvePairNetwork("A8/ETH", value), null);
  }
});

test("verified EVM routes require an explicit exact supported-pair entry", () => {
  assert.equal(isVerifiedPairSupported(["A8/ETH"], "a8/eth"), true);
  assert.equal(isVerifiedPairSupported([" A8/ETH "], "a8/eth"), true);
  for (const pairs of [undefined, null, {}, [], ["A8/BNB"], ["A8/ETH-PERP"], [1, "A8/BNB"]]) {
    assert.equal(isVerifiedPairSupported(pairs, "A8/ETH"), false);
  }
});

test("disabled Ethereum readiness is distinguished from an unregistered pair", () => {
  const status = describeUnavailablePairRoute({ available: false, chainId: 1, supportedPairs: [] });
  assert.equal(status.label, "Ethereum route unavailable");
  assert.match(status.message, /server-side route enablement or escrow relayer readiness/i);
  assert.match(status.message, /trading remains blocked/);
  assert.equal(describeUnavailablePairRoute({ available: true, chainId: 1 }), null);
  assert.equal(describeUnavailablePairRoute({ available: false, chainId: 56 }), null);
});

test("Exchange uses the exact canonical EVM source chain, independently of destination", () => {
  for (const chain of [1, 56, 137, 8453, 42161]) {
    assert.equal(resolveSourceNetwork({
      id: `eip155:${chain}/erc20:${address}`, chainRef: `eip155:${chain}`,
    }).chainId, chain);
  }
  for (const asset of [null, { id: "ETH" }, { id: "eip155:1/slip44:60", chainRef: "eip155:56" },
    { id: "solana:mainnet/slip44:501", chainRef: "solana:mainnet" },
    { id: "eip155:1/erc20:0x1234", chainRef: "eip155:1" },
    { id: "eip155:1/slip44:60", chainRef: "eip155:1.5" }]) {
    assert.equal(resolveSourceNetwork(asset), null);
  }
  assert.equal(resolveSourceNetwork({ id: "eip155:1/slip44:60", chainRef: "eip155:1" }).chainId, 1);
});
function fixture(options = {}) {
  let chain = options.chain ?? "0x1";
  let connection = { address, isConnected: true, connectorId: "selected-wallet" };
  const methods = [];
  const args = {
    address,
    connection: () => connection,
    provider: async () => ({
      request: async ({ method }) => {
        methods.push(method);
        if (method === "eth_chainId") return chain;
        if (method === "eth_accounts") return options.accounts ?? [address];
        throw Error("Unexpected provider capability");
      },
    }),
    current: () => options.current !== false,
  };
  return { args, methods, setConnection: value => { connection = value; }, setChain: value => { chain = value; } };
}

test("a matching linked wallet session is verified with read-only provider calls", async () => {
  const mock = fixture();
  assert.equal(await verifyWalletSession(mock.args), 1);
  assert.deepEqual(mock.methods, ["eth_chainId", "eth_accounts"]);
});

test("a manual wallet chain change re-verifies the current pair without guessing its network", () => {
  const selection = "orderbook:account:a8/eth:1";
  const onPolygon = pairNetworkAttemptKey(selection, 137);
  const onEthereum = pairNetworkAttemptKey(selection, 1);
  assert.notEqual(onPolygon, onEthereum);
  assert.equal(pairNetworkAttemptKey(selection, 137), onPolygon);
});

test("EIP-1193 chain notifications are parsed exactly and reject malformed values", () => {
  assert.equal(parseProviderChainId("0x1"), 1);
  assert.equal(parseProviderChainId("0x89"), 137);
  for (const value of ["1", "0x0", "0x-1", "", null, 1, "ethereum"]) {
    assert.equal(parseProviderChainId(value), null);
  }
});

test("a wallet on a different chain is reported without a switch request", async () => {
  const mock = fixture({ chain: "0x38" });
  assert.equal(await verifyWalletSession(mock.args), 56);
  assert.deepEqual(mock.methods, ["eth_chainId", "eth_accounts"]);
});

test("disconnected, stale-pair, wrong active account or unavailable account proof is rejected", async () => {
  for (const option of [{ current: false }, { accounts: [other] }, { disconnected: true }, { wrongAccount: true }]) {
    const mock = fixture(option);
    if (option.disconnected) mock.setConnection({ address, isConnected: false, connectorId: "selected-wallet" });
    if (option.wrongAccount) mock.setConnection({ address: other, isConnected: true, connectorId: "selected-wallet" });
    await assert.rejects(verifyWalletSession(mock.args));
  }
});

test("a pair change during the wallet check cannot verify the old selection", async () => {
  const mock = fixture();
  let current = true;
  mock.args.current = () => current;
  mock.args.provider = async () => ({
    request: async ({ method }) => {
      mock.methods.push(method);
      current = false;
      return method === "eth_chainId" ? "0x1" : [address];
    },
  });
  await assert.rejects(verifyWalletSession(mock.args), /selection changed/);
});

test("MOCK: signing guards remain active until their original operations explicitly finish", () => {
  const counts = [];
  const guard = createWalletOperationGuard(count => counts.push(count));
  const first = Symbol();
  const second = Symbol();
  guard.update(first, true);
  guard.update(first, true);
  guard.update(second, true);
  guard.update(first, false);
  assert.equal(guard.busy, true);
  guard.update(second, false);
  assert.equal(guard.busy, false);
  assert.deepEqual(counts, [1, 1, 2, 1, 0]);
});

test("desktop, mobile and WebView use the same guarded flow without changing authentication", async () => {
  const read = path => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
  const [hook, desktop, form, mobile, banner, exchange, app, escrow] = await Promise.all([
    read("hooks/usePairNetworkSync.ts"), read("pages/Spot.tsx"),
    read("components/trading/OrderForm.tsx"), read("pages/mobile/MobileTrade.tsx"),
    read("components/trading/PairNetworkStatus.tsx"),
    read("pages/Exchange.tsx"),
    read("App.tsx"),
    read("lib/escrow.ts"),
  ]);
  assert.equal((desktop.match(/networkBlocked=\{pairNetwork.blocked && !pairNetwork.routeUnavailable\}/g) ?? []).length, 2);
  assert.match(form, /if \(networkBlocked\)/);
  assert.match(form, /!networkBlocked &&/);
  assert.match(mobile, /if \(walletSessionBlocksOrder\)/);
  assert.match(mobile, /const walletSessionBlocksOrder = pairNetwork\.blocked && !pairNetwork\.routeUnavailable/);
  assert.equal((mobile.match(/disabled=\{isSubmitting \|\| walletSessionBlocksOrder \|\| \(showOrderForm && amtNum > 0 && \(externalWalletOrderbookUnavailable \|\| pairNetwork\.blocked\)\)\}/g) ?? []).length, 2);
  assert.match(mobile, /disabled=\{!amount \|\| amtNum <= 0 \|\| isSubmitting \|\| aboveLeMax \|\| externalWalletOrderbookUnavailable \|\| pairNetwork\.blocked\}/);
  assert.match(mobile, /data-testid="order-sheet-side-sell"[\s\S]*setSide\("sell"\);[\s\S]*setAmount\(""\)/);
  assert.match(mobile, /data-testid="order-sheet-side-buy"[\s\S]*setSide\("buy"\);[\s\S]*setAmount\(""\)/);
  assert.match(mobile, /usesApiBalance && walletAvailable > 0 && !externalWalletOrderbookUnavailable/);
  assert.match(mobile, /Wallet balance is view-only here\. MIN\/MAX and order submission stay disabled until Ethereum escrow readiness passes\./);
  assert.match(mobile, /enabled: !isFutures/);
  assert.match(mobile, /const ethereumOrderbookPair =[\s\S]*supportsEthereumWalletOrderbookAsset\(base\)[\s\S]*supportsEthereumWalletOrderbookAsset\(quote\)/);
  assert.match(mobile, /usePairNetworkSync\(symbol, \{ enabled: ethereumOrderbookPair \}\)/);
  assert.match(desktop, /const ethereumOrderbookPair =[\s\S]*supportsEthereumWalletOrderbookAsset\(base\)[\s\S]*supportsEthereumWalletOrderbookAsset\(quote\)/);
  assert.match(desktop, /usePairNetworkSync\(symbol, \{ enabled: ethereumOrderbookPair \}\)/);
  assert.ok((mobile.match(/disabled=\{[^\n]*pairNetwork.blocked/g) ?? []).length >= 1);
  assert.match(hook, /getAppKitWagmiConfig/);
  assert.match(hook, /document.visibilityState/);
  assert.match(hook, /chainChanged/);
  assert.match(hook, /No verified EVM escrow route is registered for this pair/);
  assert.match(hook, /describeUnavailablePairRoute/);
  assert.match(hook, /blocked: settlementMode, routeUnavailable: !!unavailableRoute/);
  assert.match(hook, /eth_chainId/);
  assert.match(hook, /wallet.provider === "reown" && wallet.network === "evm"/);
  assert.match(hook, /verifyWalletSession/);
  assert.doesNotMatch(hook, /switchChain\(config/);
  assert.doesNotMatch(hook, /saveReownChain/);
  const injectedChainHandler = app.match(/const onChainChanged = async \(chainHex: string\) => \{([\s\S]*?)\n    \};/)?.[1] ?? "";
  assert.match(injectedChainHandler, /p === "orah-wallet" \|\| p === "reown"/);
  assert.ok(injectedChainHandler.indexOf('p === "reown"') < injectedChainHandler.indexOf("parseInt(chainHex, 16)"));
  assert.match(exchange, /canonicalId: asset.id/);
  assert.match(exchange, /mode: "source"/);
  assert.match(exchange, /enabled: fromCoin\?\.chainRef\?\.startsWith\("eip155:"\) === true/);
  assert.match(exchange, /<PairNetworkStatus state=\{pairNetwork\}/);
  assert.doesNotMatch(hook, /console\.|wallet_addEthereumChain|signMessage|sendTransaction|seedPhrase|privateKey/);
  assert.match(escrow, /allowChainSwitch: false/);
  assert.match(banner, /if \(!state\.visible \|\| state\.routeUnavailable\) return null/);
  assert.match(banner, /state\.pairSymbol/);
  assert.match(banner, /state\.routeLabel/);
  assert.match(banner, /state\.walletAddress/);
  assert.match(banner, /state\.connectedNetworkName/);
  assert.match(banner, /Check wallet session/);
  assert.match(banner, /role="status"/);
  assert.match(banner, /aria-live="polite"/);
  assert.match(banner, /<button/);
});
