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
    "@workspace/db": {
      pool: {
        async query() { calls.marginReads++; return { rows: [] }; },
        async connect() { calls.marginReads++; throw new Error("margin connection must not be opened"); },
      },
    },
    "./ledger.js": {
      async lockForOrder(params) {
        calls.locks.push(params);
        if (lockError) throw lockError;
      },
      async getBalances() { return []; },
    },
    "./orderIntent.js": {
      ledgerFundingRef: (wallet, asset, amount) => `ledger:${wallet}:${asset}:${amount}`,
      marginFundingRef: (wallet, asset, amount) => `margin:${wallet}:${asset}:${amount}`,
    },
    "./reservedLedgerIdentity.mjs": {
      isReservedLedgerIdentity: (v) => typeof v === "string" &&
        ["BOT_LIQUIDITY_ENGINE", "BOT_ARB_ENGINE", "EXCHANGE_TREASURY"].includes(v.trim().toUpperCase()),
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

test("mandatory escrow-lock authentication runs before funding; nonce consumed before insert", async () => {
  const route = await readFile(
    new URL("../src/routes/orders.ts", import.meta.url),
    "utf8",
  );
  const schema = await readFile(
    path.join(__dirname, "../../../lib/db/src/schema/orders.ts"),
    "utf8",
  );

  const lockCheck = route.indexOf("await verifyEvmOrderLock({");
  const fundingCheck = route.indexOf("verifyAndLockFunding({");
  const fundingGate = route.indexOf("if (!incomingOrderbookFunding)");
  const noncePending = route.indexOf("pendingOrderNonce = {");
  const insertOrder = route.indexOf("() => db.insert(ordersTable).values(newOrder)");
  const nonceConsumed = route.indexOf("recordConsumedOrderNonce(", insertOrder);
  assert.ok(lockCheck >= 0 && lockCheck < fundingGate);
  assert.ok(fundingGate < noncePending && noncePending < insertOrder);
  assert.ok(fundingCheck < noncePending);
  assert.ok(insertOrder < nonceConsumed, "memory nonce is committed only after the order is durably inserted");
  assert.doesNotMatch(route, /verifiedLockProof/);
  assert.doesNotMatch(route, /verifyEvmSignature\(body\.walletAddress, authMsg, evmSig\)/);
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

test("external venue auto-routing code is deleted, not merely disabled", async () => {
  await assert.rejects(
    readFile(new URL("../src/lib/leAutoRoute.ts", import.meta.url), "utf8"),
    /ENOENT/,
  );
  const orders = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.doesNotMatch(orders, /leAutoRoute|attemptLeAutoRoute/);
});

test("reserved system identities cannot lock ledger or margin funds", async () => {
  const { verifier, calls } = await loadFundingVerifier();
  for (const walletAddress of ["BOT_LIQUIDITY_ENGINE", " bot_arb_engine ", "EXCHANGE_TREASURY"]) {
    for (const kind of ["SPOT", "FUTURES"]) {
      const result = await verifier.verifyAndLockFunding({
        walletAddress, kind, walletSource: "orah", asset: "USDT", amount: "10",
      });
      assert.equal(result.valid, false, walletAddress);
      assert.equal(result.code, "RESERVED_LEDGER_IDENTITY", walletAddress);
    }
  }
  assert.deepEqual(calls.locks, []);
  assert.equal(calls.marginReads, 0);
});
