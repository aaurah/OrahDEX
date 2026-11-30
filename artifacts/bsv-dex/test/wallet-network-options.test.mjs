import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(
  new URL("../src/lib/walletNetworkOptions.ts", import.meta.url),
  "utf8",
);
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });
const plain = (value) => JSON.parse(JSON.stringify(value));

test("all supported network slots remain visible even when no address is linked", () => {
  const options = exports.getWalletNetworkOptions("evm", "0xactive", {});
  assert.deepEqual(plain(options.map(option => option.network)), [
    "evm", "bsv", "btc", "bch", "sol", "tron", "xrp", "ltc", "doge",
  ]);
  assert.equal(options.filter(option => option.address).length, 1);
});

test("the active connector address wins over a stale saved address", () => {
  const [evm] = exports.getWalletNetworkOptions("evm", "0xcurrent", {
    evm: "0xold",
  });
  assert.equal(evm.address, "0xcurrent");
  assert.equal(evm.active, true);
});

test("linked chain accounts stay available while other networks remain unlinked", () => {
  const options = exports.getWalletNetworkOptions("evm", "0xactive", {
    bsv: "1BsvAddress",
    sol: "SoLAddress",
    tron: null,
  });
  assert.equal(options.find(option => option.network === "bsv")?.address, "1BsvAddress");
  assert.equal(options.find(option => option.network === "sol")?.address, "SoLAddress");
  assert.equal(options.find(option => option.network === "tron")?.address, null);
});

test("BSV testnet is represented as the active BSV account", () => {
  const options = exports.getWalletNetworkOptions("bsv-test", "tb1-test-address", {});
  const bsv = options.find(option => option.network === "bsv");
  assert.equal(bsv?.address, "tb1-test-address");
  assert.equal(bsv?.active, true);
});
