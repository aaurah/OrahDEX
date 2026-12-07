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
    sweep: () => vm.runInContext("sweep()", context, { timeout: 100 }),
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
