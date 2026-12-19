import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { privateKeyToAccount } from "viem/accounts";

const nodeRequire = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function compile(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
}

async function loadWalletAuth() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/lib/walletAuth.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    write: false,
  });
  const source = Buffer.from(result.outputFiles[0].contents).toString("base64");
  return import(`data:text/javascript;base64,${source}`);
}

async function loadFundingVerifier({ lockError } = {}) {
  const calls = { locks: [], utxoReads: 0, rpcReads: 0, marginReads: 0 };
  const dependencies = {
    "node:crypto": nodeRequire("node:crypto"),
    viem: {
      createPublicClient() {
        calls.rpcReads++;
        throw new Error("RPC must not be queried by the fixture");
      },
      http() {
        calls.rpcReads++;
        throw new Error("RPC must not be configured by the fixture");
      },
    },
    "@workspace/db": {
      pool: {
        async query() { calls.marginReads++; return { rows: [] }; },
        async connect() { calls.marginReads++; throw new Error("margin connection must not be opened"); },
      },
    },
    "./logger.js": { logger: { warn() {}, error() {} } },
    "./solanaWallet.js": { getSolBalance: async () => 0 },
    "./ledger.js": {
      async lockForOrder(params) {
        calls.locks.push(params);
        if (lockError) throw lockError;
      },
      async getBalances() { return []; },
    },
    "./orderIntent.js": {
      ledgerFundingRef: (wallet, asset, amount) => `ledger:${wallet}:${asset}:${amount}`,
      evmSigFundingRef: value => `evm-sig:${value}`,
      utxoFundingRef: (txid, vout) => `utxo:${txid}:${vout}`,
      marginFundingRef: (wallet, asset, amount) => `margin:${wallet}:${asset}:${amount}`,
    },
    "./tokenRegistry.js": {
      getTokenInfo() { return null; },
      isNativeAsset() { return false; },
    },
    "./bsvSpvVerifier.js": {
      async fetchUtxoValue() { calls.utxoReads++; return 1_000_000n; },
    },
    "./money.js": {
      parseUnits(value, decimals) {
        const [whole, fraction = ""] = String(value).split(".");
        return BigInt(whole) * 10n ** BigInt(decimals) +
          BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
      },
    },
  };

  const exports = {};
  const source = await readFile(
    new URL("../src/lib/fundingVerifier.ts", import.meta.url),
    "utf8",
  );
  vm.runInNewContext(compile(source), {
    exports,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return { verifier: exports, calls };
}

test("external signatures and UTXO references never substitute for escrow funding", async () => {
  const { verifier, calls } = await loadFundingVerifier();
  const attempts = [
    {
      name: "forged EVM signature and testnet balance",
      params: {
        walletAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        kind: "SPOT",
        walletSource: "external",
        asset: "USDT",
        amount: "10",
        signature: `0x${"0".repeat(130)}`,
        chainId: 11155111,
      },
    },
    {
      name: "unspent-looking BSV output",
      params: {
        walletAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
        kind: "SPOT",
        walletSource: "external",
        asset: "BSV",
        amount: "0.01",
        signature: "forged",
        utxoRef: `${"a".repeat(64)}:0`,
      },
    },
    {
      name: "reused or spent BSV output",
      params: {
        walletAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
        kind: "SPOT",
        walletSource: "external",
        asset: "BSV",
        amount: "1000",
        signature: "forged",
        utxoRef: `${"a".repeat(64)}:0`,
      },
    },
    {
      name: "output owned by a different address",
      params: {
        walletAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
        kind: "SPOT",
        walletSource: "external",
        asset: "BSV",
        amount: "0.01",
        utxoRef: `${"b".repeat(64)}:1`,
      },
    },
  ];

  for (const attempt of attempts) {
    const result = await verifier.verifyAndLockFunding(attempt.params);
    assert.equal(result.valid, false, attempt.name);
    assert.equal(result.code, "WALLET_SETTLEMENT_UNAVAILABLE", attempt.name);
    assert.equal(result.fundingRef, "", attempt.name);
  }

  assert.deepEqual(calls.locks, [], "external callers must not lock any user's ledger balance");
  assert.equal(calls.utxoReads, 0, "an unlocked UTXO must not be treated as a committed order lock");
  assert.equal(calls.rpcReads, 0, "a wallet balance query does not commit funds");
  assert.equal(calls.marginReads, 0, "external funding must not inspect a victim's margin account");
});

test("Orah-ledger orders lock only the requested wallet and fail on insufficient balance", async () => {
  const walletAddress = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const { verifier, calls } = await loadFundingVerifier();
  const valid = await verifier.verifyAndLockFunding({
    walletAddress,
    kind: "SPOT",
    walletSource: "orah",
    asset: "USDT",
    amount: "12.5",
  });

  assert.equal(
    JSON.stringify(calls.locks),
    JSON.stringify([{ walletAddress, asset: "USDT", amount: "12.5" }]),
  );
  assert.equal(valid.valid, true);
  assert.equal(valid.fundingRef, `ledger:${walletAddress}:USDT:12.5`);

  const insufficient = await loadFundingVerifier({
    lockError: new Error("INSUFFICIENT_FUNDS:USDT:have 2:need 12.5"),
  });
  const rejected = await insufficient.verifier.verifyAndLockFunding({
    walletAddress,
    kind: "SPOT",
    walletSource: "orah",
    asset: "USDT",
    amount: "12.5",
  });
  assert.equal(rejected.valid, false);
  assert.equal(rejected.code, "INSUFFICIENT_FUNDS");
});

test("external order authentication and nonce checks run before ledger funding", async () => {
  const route = await readFile(
    new URL("../src/routes/orders.ts", import.meta.url),
    "utf8",
  );
  const schema = await readFile(
    path.join(__dirname, "../../../lib/db/src/schema/orders.ts"),
    "utf8",
  );

  const signatureCheck = route.indexOf("verifyEvmSignature(body.walletAddress, authMsg, evmSig)");
  const nonceConsumed = route.indexOf("recordConsumedOrderNonce(body.walletAddress, orderNonce, expiryUnixSec)");
  const fundingCheck = route.indexOf("verifyAndLockFunding({");
  const insertOrder = route.indexOf("await db.insert(ordersTable).values(newOrder)");
  assert.ok(signatureCheck >= 0 && signatureCheck < nonceConsumed);
  assert.ok(nonceConsumed < fundingCheck);
  assert.ok(fundingCheck < insertOrder);
  assert.ok(schema.includes('uniqueIndex("orders_wallet_nonce_uidx")'));

  const insertFailureStart = route.indexOf("catch (insertErr: unknown)");
  const insertFailureEnd = route.indexOf("throw insertErr;", insertFailureStart);
  assert.ok(insertFailureStart >= 0 && insertFailureEnd > insertFailureStart, "order insert failures are handled");
  const insertFailure = route.slice(insertFailureStart, insertFailureEnd);
  assert.ok(insertFailure.includes("isNonceUniqueViolation(insertErr)"));
  assert.ok(insertFailure.includes('fundingRef.startsWith("ledger:")'));
  assert.ok(insertFailure.includes("await unlockFunds("));
  assert.ok(insertFailure.includes("FUNDING_RELEASE_FAILED"));
});

test("an order signature from another wallet or for changed terms is rejected", async () => {
  const auth = await loadWalletAuth();
  const owner = privateKeyToAccount(`0x${"1".repeat(64)}`);
  const other = privateKeyToAccount(`0x${"2".repeat(64)}`);
  const intent = {
    walletAddress: owner.address,
    symbol: "A8/ETH",
    side: "buy",
    quantity: "12.5",
    type: "limit",
    price: "0.02",
    stopPrice: "",
    chainId: "1",
    timeInForce: "GTC",
    nonce: "one-use-order-nonce",
    expiry: "2000000000",
  };
  const message = auth.buildOrderAuthMessage(intent);
  const signature = await owner.signMessage({ message });

  assert.doesNotThrow(() => auth.verifyEvmSignature(owner.address, message, signature));
  assert.throws(
    () => auth.verifyEvmSignature(other.address, message, signature),
    /does not match wallet address/,
  );
  assert.throws(
    () => auth.verifyEvmSignature(
      owner.address,
      auth.buildOrderAuthMessage({ ...intent, quantity: "12.6" }),
      signature,
    ),
    /does not match wallet address/,
  );
});

test("external venue auto-routing fails closed without creating exchanges or credits", async () => {
  const source = await readFile(
    new URL("../src/lib/leAutoRoute.ts", import.meta.url),
    "utf8",
  );
  const exports = {};
  vm.runInNewContext(compile(source), { exports });

  const result = await exports.attemptLeAutoRoute({
    orderId: "order-1",
    walletAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    symbol: "A8/ETH",
    side: "buy",
    quantity: 1,
    lockAmount: 2,
    fundingRef: "ledger:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:ETH:2",
    feeRate: 0.001,
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /disabled/i);
  assert.doesNotMatch(source, /creditAvailable|createVenueExchange|getBestExternalQuote/);
});
