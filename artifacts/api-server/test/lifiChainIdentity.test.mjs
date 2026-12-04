import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProviderChain, selectChainToken } from "../src/lib/lifiChainIdentity.ts";

const aliases = { ETHEREUM: { key: "eth" }, BASE: { key: "bas" }, BAS: { key: "bas" } };
const usdc = [{ chain: "eth", address: "ethereum-usdc" }, { chain: "bas", address: "base-usdc" }];

test("explicit Base aliases select the Base token, not Ethereum", () => {
  const chain = normalizeProviderChain("base", aliases);
  assert.equal(chain, "bas");
  assert.equal(selectChainToken(usdc, chain)?.address, "base-usdc");
});

test("unregistered chain never falls back to another token", () => {
  assert.equal(selectChainToken(usdc, normalizeProviderChain("sol", aliases)), null);
});

test("legacy no-chain lookup remains possible for read-only discovery", () => {
  assert.equal(selectChainToken(usdc)?.address, "ethereum-usdc");
});

test("unknown assets fail closed", () => {
  assert.equal(selectChainToken(undefined, "eth"), null);
  assert.equal(selectChainToken([], "eth"), null);
});
