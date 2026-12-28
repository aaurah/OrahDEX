import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  chainIdentityResponse,
  configuredRpcProvider,
  createRpcCascade,
  RPC_PROVIDER_TIMEOUT_MS,
  withConfiguredProvider,
} from "../src/lib/rpcCascade.mjs";
import { rpcProxyDecision } from "../src/lib/rpcProxyPolicy.mjs";

const ok = (result) => ({
  status: 200,
  json: async () => ({ jsonrpc: "2.0", id: 1, result }),
});
const status = (code) => ({ status: code, json: async () => ({}) });

test("public pool is isolated from settlement ETH_RPC_URL (RPC-03)", () => {
  const providers = withConfiguredProvider(
    1,
    [
      { name: "alchemy", url: "https://eth-mainnet.g.alchemy.com/v2/KEY" },
      { name: "public", url: "https://ethereum.publicnode.com" },
    ],
    { ETH_RPC_URL: "https://ethereum-rpc.publicnode.com" },
  );
  assert.deepEqual(providers.map((p) => p.name), ["alchemy", "public"]);
  const withPublic = withConfiguredProvider(1, providers,
    { PUBLIC_ETH_RPC_URL: "https://public-pool.example" });
  assert.equal(withPublic[0].name, "public-configured");
});

test("configured RPC rejects non-https and credentialed URLs, dedupes exact repeats", () => {
  assert.equal(configuredRpcProvider(1, { ETH_RPC_URL: "http://example.com" }), null);
  assert.equal(configuredRpcProvider(1, { ETH_RPC_URL: "https://user:pass@example.com" }), null);
  assert.equal(configuredRpcProvider(1, { ETH_RPC_URL: "not a url" }), null);
  assert.equal(configuredRpcProvider(999, { ETH_RPC_URL: "https://example.com" }), null);
  const providers = withConfiguredProvider(
    8453,
    [{ name: "public", url: "https://base.publicnode.com" }],
    { BASE_RPC_URL: "https://base.publicnode.com" },
  );
  assert.deepEqual(providers, [], "settlement URL removed from public pool");
});

test("429 circuit-breaks the provider for the cooldown, then it is retried", async () => {
  let clock = 1_000_000;
  const calls = [];
  const { cascadeRpc } = createRpcCascade({
    now: () => clock,
    cooldownMs: 60_000,
    fetchImpl: async (url) => {
      calls.push(url);
      return url.includes("alchemy") ? status(429) : ok("0x1");
    },
  });
  const providers = [
    { name: "alchemy", url: "https://alchemy.example/KEY" },
    { name: "public", url: "https://public.example" },
  ];
  const body = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] };

  const first = await cascadeRpc("1", providers, body);
  assert.equal(first.provider, "public");
  assert.deepEqual(first.attempts, ["alchemy", "public"]);

  const second = await cascadeRpc("1", providers, body);
  assert.equal(second.provider, "public");
  assert.deepEqual(second.attempts, ["public"], "rate-limited provider skipped in cooldown");
  assert.deepEqual(second.skipped, ["alchemy"]);
  assert.equal(calls.filter((u) => u.includes("alchemy")).length, 1);

  clock += 60_001;
  const third = await cascadeRpc("1", providers, body);
  assert.deepEqual(third.attempts, ["alchemy", "public"], "provider retried after cooldown");
});

test("JSON-RPC rate-limit errors also circuit-break; ordinary errors do not", async () => {
  const calls = [];
  const { cascadeRpc } = createRpcCascade({
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes("limited")) {
        return {
          status: 200,
          json: async () => ({ error: { code: 429, message: "Too many requests" } }),
        };
      }
      return ok("0x2");
    },
  });
  const providers = [
    { name: "limited", url: "https://limited.example" },
    { name: "public", url: "https://public.example" },
  ];
  const body = { method: "eth_call", params: [] };
  await cascadeRpc("1", providers, body);
  const again = await cascadeRpc("1", providers, body);
  assert.deepEqual(again.skipped, ["limited"]);

  // eth_call revert is a caller-level result, returned as-is, no fallback.
  const revert = createRpcCascade({
    fetchImpl: async () => ({
      status: 200,
      json: async () => ({ error: { code: 3, message: "execution reverted" } }),
    }),
  });
  const res = await revert.cascadeRpc("1", providers, body);
  assert.equal(res.body.error.message, "execution reverted");
  assert.deepEqual(res.attempts, ["limited"]);
});

test("fallback still works on 5xx/network failure and all-open fails fast", async () => {
  const { cascadeRpc } = createRpcCascade({
    fetchImpl: async (url) => {
      if (url.includes("down")) throw new TypeError("fetch failed");
      if (url.includes("busy")) return status(503);
      return ok("0x3");
    },
  });
  const res = await cascadeRpc(
    "1",
    [
      { name: "down", url: "https://down.example" },
      { name: "busy", url: "https://busy.example" },
      { name: "public", url: "https://public.example" },
    ],
    { method: "eth_gasPrice", params: [] },
  );
  assert.equal(res.provider, "public");
  assert.deepEqual(res.attempts, ["down", "busy", "public"]);

  const solo = createRpcCascade({ fetchImpl: async () => status(429) });
  await assert.rejects(
    solo.cascadeRpc("1", [{ name: "only", url: "https://only.example" }], {}),
  );
  // Sole provider circuit-open: fail fast, no hammering during cooldown.
  await assert.rejects(
    solo.cascadeRpc("1", [{ name: "only", url: "https://only.example" }], {}),
    (err) => {
      assert.deepEqual(err.attempts, []);
      assert.equal(err.code, "RPC_CIRCUIT_OPEN");
      return true;
    },
  );
});

test("events never carry provider URLs or keys", async () => {
  const events = [];
  const { cascadeRpc } = createRpcCascade({
    onEvent: (e) => events.push(e),
    fetchImpl: async () => {
      throw new Error("connect https://alchemy.example/v2/SECRETKEY failed");
    },
  });
  await assert.rejects(
    cascadeRpc("1", [{ name: "alchemy", url: "https://alchemy.example/v2/SECRETKEY" }], {}),
  );
  assert.equal(events.length, 1);
  assert.ok(!JSON.stringify(events).includes("SECRETKEY"));
  assert.ok(!JSON.stringify(events).includes("alchemy.example"));
});

test("eth_chainId/net_version are never answered synthetically (RPC-01)", () => {
  assert.equal(chainIdentityResponse(1, { id: 7, method: "eth_chainId" }), null);
  assert.equal(chainIdentityResponse(8453, { id: 1, method: "net_version" }), null);
});

test("per-provider timeout is short and read-only allowlist/gates unchanged", async () => {
  assert.ok(RPC_PROVIDER_TIMEOUT_MS <= 3_000);
  assert.equal(rpcProxyDecision("1", { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"] }).allowed, true);
  assert.equal(rpcProxyDecision("1", { jsonrpc: "2.0", id: 1, method: "eth_call", params: [] }).allowed, false);
  assert.equal(rpcProxyDecision("1", { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [] }).allowed, false);

  const route = await readFile(new URL("../src/routes/quicknode.ts", import.meta.url), "utf8");
  assert.match(route, /evmPublicProviders\(chainId\)/);
  assert.match(route, /expectedChainId: chainId/);
  const pool = await readFile(new URL("../src/lib/publicRpc.ts", import.meta.url), "utf8");
  assert.match(pool, /withPublicProvider\(chainId, list\)/);
  assert.doesNotMatch(route, /logger\.(warn|error)\(\{\s*err[,}]/);
  const cascade = await readFile(new URL("../src/lib/rpcCascade.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(cascade, /console\.(log|warn|error)/);
});
