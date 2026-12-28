import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeSimpleSwapCurrency, dedupeCatalogCoins, catalogPairCandidates, pickUsdPrice,
} from "../src/lib/catalogUsdSync.mjs";
import { rpcProxyDecision } from "../src/lib/rpcProxyPolicy.mjs";
import { createRpcCascade, withPublicProvider, chainIdentityResponse } from "../src/lib/rpcCascade.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const req = (method, params = []) => ({ jsonrpc: "2.0", id: 1, method, params });

test("CT-01/05 same symbol distinct ticker/contract stay distinct, unverified", () => {
  const a = normalizeSimpleSwapCurrency({ symbol: "usdterc20", name: "Tether", contract_address: "0xAAAA" });
  const b = normalizeSimpleSwapCurrency({ symbol: "usdtfake", name: "Fake", network: "ERC20", contract_address: "0xBBBB" });
  assert.notEqual(a.assetId, b.assetId);
  assert.equal(a.settlementVerified, false);
  assert.match(a.identityStatus, /unverified/);
  const { coins, quarantined } = dedupeCatalogCoins([a, { ...a, symbol: "EVIL" }, b]);
  assert.deepEqual(coins.map(c => c.assetId), [b.assetId]);
  assert.equal(quarantined.length, 2);
});

test("CT-04 generated pairs are candidates, never executable", () => {
  const coin = normalizeSimpleSwapCurrency({ symbol: "eth", name: "Ethereum" });
  const pairs = catalogPairCandidates([coin]);
  assert.ok(pairs.length > 0);
  assert.ok(pairs.every(p => p.classification === "generated_candidate" && !p.executable && !p.identityVerified));
});

test("CT-03/06 observed stable price wins; nominal peg is stale-labelled or refused", () => {
  const now = Date.now();
  const observed = pickUsdPrice("USDT", [{ source: "gate", prices: { USDT: 0.92 }, asOf: now }], { now });
  assert.equal(observed.price, 0.92); assert.equal(observed.observed, true); assert.equal(observed.stale, false);
  const nominal = pickUsdPrice("USDT", [], { now });
  assert.equal(nominal.price, 1); assert.equal(nominal.nominal, true); assert.equal(nominal.stale, true);
  assert.equal(pickUsdPrice("USDT", [], { now, allowNominal: false }), null);
  assert.equal(pickUsdPrice("NOPE", [], { now }), null);
});

test("CT-02/07 sync is transactional, advisory-locked, admin+cooldown gated", () => {
  const sync = read("../src/lib/catalogSync.ts");
  assert.match(sync, /BEGIN/); assert.match(sync, /pg_advisory_xact_lock/);
  assert.match(sync, /ROLLBACK/); assert.match(sync, /coin_catalog_v2/);
  assert.match(sync, /CATALOG_SYNC_COOLDOWN_MS/);
  const route = read("../src/routes/catalog.ts");
  assert.match(route, /router\.post\("\/catalog\/sync", requireCatalogSyncToken/);
  assert.match(route, /lastPrice: baseRef && quoteRef \?/);
  assert.match(route, /: null,/);
});

test("RPC-02/05 strict schema, supported chain, cost and params bounds", () => {
  assert.equal(rpcProxyDecision("1", req("eth_call", [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"])).allowed, true);
  assert.equal(rpcProxyDecision("1", req("eth_call", [{ to: "0x0", data: "0x" }, "latest"])).allowed, false);
  assert.equal(rpcProxyDecision("999", req("eth_blockNumber")).reason, "unsupported_chain");
  assert.equal(rpcProxyDecision("1abc", req("eth_blockNumber")).allowed, false);
  assert.equal(rpcProxyDecision("1", { method: "eth_blockNumber" }).allowed, false);
  assert.equal(rpcProxyDecision("1", { jsonrpc: "1.0", id: 1, method: "eth_blockNumber", params: [] }).allowed, false);
  assert.equal(rpcProxyDecision("1", [req("eth_blockNumber"), req("eth_sendRawTransaction")]).allowed, false);
  assert.equal(rpcProxyDecision("1", [req("eth_getLogs", [{ fromBlock: "0x0", toBlock: "0x10000" }])]).allowed, false);
  assert.equal(rpcProxyDecision("1", [1, 2, 3].map(id => (
    { ...req("eth_getLogs", [{ fromBlock: "0x0", toBlock: "0x10" }]), id }))).reason, "cost_budget");
  assert.equal(rpcProxyDecision("solana", req("getMultipleAccounts", [Array(21).fill("x")])).allowed, false);
});

test("RPC-03 public pool excludes settlement endpoint by URL identity", () => {
  const providers = [{ name: "alchemy", url: "https://a.example" }, { name: "public", url: "https://p.example" }];
  const pool = withPublicProvider(1, providers, { ETH_RPC_URL: "https://a.example" });
  assert.deepEqual(pool.map(p => p.name), ["public"]);
  const pool2 = withPublicProvider(1, providers, {
    ETH_RPC_URL: "https://settlement.example", PUBLIC_ETH_RPC_URL: "https://settlement.example",
  });
  assert.ok(!pool2.some(p => p.url.includes("settlement")));
});

test("RPC-01/04/06 wrong-chain quarantined, circuits fail fast, size bounded", async () => {
  assert.equal(chainIdentityResponse(1, req("eth_chainId")), null);
  const calls = [];
  const { cascadeRpc } = createRpcCascade({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body); calls.push([url, body.method]);
      const result = body.method === "eth_chainId"
        ? (url.includes("wrong") ? "0x2105" : "0x1") : "0x10";
      return { status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: body.id, result }) };
    },
  });
  const res = await cascadeRpc("1", [
    { name: "wrong", url: "https://wrong.example" },
    { name: "good", url: "https://good.example" },
  ], req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(res.provider, "good");
  assert.ok(!calls.some(([u, m]) => u.includes("wrong") && m === "eth_blockNumber"));

  const limited = createRpcCascade({
    fetchImpl: async () => ({ status: 429, text: async () => "{}" }),
  });
  await assert.rejects(limited.cascadeRpc("1", [{ name: "only", url: "https://x.example" }], req("eth_blockNumber")));
  await assert.rejects(
    limited.cascadeRpc("1", [{ name: "only", url: "https://x.example" }], req("eth_blockNumber")),
    (err) => err.code === "RPC_CIRCUIT_OPEN" && err.attempts.length === 0,
  );

  const big = createRpcCascade({
    maxResponseBytes: 10,
    fetchImpl: async () => ({ status: 200, text: async () => "x".repeat(100) }),
  });
  await assert.rejects(big.cascadeRpc("1", [{ name: "big", url: "https://b.example" }], req("eth_blockNumber")));
});
