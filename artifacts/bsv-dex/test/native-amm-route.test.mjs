import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import * as viem from "viem";

const sender = `0x${"11".repeat(20)}`;
const token = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const router = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d";
const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const hash = `0x${"77".repeat(32)}`;
const ABI = viem.parseAbi(["function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])"]);
function fixture() {
  const deadline = String(Math.floor(Date.now() / 1000) + 120);
  const q = {
    adapter: "ethereum-v2-native", chainId: 1, router, recipient: sender,
    fromAssetId: "eip155:1/slip44:60", toAssetId: `eip155:1/erc20:${token}`,
    outputToken: token, outputDecimals: 6, fromAmountAtomic: "1000000000000000000",
    toAmountAtomic: "3000000000", toAmountMinAtomic: "2985000000",
    path: [weth, token], deadline, slippageBps: 50,
  };
  q.data = viem.encodeFunctionData({ abi: ABI, functionName: "swapExactETHForTokens",
    args: [BigInt(q.toAmountMinAtomic), [weth, token], sender, BigInt(deadline)] });
  return q;
}
const expected = q => ({
  sender, fromAssetId: q.fromAssetId, toAssetId: q.toAssetId,
  amountAtomic: q.fromAmountAtomic, slippageBps: 50,
});
async function harness(options = {}) {
  let sends = 0;
  const pending = [];
  const walletMethods = [];
  const state = {
    address: sender, provider: options.provider ?? "orah-wallet", network: "evm", chainId: 1,
    addPendingTx: row => pending.push(row),
    updateTx: (tx, updates) => Object.assign(pending.find(row => row.hash === tx), updates),
  };
  const publicClient = {
    getChainId: async () => options.chain ?? 1,
    estimateGas: async () => 100_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
    getBalance: async () => options.balance ?? 2n * 10n ** 18n,
    waitForTransactionReceipt: async ({ confirmations }) => {
      assert.equal(confirmations, 2);
      if (options.timeout) throw Error("MOCK receipt timeout");
      return {
        transactionHash: hash, from: sender, to: router,
        status: "success", blockNumber: 100n,
        logs: [{
          address: token,
          topics: viem.encodeEventTopics({ abi: viem.erc20Abi, eventName: "Transfer", args: { from: router, to: sender } }),
          data: viem.encodeAbiParameters([{ type: "uint256" }], [options.received ?? 2985000000n]),
        }],
      };
    },
  };
  const deps = {
    viem: {
      ...viem, createPublicClient: () => publicClient,
      createWalletClient: () => ({ sendTransaction: async request => {
        sends++;
        assert.equal(request.to, router);
        assert.equal(request.value, 1000000000000000000n);
        assert.equal(request.gas, 120000n);
        if (options.sendError) throw Error("MOCK wallet request rejected");
        return hash;
      } }),
    },
    "viem/chains": { mainnet: { id: 1 } },
    "@/store/useWalletStore": { useWalletStore: { getState: () => state } },
    "./reown": { CHAIN_RPC_URLS: { 1: "https://mock-rpc.invalid" } },
    "./walletSigner": { getViemAccountForAddress: async () => ({ address: sender }) },
    "./reown-appkit": { getAppKitWagmiConfig: () => ({}) },
    "@wagmi/core": { getAccount: () => ({
      isConnected: true, address: sender,
      connector: { uid: "mock-connector", getProvider: async () => ({
        request: async ({ method }) => {
          walletMethods.push(method);
          assert.equal(method, "eth_chainId");
          return options.liveChain ?? "0x1";
        },
      }) },
    }) },
  };
  const source = await readFile(new URL("../src/lib/nativeAmmRoute.ts", import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, Error, Date,
    window: { confirm: options.confirm ?? (() => true) },
    require(name) { if (name in deps) return deps[name]; throw Error(`Unexpected dependency ${name}`); },
  });
  return { ...exports, pending, walletMethods, sends: () => sends };
}

test("MOCK: market quote calldata binds exact native input, output contract, recipient and deadline", async () => {
  const h = await harness();
  const q = fixture();
  assert.equal(h.validateNativeAmmQuote(q, expected(q)), q.data);
  for (const changes of [
    { router: sender }, { recipient: router }, { chainId: 56 },
    { toAmountMinAtomic: "1" }, { data: "0x12345678" },
    { path: [weth, sender] }, { deadline: "1" }, { outputToken: sender },
  ]) assert.throws(() => h.validateNativeAmmQuote({ ...q, ...changes }, expected(q)));
});

test("MOCK: confirmed output is reported only after real-receipt-shaped recipient evidence", async () => {
  const h = await harness(); const q = fixture(); let submitted;
  const result = await h.executeNativeAmmQuote(q, expected(q), tx => { submitted = tx; });
  assert.equal(result, hash);
  assert.equal(submitted, hash);
  assert.equal(h.sends(), 1);
  assert.equal(h.pending[0].status, "confirmed");
  assert.equal(h.pending[0].confirmations, 2);
});

test("MOCK: insufficient gas balance, wrong RPC chain and declined consent never send", async () => {
  for (const options of [{ balance: 1000000000000000000n }, { chain: 56 }, { confirm: () => false }]) {
    const h = await harness(options); const q = fixture();
    await assert.rejects(h.executeNativeAmmQuote(q, expected(q), () => {}));
    assert.equal(h.sends(), 0);
    assert.equal(h.pending.length, 0);
  }
});

test("MOCK: pair changes during consent abort before wallet submission", async () => {
  let current = true;
  const h = await harness({ confirm: () => { current = false; return true; } }); const q = fixture();
  await assert.rejects(h.executeNativeAmmQuote(q, expected(q), () => {}, () => {}, () => current), /changed/);
  assert.equal(h.sends(), 0);
});

test("MOCK: a receipt timeout retains the pending hash and never resends or reports confirmation", async () => {
  const h = await harness({ timeout: true }); const q = fixture(); let submitted;
  await assert.rejects(h.executeNativeAmmQuote(q, expected(q), tx => { submitted = tx; }), /timeout/);
  assert.equal(submitted, hash);
  assert.equal(h.sends(), 1);
  assert.equal(h.pending[0].status, "pending");
  assert.equal(h.pending[0].confirmations, 0);
});

test("MOCK: insufficient recipient output cannot become a confirmed fill", async () => {
  const h = await harness({ received: 1n }); const q = fixture();
  await assert.rejects(h.executeNativeAmmQuote(q, expected(q), () => {}), /output was not verified/);
  assert.equal(h.pending[0].status, "pending");
});

test("MOCK Reown: uses the selected connector, verifies its live chain and never requests eth_accounts", async () => {
  const h = await harness({ provider: "reown" }); const q = fixture();
  await h.executeNativeAmmQuote(q, expected(q), () => {});
  assert.equal(h.sends(), 1);
  assert.ok(h.walletMethods.length >= 2);
  assert.ok(h.walletMethods.every(method => method === "eth_chainId"));
});

test("MOCK Reown: wrong live network blocks; a rejected request never falls back to another wallet", async () => {
  const wrong = await harness({ provider: "reown", liveChain: "0x38" }); const q = fixture();
  await assert.rejects(wrong.executeNativeAmmQuote(q, expected(q), () => {}), /not on Ethereum/);
  assert.equal(wrong.sends(), 0);
  const rejected = await harness({ provider: "reown", sendError: true });
  await assert.rejects(rejected.executeNativeAmmQuote(q, expected(q), () => {}), /rejected/);
  assert.equal(rejected.sends(), 1);
  assert.equal(rejected.pending.length, 0);
});
