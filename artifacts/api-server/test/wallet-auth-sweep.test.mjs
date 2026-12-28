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
    boundedMap: mapExports,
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

test("nonce-keyed wallet challenge storage preserves older entries and refuses at cap", () => {
  const h = harness();
  const store = new h.boundedMap.BoundedMap(10_000);
  const wallet = "0x2222222222222222222222222222222222222222";
  for (let i = 0; i < 20; i++) {
    h.api.storeWalletChallenge(store, `challenge-${i}`, {
      wallet,
      nonce: `challenge-${i}`,
      message: `signed-message-${i}`,
      expiresAt: h.nowSeconds() * 1000 + 60_000,
    });
  }
  assert.throws(
    () => h.api.storeWalletChallenge(store, "challenge-21", {
      wallet,
      nonce: "challenge-21",
      message: "another-message",
      expiresAt: h.nowSeconds() * 1000 + 60_000,
    }),
    /Too many active wallet challenges/,
  );
  const challenges = h.api.getWalletChallenges(store, wallet);
  assert.equal(challenges.length, 20);
  assert.equal(challenges[0][0], "challenge-0");
  assert.equal(challenges[19][0], "challenge-19");
  assert.throws(
    () => h.api.storeWalletChallenge(store, "challenge-0", {
      wallet,
      nonce: "challenge-0",
      message: "replacement-message",
      expiresAt: h.nowSeconds() * 1000 + 60_000,
    }),
    /nonce already exists/,
  );
  assert.equal(h.api.getWalletChallenges(store, wallet)[0][1].message, "signed-message-0");
  assert.throws(
    () => h.api.verifyMatchingWalletChallenge(store, wallet, challenge => {
      throw new Error("signature does not match");
    }),
    /did not match the submitted signature/,
  );
  assert.equal(h.api.getWalletChallenges(store, wallet).length, 20);
  h.api.verifyMatchingWalletChallenge(store, wallet, challenge => {
    if (challenge.nonce !== "challenge-0") throw new Error("signature does not match");
  });
  assert.equal(h.api.getWalletChallenges(store, wallet).length, 19);
});

test("legacy wallet challenge stores now issue by random nonce instead of wallet key", () => {
  const storageAssertions = [
    ["withdrawNonces", /storeWalletChallenge\(withdrawNonces,/, /withdrawNonces\.set\([^\n]*walletAddress/],
    ["exchangeNonces", /storeWalletChallenge\(exchangeNonces,/, /exchangeNonces\.set\([^\n]*walletAddress/],
    ["liquidityNonces", /storeWalletChallenge\(liquidityNonces,/, /liquidityNonces\.set\([^\n]*walletAddress/],
    ["p2pNonces", /storeWalletChallenge\(p2pNonces,/, /p2pNonces\.set\([^\n]*walletAddress/],
    ["bsvOrderNonces", /storeWalletChallenge\(bsvOrderNonces,/, /bsvOrderNonces\.set\([^\n]*walletAddress/],
    ["solOrderNonces", /storeWalletChallenge\(solOrderNonces,/, /solOrderNonces\.set\([^\n]*walletAddress/],
    ["stakeNonces", /storeWalletChallenge\(stakeNonces,/, /stakeNonces\.set\([^\n]*walletAddress/],
  ];
  for (const [name, storagePattern, walletKeyPattern] of storageAssertions) {
    assert.match(authSource, storagePattern, `${name} must use nonce-keyed storage`);
    assert.doesNotMatch(authSource, walletKeyPattern, `${name} must not overwrite a wallet-keyed challenge`);
  }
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
    assert.throws(() => h.api.assertWithdrawChallengeFields(fields, { ...fields, [field]: value }), (error) => {
      assert.equal(
        error.message,
        `Withdrawal ${field} does not match the signed challenge. Request a fresh challenge.`,
      );
      return true;
    });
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
