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
const { resolvePairNetwork, resolveSourceNetwork, pairNetworkAttemptKey, parseProviderChainId, isVerifiedPairSupported, verifyPairNetwork, createPairNetworkQueue, createWalletOperationGuard } = exports;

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
  let chain = options.chain ?? "0x38";
  let connection = { address, isConnected: true, connectorId: "selected-wallet" };
  const methods = [];
  const switches = [];
  const args = {
    address, chainId: 1,
    connection: () => connection,
    provider: async () => ({
      request: async ({ method }) => {
        methods.push(method);
        if (method === "eth_chainId") return chain;
        if (method === "eth_accounts") return options.accounts ?? [address];
        throw Error("Unexpected provider capability");
      },
    }),
    switchChain: async target => {
      switches.push(target);
      if (options.reject) throw Object.assign(Error("MOCK rejected"), { code: 4001 });
      if (!options.keepWrongChain) chain = "0x1";
      if (options.changeAccount) connection = { ...connection, address: other };
      if (options.changeConnector) connection = { ...connection, connectorId: "different-wallet" };
    },
    blocked: () => !!options.blocked,
    current: () => options.current !== false,
  };
  return { args, methods, switches, setConnection: value => { connection = value; } };
}

test("MOCK: a matching account switches once and verifies chain and accounts after approval", async () => {
  const mock = fixture();
  await verifyPairNetwork(mock.args);
  assert.deepEqual(mock.switches, [1]);
  assert.deepEqual(mock.methods, ["eth_chainId", "eth_accounts", "eth_chainId", "eth_accounts"]);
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

test("MOCK: already-correct wallet is verified without a switch request", async () => {
  const mock = fixture({ chain: "0x1" });
  await verifyPairNetwork(mock.args);
  assert.equal(mock.switches.length, 0);
});

test("MOCK: pending transaction/signing blocks a network change", async () => {
  const mock = fixture({ blocked: true });
  await assert.rejects(verifyPairNetwork(mock.args), /pending wallet operation/);
  assert.equal(mock.switches.length, 0);
});

test("MOCK: no switch for disconnected, stale-pair, wrong active account or unavailable account proof", async () => {
  for (const option of [{ current: false }, { accounts: [other] }, { disconnected: true }, { wrongAccount: true }]) {
    const mock = fixture(option);
    if (option.disconnected) mock.setConnection({ address, isConnected: false, connectorId: "selected-wallet" });
    if (option.wrongAccount) mock.setConnection({ address: other, isConnected: true, connectorId: "selected-wallet" });
    await assert.rejects(verifyPairNetwork(mock.args));
    assert.equal(mock.switches.length, 0);
  }
});

test("MOCK: rejection is propagated once with no raw-provider retry or chain addition", async () => {
  const mock = fixture({ reject: true });
  await assert.rejects(verifyPairNetwork(mock.args), error => error.code === 4001);
  assert.equal(mock.switches.length, 1);
  assert.ok(mock.methods.every(method => ["eth_chainId", "eth_accounts"].includes(method)));
});

test("MOCK: wrong post-switch chain or changed account/connector cannot be marked verified", async () => {
  for (const option of [{ keepWrongChain: true }, { changeAccount: true }, { changeConnector: true }]) {
    const mock = fixture(option);
    await assert.rejects(verifyPairNetwork(mock.args));
    assert.equal(mock.switches.length, 1);
  }
});

test("MOCK: late approval of an old pair cannot verify a newly selected pair", async () => {
  const mock = fixture();
  let current = true;
  mock.args.current = () => current;
  mock.args.switchChain = async () => { current = false; };
  await assert.rejects(verifyPairNetwork(mock.args), /selection changed/);
});

test("MOCK: unresolved requests serialize across mounts and explicit retry is possible after rejection", async () => {
  const queue = createPairNetworkQueue();
  let finish;
  const first = queue.run(() => new Promise(resolve => { finish = resolve; }));
  assert.equal(queue.busy, true);
  await assert.rejects(queue.run(async () => assert.fail("Duplicate request")), /still pending/);
  finish();
  await first;
  assert.equal(queue.busy, false);
  await assert.rejects(queue.run(async () => { throw Error("MOCK rejected"); }), /rejected/);
  assert.equal(await queue.run(async () => "explicit retry"), "explicit retry");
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
  const [hook, desktop, form, mobile, banner, exchange, app] = await Promise.all([
    read("hooks/usePairNetworkSync.ts"), read("pages/Spot.tsx"),
    read("components/trading/OrderForm.tsx"), read("pages/mobile/MobileTrade.tsx"),
    read("components/trading/PairNetworkStatus.tsx"),
    read("pages/Exchange.tsx"),
    read("App.tsx"),
  ]);
  assert.equal((desktop.match(/networkBlocked=\{pairNetwork.blocked\}/g) ?? []).length, 2);
  assert.match(form, /if \(networkBlocked\)/);
  assert.match(form, /!networkBlocked &&/);
  assert.match(mobile, /if \(pairNetwork.blocked\)/);
  assert.match(mobile, /enabled: !isFutures/);
  assert.ok((mobile.match(/disabled=\{[^\n]*pairNetwork.blocked/g) ?? []).length >= 3);
  assert.match(hook, /getAppKitWagmiConfig/);
  assert.match(hook, /transaction.status === "pending"/);
  assert.match(hook, /document.visibilityState/);
  assert.match(hook, /chainChanged/);
  assert.match(hook, /No verified EVM escrow route is registered for this pair/);
  assert.match(hook, /eth_chainId/);
  assert.match(hook, /wallet.provider === "reown" && wallet.network === "evm"/);
  const injectedChainHandler = app.match(/const onChainChanged = async \(chainHex: string\) => \{([\s\S]*?)\n    \};/)?.[1] ?? "";
  assert.match(injectedChainHandler, /p === "orah-wallet" \|\| p === "reown"/);
  assert.ok(injectedChainHandler.indexOf('p === "reown"') < injectedChainHandler.indexOf("parseInt(chainHex, 16)"));
  assert.match(exchange, /canonicalId: asset.id/);
  assert.match(exchange, /mode: "source"/);
  assert.match(exchange, /<PairNetworkStatus state=\{pairNetwork\}/);
  assert.doesNotMatch(hook, /console\.|wallet_addEthereumChain|signMessage|sendTransaction|seedPhrase|privateKey/);
  assert.match(banner, /role="status" aria-live="polite"/);
  assert.match(banner, /<button type="button"/);
});
