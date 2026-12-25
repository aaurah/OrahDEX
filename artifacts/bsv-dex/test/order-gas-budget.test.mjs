import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, Date });
  return exports;
}
const math = await load("../src/lib/orderAmountMath.ts");
const gas = await load("../src/lib/orderGasBudget.ts");
const account = `0x${"1".repeat(40)}`;
const transaction = { account, to: `0x${"2".repeat(40)}`, data: "0x1234", value: 1n };
function fixture({ fee = 2_000_000_000n, estimate = 100_000n, balance = 10n ** 18n } = {}) {
  const calls = [];
  return {
    calls,
    estimateGas: async (tx) => { calls.push("estimateGas"); assert.equal(tx, transaction); return estimate; },
    estimateFeesPerGas: async () => { calls.push("estimateFeesPerGas"); return { maxFeePerGas: fee }; },
    getBalance: async (params) => { calls.push("getBalance"); assert.equal(params.blockTag, "pending"); assert.equal(params.address, account); return balance; },
  };
}

test("MOCK: network budget uses live integer gas/fee inputs and pending native balance without sending", async () => {
  const client = fixture();
  const budget = await gas.readOrderGasBudget(client, transaction);
  assert.equal(budget.reserve, (100_000n * 2n + 21_000n) * 2_000_000_000n * 2n);
  assert.equal(budget.nativeBalance, 10n ** 18n);
  assert.deepEqual(client.calls, ["estimateGas", "estimateFeesPerGas", "getBalance"]);
});

test("MOCK: ERC-20 sell preflight budgets approval plus lock from live fee and balance reads", async () => {
  const calls = [];
  const budget = await gas.readErc20SellGasBudget({
    readAllowance: async () => { calls.push("allowance"); return 5n; },
    estimateApprovalGas: async () => { calls.push("approveGas"); return 55_000n; },
    estimateLockGas: async () => { calls.push("lockGas"); return 130_000n; },
    estimateFeesPerGas: async () => { calls.push("fees"); return { maxFeePerGas: 3_000_000_000n }; },
    getGasPrice: async () => { calls.push("gasPrice"); return 2_000_000_000n; },
    getNativeBalance: async () => { calls.push("nativeBalance"); return 10n ** 18n; },
  }, 10n);
  assert.equal(budget.allowance, 5n);
  assert.equal(budget.requiredAllowance, 10n);
  assert.equal(budget.approvalRequired, true);
  assert.equal(budget.approvalGasUnits, 55_000n);
  assert.equal(budget.lockGasUnits, 150_000n);
  assert.equal(budget.gasUnits, 205_000n);
  assert.equal(budget.gasLimit, 2n * 205_000n + 2n * 21_000n);
  assert.equal(budget.reserve, budget.gasLimit * 3_000_000_000n * 2n);
  assert.equal(budget.nativeBalance, 10n ** 18n);
  assert.deepEqual(calls, ["allowance", "approveGas", "fees", "nativeBalance"]);
});

test("MOCK: sufficient allowance estimates only the escrow lock and legacy gas price fallback", async () => {
  const calls = [];
  const budget = await gas.readErc20SellGasBudget({
    readAllowance: async () => { calls.push("allowance"); return 20n; },
    estimateApprovalGas: async () => { calls.push("approveGas"); return 55_000n; },
    estimateLockGas: async () => { calls.push("lockGas"); return 130_000n; },
    estimateFeesPerGas: async () => { calls.push("fees"); return {}; },
    getGasPrice: async () => { calls.push("gasPrice"); return 2_000_000_000n; },
    getNativeBalance: async () => { calls.push("nativeBalance"); return 1n; },
  }, 10n);
  assert.equal(budget.approvalRequired, false);
  assert.equal(budget.approvalGasUnits, 0n);
  assert.equal(budget.lockGasUnits, 130_000n);
  assert.equal(budget.maxFeePerGas, 2_000_000_000n);
  assert.ok(budget.nativeBalance < budget.reserve);
  assert.deepEqual(calls, ["allowance", "lockGas", "fees", "nativeBalance", "gasPrice"]);
});

test("MOCK: ERC-20 sell preflight fails closed on missing gas estimates", async () => {
  await assert.rejects(
    () => gas.readErc20SellGasBudget({
      readAllowance: async () => 0n,
      estimateApprovalGas: async () => 0n,
      estimateLockGas: async () => 0n,
      estimateFeesPerGas: async () => ({}),
      getGasPrice: async () => 0n,
      getNativeBalance: async () => 1n,
    }, 10n),
    /positive approval and escrow gas estimate/,
  );
});

test("MAX reserves network fees and trading-fee capacity without 18-decimal overflow", () => {
  const balance = math.decimalToUnits("0.00124312", 18);
  const price = math.decimalToUnits("0.000001818577280471", 18);
  const reserve = math.decimalToUnits("0.00015", 18);
  const maximum = math.maxBuyBaseUnits(balance, price, reserve, 10n);
  const quote = math.limitBuyQuoteUnits(maximum, price);
  const fee = (quote * 10n + 9999n) / 10_000n;
  assert.ok(maximum > 0n);
  assert.ok(quote + fee + reserve <= balance);
  assert.ok(balance - quote >= reserve);
  assert.equal(math.decimalToUnits(math.unitsToDecimal(maximum, 18), 18), maximum);
});

test("tiny balances and reserves consuming the wallet return zero, never negative spending", () => {
  for (const balance of [0n, 1n, 100n, 101n]) {
    const maximum = math.maxBuyBaseUnits(balance, 1n, 100n, 10n);
    assert.ok(maximum >= 0n);
    if (balance <= 100n) assert.equal(maximum, 0n);
    else assert.ok(math.limitBuyQuoteUnits(maximum, 1n) <= balance - 100n);
  }
});

test("fee increases reduce MAX; a zero trading fee does not remove the gas reserve", () => {
  const balance = 10n ** 18n, price = 10n ** 12n;
  const low = math.maxBuyBaseUnits(balance, price, 100n, 0n);
  const high = math.maxBuyBaseUnits(balance, price, 10n ** 15n, 10n);
  assert.ok(high < low);
  assert.ok(math.limitBuyQuoteUnits(low, price) + 100n <= balance);
});

test("MOCK: absent or invalid network fees are errors, never a zero-cost quote", async () => {
  for (const options of [{ fee: undefined }, { fee: 0n }, { estimate: 0n }, { balance: -1n }]) {
    const client = fixture(options);
    if (options.fee === undefined && Object.hasOwn(options, "fee")) client.estimateFeesPerGas = async () => ({});
    await assert.rejects(() => gas.readOrderGasBudget(client, transaction), /positive live gas/);
  }
  const client = fixture();
  client.estimateFeesPerGas = async () => { throw new Error("MOCK offline"); };
  await assert.rejects(() => gas.readOrderGasBudget(client, transaction), /MOCK offline/);
});

test("desktop/mobile percentage and MAX controls share the fee-aware maximum", async () => {
  const mobile = await readFile(new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url), "utf8");
  const desktop = await readFile(new URL("../src/components/trading/OrderForm.tsx", import.meta.url), "utf8");
  for (const source of [mobile, desktop]) {
    assert.match(source, /useOrderbookMax\(/);
    assert.match(source, /walletMax\.maxBaseRaw/);
    assert.match(source, /walletOrderbookAvailable && !walletMax\.ready/);
    assert.match(source, /MAX keeps .*ETH for network fees/);
  }
  const hook = await readFile(new URL("../src/hooks/useOrderbookMax.ts", import.meta.url), "utf8");
  assert.match(hook, /params\.chainId === 1/);
  assert.match(hook, /30_000/);
  assert.match(hook, /!query\.isError/);
  const escrow = await readFile(new URL("../src/lib/escrow.ts", import.meta.url), "utf8");
  const start = escrow.indexOf("async function sendOrderbookWalletTx");
  const end = escrow.indexOf("export async function estimateNativeOrderbookMaxGas", start);
  const sender = escrow.slice(start, end);
  assert.ok(sender.indexOf("gasBudget.reserve > gasBudget.nativeBalance") < sender.indexOf("getOrahWalletClient("));
  assert.doesNotMatch(sender, /sendTxUniversal\(/);
  assert.match(sender, /params\.provider === "reown"/);
  assert.match(sender, /account\.address\.toLowerCase\(\) !== params\.from\.toLowerCase\(\)/);
  assert.match(sender, /params\.provider === "metamask"/);
  assert.match(sender, /candidate\?\.isMetaMask/);
  assert.match(sender, /This wallet provider is not verified for order escrow transactions/);
});

test("order authorization and escrow transactions stay bound to the selected wallet", async () => {
  const [auth, escrow, desktop, mobile, portfolio] = await Promise.all([
    readFile(new URL("../src/lib/tradeAuth.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/escrow.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/components/trading/OrderForm.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url), "utf8"),
    readFile(new URL("../src/pages/mobile/MobilePortfolio.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(auth, /getConnections\(wagmiAdapter\.wagmiConfig\)\.find/);
  assert.match(auth, /item\.accounts\.some\(\(account\).*address\.toLowerCase/);
  assert.match(auth, /The selected wallet account changed/);
  assert.doesNotMatch(auth.slice(auth.indexOf('if (provider === "reown")'), auth.indexOf("if (wagmiSign)")), /window as any\)\.ethereum/);
  assert.match(escrow, /params\.provider === "reown"/);
  assert.match(escrow, /params\.provider === "metamask"/);
  assert.doesNotMatch(escrow.slice(escrow.indexOf("async function sendOrderbookWalletTx"), escrow.indexOf("export async function estimateNativeOrderbookMaxGas")), /sendTxUniversal\(/);
  for (const source of [desktop, mobile, portfolio]) assert.match(source, /provider: provider \?\? undefined/);
});
