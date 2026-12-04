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
const { resolvePairNetwork, resolveSourceNetwork, pairNetworkAttemptKey, isDisconnectedPairNetworkSession, parseProviderChainId, isVerifiedPairSupported, verifyWalletSession, safePairNetworkFailureMessage, createWalletOperationGuard } = exports;
const accountSyncSource = await readFile(new URL("../src/lib/reown-account-sync.ts", import.meta.url), "utf8");
const accountSyncExports = {};
vm.runInNewContext(ts.transpileModule(accountSyncSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: accountSyncExports });
const { resolveReownAccountSync } = accountSyncExports;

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

test("a disconnected Reown session keeps its pair status visible and blocked", () => {
  const previous = { pairSymbol: "A8/ETH", walletAddress: address };
  assert.equal(isDisconnectedPairNetworkSession({
    enabled: true, pairSymbol: "A8/ETH", previous, walletAddress: null, provider: null,
  }), true);
  for (const current of [
    { enabled: false, pairSymbol: "A8/ETH", walletAddress: null, provider: null },
    { enabled: true, pairSymbol: "BTC/ETH", walletAddress: null, provider: null },
    { enabled: true, pairSymbol: "A8/ETH", walletAddress: other, provider: "reown" },
    { enabled: true, pairSymbol: "A8/ETH", walletAddress: other, provider: "metamask" },
  ]) {
    assert.equal(isDisconnectedPairNetworkSession({ ...current, previous }), false);
  }
});

test("Reown account sync accepts any active account without an address allowlist", () => {
  const first = `0x${"a".repeat(40)}`;
  const second = `0x${"b".repeat(40)}`;
  const changedAccount = resolveReownAccountSync({
    provider: "reown",
    storedAddress: first,
    incomingAddress: second,
    incomingChainId: 1,
    storedChainPreference: 56,
    handCashLinkedAlongsideEvm: false,
  });
  assert.equal(changedAccount.address, second);
  assert.equal(changedAccount.chainId, 1);
  const sameAccount = resolveReownAccountSync({
    provider: "reown",
    storedAddress: first.toUpperCase().replace("0X", "0x"),
    incomingAddress: first,
    incomingChainId: 1,
    storedChainPreference: 56,
    handCashLinkedAlongsideEvm: false,
  });
  assert.equal(sameAccount.address, first);
  assert.equal(sameAccount.chainId, 56);
  assert.equal(resolveReownAccountSync({
    provider: "metamask",
    storedAddress: first,
    incomingAddress: second,
    incomingChainId: 1,
    storedChainPreference: null,
    handCashLinkedAlongsideEvm: false,
  }), null);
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
        if (method === "eth_accounts") {
          if (options.accountsRequestFails) throw Error("eth_accounts unsupported");
          return options.accounts ?? [address];
        }
        throw Error("Unexpected provider capability");
      },
    }),
    current: () => options.current !== false,
  };
  return { args, methods, setConnection: value => { connection = value; }, setChain: value => { chain = value; } };
}

test("a matching linked wallet session is verified from Wagmi account plus read-only chain check", async () => {
  const mock = fixture();
  assert.equal(await verifyWalletSession(mock.args), 1);
  assert.deepEqual(mock.methods, ["eth_chainId"]);
});

test("Reown wallets do not need raw eth_accounts when Wagmi confirms the active signer", async () => {
  const mock = fixture({ accountsRequestFails: true });
  assert.equal(await verifyWalletSession(mock.args), 1);
  assert.deepEqual(mock.methods, ["eth_chainId"]);
});

test("a manual wallet chain change re-verifies the current pair without guessing its network", () => {
  const selection = "orderbook:account:a8/eth:1";
  const onPolygon = pairNetworkAttemptKey(selection, 137);
  const onEthereum = pairNetworkAttemptKey(selection, 1);
  assert.notEqual(onPolygon, onEthereum);
  assert.equal(pairNetworkAttemptKey(selection, 137), onPolygon);
});

test("wallet chain IDs accept EIP-1193 hex, numeric and CAIP-2 forms without guessing", () => {
  assert.equal(parseProviderChainId("0x1"), 1);
  assert.equal(parseProviderChainId("0x89"), 137);
  assert.equal(parseProviderChainId("1"), 1);
  assert.equal(parseProviderChainId(1), 1);
  assert.equal(parseProviderChainId(137), 137);
  assert.equal(parseProviderChainId("eip155:8453"), 8453);
  for (const value of ["0x0", "0x-1", "", null, 0, -1, "ethereum", "solana:mainnet", "1.5"]) {
    assert.equal(parseProviderChainId(value), null);
  }
});

test("wallet verification failures provide safe actionable text without provider details", () => {
  assert.match(
    safePairNetworkFailureMessage(new Error("The wallet chain could not be verified.")),
    /valid chain ID/,
  );
  const unknown = safePairNetworkFailureMessage(
    new Error("provider failed at https://private-rpc.example/?key=never-display"),
  );
  assert.match(unknown, /Reconnect the selected wallet/);
  assert.doesNotMatch(unknown, /private-rpc|never-display/);
});

test("a wallet on a different chain is reported without a switch request", async () => {
  const mock = fixture({ chain: "0x38" });
  assert.equal(await verifyWalletSession(mock.args), 56);
  assert.deepEqual(mock.methods, ["eth_chainId"]);
});

test("disconnected, stale-pair, wrong active account or unavailable provider is rejected", async () => {
  for (const option of [{ current: false }, { disconnected: true }, { wrongAccount: true }]) {
    const mock = fixture(option);
    if (option.disconnected) mock.setConnection({ address, isConnected: false, connectorId: "selected-wallet" });
    if (option.wrongAccount) mock.setConnection({ address: other, isConnected: true, connectorId: "selected-wallet" });
    await assert.rejects(verifyWalletSession(mock.args));
  }
  const unavailable = fixture();
  unavailable.args.provider = async () => { throw new Error("provider unavailable"); };
  await assert.rejects(verifyWalletSession(unavailable.args));
});

test("a pair change during the wallet check cannot verify the old selection", async () => {
  const mock = fixture();
  let current = true;
  mock.args.current = () => current;
  mock.args.provider = async () => ({
    request: async ({ method }) => {
      mock.methods.push(method);
      current = false;
      return method === "eth_chainId" ? "0x1" : [];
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
  assert.equal((desktop.match(/networkBlocked=\{pairNetwork.blocked\}/g) ?? []).length, 2);
  assert.match(form, /if \(networkBlocked\)/);
  assert.match(form, /!networkBlocked &&/);
  assert.match(mobile, /if \(pairNetwork.blocked\)/);
  assert.match(mobile, /enabled: !isFutures/);
  assert.equal((mobile.match(/disabled=\{[^\n]*pairNetwork.blocked/g) ?? []).length, 1);
  assert.match(mobile, /data-testid="status-pair-network"/);
  assert.match(mobile, /data-testid="button-reconnect-pair-wallet"/);
  assert.match(hook, /getAppKitWagmiConfig/);
  assert.match(hook, /document.visibilityState/);
  assert.match(hook, /chainChanged/);
  assert.match(hook, /accountsChanged/);
  assert.match(hook, /No verified EVM escrow route is registered for this pair/);
  assert.match(hook, /eth_chainId/);
  assert.match(hook, /wallet.provider === "reown" && wallet.network === "evm"/);
  assert.match(hook, /verifyWalletSession/);
  assert.match(hook, /stage: "disconnected"/);
  assert.match(hook, /isDisconnectedPairNetworkSession/);
  assert.doesNotMatch(hook, /switchChain\(config/);
  assert.doesNotMatch(hook, /saveReownChain/);
  const injectedChainHandler = app.match(/const onChainChanged = async \(chainHex: string\) => \{([\s\S]*?)\n    \};/)?.[1] ?? "";
  assert.match(injectedChainHandler, /p === "orah-wallet" \|\| p === "reown"/);
  assert.ok(injectedChainHandler.indexOf('p === "reown"') < injectedChainHandler.indexOf("parseInt(chainHex, 16)"));
  assert.match(exchange, /canonicalId: asset.id/);
  assert.match(exchange, /chainRef: asset\.chainRef/);
  assert.doesNotMatch(hook, /console\.|wallet_addEthereumChain|signMessage|sendTransaction|seedPhrase|privateKey/);
  assert.match(escrow, /allowChainSwitch: false/);
  assert.match(app, /resolveReownAccountSync/);
  assert.match(banner, /state\.pairSymbol/);
  assert.match(banner, /state\.walletAddress/);
  assert.match(banner, /state\.connectedNetworkName/);
  assert.match(banner, /Wallet disconnected/);
  assert.match(banner, /Check wallet session/);
  assert.match(banner, /role="status"/);
  assert.match(banner, /aria-live="polite"/);
  assert.match(banner, /<button/);
});
