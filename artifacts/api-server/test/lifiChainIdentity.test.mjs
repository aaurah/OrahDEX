import test from "node:test";
import assert from "node:assert/strict";
import { normalizeProviderChain, selectChainToken } from "../src/lib/lifiChainIdentity.ts";

const aliases = { ETHEREUM: { key: "eth", id: 1 }, BASE: { key: "bas", id: 8453 }, BAS: { key: "bas", id: 8453 } };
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

test("wallet chain IDs and CAIP references select the intended network", () => {
  assert.equal(normalizeProviderChain("8453", aliases), "bas");
  assert.equal(normalizeProviderChain("eip155:8453", aliases), "bas");
  assert.equal(selectChainToken(usdc, normalizeProviderChain("8453", aliases))?.address, "base-usdc");
  assert.equal(selectChainToken(usdc, normalizeProviderChain("eip155:99999", aliases)), null);
});
