import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// Real nonce-cache and BoundedMap code; unused cryptographic entry points are
// stubbed. No wallet signature, database, order or network request is made.
const authSource = await readFile(new URL("../src/lib/walletAuth.ts", import.meta.url), "utf8");
const mapSource = await readFile(new URL("../src/lib/boundedMap.ts", import.meta.url), "utf8");
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function harness(source = authSource) {
  let now = 1_800_000_000_000;
  const mapExports = {};
  vm.runInNewContext(compile(mapSource), { exports: mapExports });
  const intervals = [];
  const context = vm.createContext({
    exports: {}, Buffer,
    Date: class extends Date { static now() { return now; } },
    setInterval(callback) { intervals.push(callback); return { unref() {} }; },
    require(name) {
      if (name === "node:crypto") return crypto;
      if (name === "./boundedMap.js") return mapExports;
      if (name === "@noble/ed25519") return { etc: {} };
      if (name === "@noble/hashes/sha3.js") return { keccak_256() { throw new Error("Unexpected crypto call"); } };
      if (name === "@noble/hashes/sha2.js") return { sha512() { throw new Error("Unexpected crypto call"); } };
      if (name === "@noble/secp256k1" || name === "./bsvNetworkConfig.js") return {};
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  vm.runInContext(compile(source), context, { timeout: 1000 });
  context.sweep = intervals.find(callback => callback.toString().includes("consumedOrderNonces"));
  assert.ok(context.sweep);
  return {
    api: context.exports,
    // 1s still proves termination (the regression case loops forever) without
    // flaking on the 10k-entry sweep under parallel test-runner CPU load.
    sweep: () => vm.runInContext("sweep()", context, { timeout: 1000 }),
    advance: ms => { now += ms; },
    nowSeconds: () => Math.floor(now / 1000),
  };
}

test("regression reproduction: updating a live LRU Map iterator freezes the old nonce sweep", () => {
  const original = authSource.replace("Array.from(consumedOrderNonces.entries())", "consumedOrderNonces.entries()");
  const h = harness(original);
  h.api.recordConsumedOrderNonce("0xWallet", "funded-order", h.nowSeconds() + 7 * 86400);
  assert.throws(() => h.sweep(), /Script execution timed out/);
});

test("active funded-order nonces survive repeated cleanup without freezing API work", () => {
  const h = harness();
  h.api.recordConsumedOrderNonce("0xWallet", "funded-order", h.nowSeconds() + 7 * 86400);
  for (let i = 0; i < 5; i++) {
    h.sweep();
    assert.equal(h.api.isOrderNonceConsumed("0xWallet", "funded-order"), true);
  }
});

test("cleanup removes only expired nonces, including mixed entries and wallets", () => {
  const h = harness();
  h.api.recordConsumedOrderNonce("0xWallet", "expired", h.nowSeconds() - 1);
  h.api.recordConsumedOrderNonce("0xWallet", "active", h.nowSeconds() + 10);
  h.api.recordConsumedOrderNonce("0xOther", "expired-other", h.nowSeconds() - 1);
  h.sweep();
  assert.equal(h.api.isOrderNonceConsumed("0xWallet", "expired"), false);
  assert.equal(h.api.isOrderNonceConsumed("0xWallet", "active"), true);
  assert.equal(h.api.isOrderNonceConsumed("0xOther", "expired-other"), false);
  h.advance(10_001);
  h.sweep();
  assert.equal(h.api.isOrderNonceConsumed("0xWallet", "active"), false);
});

test("bounded-capacity cache cleanup terminates and retains replay protection", () => {
  const h = harness();
  for (let i = 0; i < 10_005; i++) h.api.recordConsumedOrderNonce(`wallet-${i}`, `nonce-${i}`, h.nowSeconds() + 7 * 86400);
  h.sweep();
  assert.equal(h.api.isOrderNonceConsumed("wallet-0", "nonce-0"), false);
  assert.equal(h.api.isOrderNonceConsumed("wallet-10004", "nonce-10004"), true);
});

test("withdrawal challenges bind the account, asset, amount, network and recipient", () => {
  const h = harness();
  const fields = {
    account: "0x2222222222222222222222222222222222222222",
    asset: "a8",
    amount: "12.5",
    network: "eth",
    recipient: "0x1111111111111111111111111111111111111111",
  };

  const challenge = h.api.issueWithdrawChallenge("0x2222222222222222222222222222222222222222", fields);
  assert.match(challenge.message, /Account: 0x2222222222222222222222222222222222222222\n/);
  assert.match(challenge.message, /Asset: A8\n/);
  assert.match(challenge.message, /Amount: 12\.5\n/);
  assert.match(challenge.message, /Network: ETH\n/);
  assert.match(challenge.message, /Recipient: 0x1111111111111111111111111111111111111111\n/);
  assert.match(h.api.issueBsvWithdrawChallenge("1BoatSLRHtKNngkdXEeobR76b53LETtpyT", fields).message,
    /Authorize OrahDEX BSV withdrawal/);
  assert.match(h.api.issueSolWithdrawChallenge("11111111111111111111111111111111", fields).message,
    /Recipient: 0x1111111111111111111111111111111111111111\n/);

  assert.doesNotThrow(() =>
    h.api.assertWithdrawChallengeFields(fields, { ...fields, asset: "A8", network: "ETH" }));
  for (const [field, value] of [
    ["account", "0x4444444444444444444444444444444444444444"],
    ["asset", "ETH"],
    ["amount", "12.50"],
    ["network", "BTC"],
    ["recipient", "0x3333333333333333333333333333333333333333"],
  ]) {
    assert.throws(
      () => h.api.assertWithdrawChallengeFields(fields, { ...fields, [field]: value }),
      new RegExp(`Withdrawal ${field} does not match the signed challenge`),
    );
  }

  assert.throws(
    () => h.api.verifyWithdrawSignature(
      "0x2222222222222222222222222222222222222222",
      "0x00",
      { ...fields, recipient: "0x3333333333333333333333333333333333333333" },
    ),
    /does not match the signed challenge/,
  );
});
