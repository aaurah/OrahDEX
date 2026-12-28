import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  rpcProxyDecision, rpcMethodCost, createRpcCostLimiter, MAX_RPC_COST,
} from "../src/lib/rpcProxyPolicy.mjs";
import {
  createRpcCascade, readBoundedBody, parseChainAttestation,
  withPublicProvider, withPublicSolanaProvider, endpointIdentity,
  SOLANA_MAINNET_GENESIS_HASH,
} from "../src/lib/rpcCascade.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const req = (method, params = [], id = 1) => ({ jsonrpc: "2.0", id, method, params });
const ADDR = "0x0000000000000000000000000000000000000001";
const HASH = `0x${"ab".repeat(32)}`;
const PUBKEY = "11111111111111111111111111111111";
const allowed = (chain, r) => rpcProxyDecision(chain, r).allowed;

// ── RPC-07: method-specific param schemas ────────────────────────────────────

test("RPC-07 eth_call/estimateGas schema: overrides, unknown keys, gas cap, access list", () => {
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, data: "0x1234" }, "latest"])), true);
  // State override third param refused.
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, data: "0x" }, "latest", { [ADDR]: { balance: "0x1" } }])), false);
  // Unknown call keys / missing destination / both data+input refused.
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, data: "0x", evil: 1 }, "latest"])), false);
  assert.equal(allowed("1", req("eth_call", [{ data: "0x" }, "latest"])), false);
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, data: "0x", input: "0x" }, "latest"])), false);
  // Gas cap and canonical quantities only.
  assert.equal(allowed("1", req("eth_estimateGas", [{ to: ADDR, gas: "0x5f5e100" }])), false); // 100M
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, value: "0x01" }, "latest"])), false);
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, value: 1 }, "latest"])), false);
  // Access list bounds.
  const bigList = Array(101).fill({ address: ADDR, storageKeys: [] });
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, accessList: bigList }, "latest"])), false);
  assert.equal(allowed("1", req("eth_call", [{ to: ADDR, accessList: [{ address: ADDR, storageKeys: [HASH] }] }, "latest"])), true);
  // EIP-1898 block-hash tag is validated, not passed through blind.
  assert.equal(allowed("1", req("eth_getBalance", [ADDR, { blockHash: HASH, requireCanonical: true }])), true);
  assert.equal(allowed("1", req("eth_getBalance", [ADDR, { blockHash: "0xzz" }])), false);
  assert.equal(allowed("1", req("eth_getBalance", [ADDR, { blockNumber: "0x10", blockHash: HASH }])), false);
});

test("RPC-07 point/range schemas for proof, feeHistory, blocks, storage", () => {
  assert.equal(allowed("1", req("eth_getProof", [ADDR, [HASH], "latest"])), true);
  assert.equal(allowed("1", req("eth_getProof", [ADDR, Array(21).fill(HASH), "latest"])), false);
  assert.equal(allowed("1", req("eth_feeHistory", ["0x64", "latest", [25, 50, 75]])), true);
  assert.equal(allowed("1", req("eth_feeHistory", ["0x65", "latest"])), false); // >100 blocks
  assert.equal(allowed("1", req("eth_feeHistory", [100, "latest"])), false); // non-canonical type
  assert.equal(allowed("1", req("eth_feeHistory", ["0xa", "earliest"])), false);
  assert.equal(allowed("1", req("eth_feeHistory", ["0xa", "latest", Array(11).fill(50)])), false);
  assert.equal(allowed("1", req("eth_feeHistory", ["0xa", "latest", [101]])), false);
  assert.equal(allowed("1", req("eth_getBlockByNumber", ["latest", false])), true);
  assert.equal(allowed("1", req("eth_getBlockByNumber", ["latest", "yes"])), false);
  assert.equal(allowed("1", req("eth_getBlockByHash", [HASH, true])), true);
  assert.equal(allowed("1", req("eth_getStorageAt", [ADDR, "0x0", "latest"])), true);
  assert.equal(allowed("1", req("eth_getTransactionReceipt", ["0x1234"])), false);
  assert.equal(allowed("1", req("eth_blockNumber", ["latest"])), false);
  assert.equal(allowed("1", req("web3_sha3", ["0x123"])), false); // odd-length hex
});

test("RPC-07 dynamic block tags cannot widen eth_getLogs", () => {
  const logs = (filter) => allowed("1", req("eth_getLogs", [filter]));
  assert.equal(logs({ fromBlock: "0x100", toBlock: "0x4e8" }), true); // 1000-block span
  assert.equal(logs({ fromBlock: "0x100", toBlock: "0x4e9" }), false);
  // The old bypass: numeric -> latest spanned the whole chain.
  assert.equal(logs({ fromBlock: "0x0", toBlock: "latest" }), false);
  assert.equal(logs({ fromBlock: "earliest", toBlock: "latest" }), false);
  assert.equal(logs({ fromBlock: "latest", toBlock: "pending" }), false);
  assert.equal(logs({ fromBlock: "safe", toBlock: "finalized" }), false);
  assert.equal(logs({ fromBlock: "latest", toBlock: "latest" }), true);
  assert.equal(logs({}), true); // defaults to latest..latest
  assert.equal(logs({ blockHash: HASH }), true);
  assert.equal(logs({ blockHash: HASH, fromBlock: "0x0" }), false);
  // Address/topic fan-out bounds.
  assert.equal(logs({ address: Array(11).fill(ADDR) }), false);
  assert.equal(logs({ topics: [HASH, null, [HASH, HASH]] }), true);
  assert.equal(logs({ topics: [HASH, HASH, HASH, HASH, HASH] }), false);
  assert.equal(logs({ topics: [[...Array(11).fill(HASH)]] }), false);
  assert.equal(logs({ fromBlock: "0x10", toBlock: "0x10", unknown: 1 }), false);
});

test("RPC-07 Solana expensive-method schemas", () => {
  const sol = (method, params) => allowed("solana", req(method, params));
  // getProgramAccounts: filter mandatory.
  assert.equal(sol("getProgramAccounts", [PUBKEY]), false);
  assert.equal(sol("getProgramAccounts", [PUBKEY, {}]), false);
  assert.equal(sol("getProgramAccounts", [PUBKEY, { filters: [{ dataSize: 165 }] }]), true);
  assert.equal(sol("getProgramAccounts", [PUBKEY, { filters: [{ memcmp: { offset: 0, bytes: PUBKEY } }] }]), true);
  assert.equal(sol("getProgramAccounts", [PUBKEY, { filters: Array(5).fill({ dataSize: 1 }) }]), false);
  // getBlocks: end slot mandatory and range bounded.
  assert.equal(sol("getBlocks", [100]), false);
  assert.equal(sol("getBlocks", [100, 200]), true);
  assert.equal(sol("getBlocks", [100, 201]), false);
  // Token-account scans need exactly one selector.
  assert.equal(sol("getTokenAccountsByOwner", [PUBKEY, {}]), false);
  assert.equal(sol("getTokenAccountsByOwner", [PUBKEY, { mint: PUBKEY, programId: PUBKEY }]), false);
  assert.equal(sol("getTokenAccountsByOwner", [PUBKEY, { mint: PUBKEY }]), true);
  // Config objects: unknown keys and bad values refused.
  assert.equal(sol("getAccountInfo", [PUBKEY, { commitment: "finalized", evil: 1 }]), false);
  assert.equal(sol("getAccountInfo", [PUBKEY, { commitment: "yolo" }]), false);
  assert.equal(sol("getAccountInfo", [PUBKEY, { dataSlice: { offset: 0, length: 99999 } }]), false);
  assert.equal(sol("getMultipleAccounts", [[PUBKEY, "not-a-pubkey!!"]]), false);
  assert.equal(sol("getMultipleAccounts", [[PUBKEY]]), true);
  assert.equal(sol("getSignaturesForAddress", [PUBKEY, { limit: 101 }]), false);
  assert.equal(sol("getSlotLeaders", [100, 101]), false);
  assert.equal(sol("simulateTransaction", ["aGVsbG8=", { sigVerify: true }]), true);
  assert.equal(sol("simulateTransaction", ["aGVsbG8=", { accounts: { addresses: Array(21).fill(PUBKEY) } }]), false);
  assert.equal(sol("getBlock", [123, { transactionDetails: "full" }]), true);
  assert.equal(sol("getBlock", ["123"]), false);
  assert.equal(sol("getGenesisHash", []), true);
  assert.equal(sol("getGenesisHash", [{}]), false);
});

test("RPC-07 strict request shape and weighted cost budget", () => {
  // Named params, extra keys, duplicate batch ids refused.
  assert.equal(allowed("1", { jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: { address: ADDR } }), false);
  assert.equal(allowed("1", { ...req("eth_blockNumber"), extra: 1 }), false);
  assert.equal(rpcProxyDecision("1", [req("eth_blockNumber", [], 7), req("eth_chainId", [], 7)]).reason, "duplicate_id");
  // Cost scales with requested work.
  assert.ok(rpcMethodCost("eth_getLogs", [{ fromBlock: "0x0", toBlock: "0x3e8" }])
    > rpcMethodCost("eth_getLogs", [{ fromBlock: "0x0", toBlock: "0x0" }]));
  assert.ok(rpcMethodCost("eth_getBlockByNumber", ["latest", true])
    > rpcMethodCost("eth_getBlockByNumber", ["latest", false]));
  assert.equal(rpcMethodCost("getProgramAccounts", [PUBKEY, { filters: [{ dataSize: 1 }] }]), MAX_RPC_COST);
  // One max-cost method consumes the whole batch budget.
  const batch = [
    req("getProgramAccounts", [PUBKEY, { filters: [{ dataSize: 1 }] }], 1),
    req("getSlot", [], 2),
  ];
  assert.equal(rpcProxyDecision("solana", batch).reason, "cost_budget");
  // Full-transaction blocks: two fit, three do not.
  const blocks = [1, 2, 3].map((id) => req("eth_getBlockByNumber", ["latest", true], id));
  assert.equal(rpcProxyDecision("1", blocks.slice(0, 2)).allowed, true);
  assert.equal(rpcProxyDecision("1", blocks).reason, "cost_budget");
});

test("RPC-07 per-client rolling weighted budget", () => {
  let clock = 1_000;
  const limiter = createRpcCostLimiter({ budget: 100, windowMs: 60_000, now: () => clock });
  assert.equal(limiter.charge("1.2.3.4", 60).allowed, true);
  assert.equal(limiter.charge("1.2.3.4", 41).allowed, false);
  assert.equal(limiter.charge("5.6.7.8", 41).allowed, true); // per-key
  clock += 60_001;
  assert.equal(limiter.charge("1.2.3.4", 41).allowed, true); // window reset
});

// ── RPC-08: streamed, byte-counted, aborting response reads ─────────────────

function streamResponse(chunks, { headers = {}, onPull = () => {}, onCancel = () => {} } = {}) {
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      onPull(i);
      if (i >= chunks.length) { controller.close(); return; }
      controller.enqueue(new TextEncoder().encode(chunks[i++]));
    },
    cancel() { onCancel(); },
  });
  return {
    status: 200,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body,
    // Buffer-then-check would call this; streaming must not.
    text: async () => { throw new Error("text() must not be used for streamed bodies"); },
  };
}

test("RPC-08 chunked body counted as it streams and aborted over limit", async () => {
  let pulls = 0;
  let cancelled = false;
  let aborted = false;
  const chunks = Array(100).fill("x".repeat(100));
  const res = streamResponse(chunks, {
    onPull: () => { pulls++; },
    onCancel: () => { cancelled = true; },
  });
  await assert.rejects(
    readBoundedBody(res, 1_000, () => { aborted = true; }),
    (err) => err.code === "RPC_RESPONSE_TOO_LARGE",
  );
  assert.equal(cancelled, true);
  assert.equal(aborted, true);
  assert.ok(pulls < 100, `stream stopped early (pulls=${pulls}), not buffered whole`);
});

test("RPC-08 compressed bodies counted decompressed; declared length not trusted", async () => {
  // Small wire length, gzip encoding: decoded stream is what counts.
  const res = streamResponse(["y".repeat(600), "y".repeat(600)], {
    headers: { "content-length": "50", "content-encoding": "gzip" },
  });
  await assert.rejects(readBoundedBody(res, 1_000), (err) => err.code === "RPC_RESPONSE_TOO_LARGE");
  // Uncompressed declared length over limit: refused before reading.
  let pulls = 0;
  const declared = streamResponse(["z".repeat(10)], {
    headers: { "content-length": "5000" },
    onPull: () => { pulls++; },
  });
  await assert.rejects(readBoundedBody(declared, 1_000), (err) => err.code === "RPC_RESPONSE_TOO_LARGE");
  assert.equal(pulls, 0);
});

test("RPC-08 under-limit stream parses; limit is bytes not chars", async () => {
  const ok = streamResponse(['{"jsonrpc":"2.0",', '"id":1,"result":"0x1"}']);
  assert.equal(JSON.parse(await readBoundedBody(ok, 1_000)).result, "0x1");
  // "é" is 2 UTF-8 bytes: 600 chars = 1200 bytes > 1000 limit.
  const wide = streamResponse(["é".repeat(600)]);
  await assert.rejects(readBoundedBody(wide, 1_000), (err) => err.code === "RPC_RESPONSE_TOO_LARGE");
});

// ── RPC-09: sibling isolation ────────────────────────────────────────────────

test("RPC-09 pool isolation is by endpoint identity incl. trailing slash", () => {
  assert.equal(endpointIdentity("https://rpc.example/key/"), endpointIdentity("https://rpc.example/key"));
  const pool = withPublicProvider(1, [
    { name: "quicknode", url: "https://settlement.example/key/" },
    { name: "public", url: "https://public.example" },
  ], { ETH_RPC_URL: "https://settlement.example/key" });
  assert.deepEqual(pool.map((p) => p.name), ["public"]);
  // Solana: settlement identity (SOLANA_RPC_URL and QN_SOL_ENDPOINT) excluded.
  const solPool = withPublicSolanaProvider([
    { name: "quicknode", url: "https://qn-sol.example/key" },
    { name: "alchemy", url: "https://alchemy.example/key" },
    { name: "public", url: "https://api.mainnet-beta.solana.com" },
  ], { QN_SOL_ENDPOINT: "https://qn-sol.example/key/", SOLANA_RPC_URL: "https://alchemy.example/key" });
  assert.deepEqual(solPool.map((p) => p.name), ["public"]);
  const withPublic = withPublicSolanaProvider(solPool, {
    PUBLIC_SOLANA_RPC_URL: "https://public-sol.example",
    SOLANA_RPC_URL: "https://settlement.example",
  });
  assert.equal(withPublic[0].name, "public-configured");
});

test("RPC-09 pairRoutes and swap price use public pool + shared cascade only", () => {
  const pair = read("../src/routes/pairRoutes.ts");
  assert.match(pair, /createPublicEvmReadClient\(1\)/);
  assert.doesNotMatch(pair, /publicClient\(\)/);
  assert.doesNotMatch(pair, /ETH_RPC_URL/);
  for (const call of [
    "getActiveEthereumOrderbookPairs(publicClient)",
    "getDeployedOrderbookEscrowConfig(publicClient)",
    "getEvmOrderbookEscrowConfig(publicClient)",
    "verifyEthereumMainnetRpc(publicClient)",
    "getVerifiedEthereumOrderbookAsset(from.symbol, publicClient)",
  ]) assert.ok(pair.includes(call), call);

  const route = read("../src/routes/quicknode.ts");
  assert.match(route, /cascadeHttp\(/);
  assert.match(route, /priceLimiter/);
  assert.match(route, /evmPublicProviders\(chainId\)\.filter/);
  assert.doesNotMatch(route, /await fetch\(/);
  assert.doesNotMatch(route, /r\.json\(\)/);
  assert.match(route, /expectedGenesisHash: SOLANA_MAINNET_GENESIS_HASH/);
  assert.match(route, /rpcCostLimiter\.charge/);

  const pool = read("../src/lib/publicRpc.ts");
  assert.match(pool, /withPublicProvider\(chainId, list\)/);
  assert.match(pool, /withPublicSolanaProvider\(list\)/);
  assert.match(pool, /rpcProxyDecision\(String\(chainId\), body\)/);
});

// ── RPC-10: chain attestation ────────────────────────────────────────────────

test("RPC-10 strict attestation parse: match vs wrong vs transient", () => {
  const base = { status: 200, requestId: "orahdex-chain-verify", expectedChainId: 1 };
  const data = (result) => ({ jsonrpc: "2.0", id: "orahdex-chain-verify", result });
  assert.equal(parseChainAttestation({ ...base, data: data("0x1") }).verdict, "match");
  assert.equal(parseChainAttestation({ ...base, data: data("0x2105") }).verdict, "wrong");
  for (const bad of ["1", "0x01", "0x1junk", 1, "0x", null, undefined]) {
    assert.equal(parseChainAttestation({ ...base, data: data(bad) }).verdict, "transient", String(bad));
  }
  assert.equal(parseChainAttestation({ ...base, status: 500, data: data("0x2105") }).verdict, "transient");
  assert.equal(parseChainAttestation({ ...base, status: 429, data: data("0x2105") }).verdict, "transient");
  assert.equal(parseChainAttestation({
    ...base, data: { jsonrpc: "2.0", id: "orahdex-chain-verify", error: { code: -32000, message: "x" } },
  }).verdict, "transient");
  assert.equal(parseChainAttestation({
    ...base, data: { jsonrpc: "2.0", id: "other", result: "0x2105" },
  }).verdict, "transient");
  const sol = { status: 200, requestId: "orahdex-chain-verify", expectedGenesisHash: SOLANA_MAINNET_GENESIS_HASH };
  assert.equal(parseChainAttestation({ ...sol, data: data(SOLANA_MAINNET_GENESIS_HASH) }).verdict, "match");
  assert.equal(parseChainAttestation({ ...sol, data: data(PUBKEY) }).verdict, "wrong");
  assert.equal(parseChainAttestation({ ...sol, data: data("not base58!!") }).verdict, "transient");
});

function jsonResponse(obj, status = 200) {
  return {
    status,
    headers: { get: () => null },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(obj)));
        controller.close();
      },
    }),
  };
}

test("RPC-10 wrong chain quarantined, expires, endpoint-specific", async () => {
  let clock = 1_000_000;
  const probes = [];
  let wrongFixed = false;
  const { cascadeRpc, quarantined } = createRpcCascade({
    now: () => clock,
    quarantineTtlMs: 60_000,
    attestationTtlMs: 60_000,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "eth_chainId") {
        probes.push(url);
        const result = url.includes("wrong") && !wrongFixed ? "0x2105" : "0x1";
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result });
      }
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x10" });
    },
  });
  const wrong = { name: "quicknode", url: "https://wrong.example" };
  const goodSameName = { name: "quicknode", url: "https://good.example" };
  // Quarantined endpoint does not block a same-name different endpoint.
  const res = await cascadeRpc("1", [wrong, goodSameName], req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(res.provider, "quicknode");
  assert.equal(quarantined.size, 1);
  // Within quarantine the wrong endpoint is not re-probed.
  const probesBefore = probes.length;
  await assert.rejects(cascadeRpc("1", [wrong], req("eth_blockNumber"), { expectedChainId: 1 }));
  assert.equal(probes.filter((u) => u.includes("wrong")).length, 1);
  assert.ok(probes.length >= probesBefore);
  // After quarantine expiry (endpoint fixed) it is re-probed and used.
  wrongFixed = true;
  clock += 60_001;
  const recovered = await cascadeRpc("1", [wrong], req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(recovered.body.result, "0x10");
  assert.equal(quarantined.size, 0);
});

test("RPC-10 transient attestation failure never quarantines; attestation expires", async () => {
  let clock = 2_000_000;
  let mode = "error-object";
  let probes = 0;
  const { cascadeRpc, quarantined } = createRpcCascade({
    now: () => clock,
    attestationTtlMs: 60_000,
    transientCooldownMs: 5_000,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "eth_chainId") {
        probes++;
        if (mode === "error-object") {
          return jsonResponse({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "boom" } });
        }
        if (mode === "http500") return jsonResponse({}, 500);
        if (mode === "malformed") return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "1" });
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x1" });
      }
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x10" });
    },
  });
  const provider = [{ name: "only", url: "https://only.example" }];
  for (const m of ["error-object", "http500", "malformed"]) {
    mode = m;
    await assert.rejects(cascadeRpc("1", provider, req("eth_blockNumber"), { expectedChainId: 1 }));
    assert.equal(quarantined.size, 0, `${m} must not quarantine`);
    clock += 5_001; // transient cooldown
  }
  mode = "ok";
  const res = await cascadeRpc("1", provider, req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(res.body.result, "0x10");
  const probesAfterMatch = probes;
  // Attested: no re-probe within TTL…
  await cascadeRpc("1", provider, req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(probes, probesAfterMatch);
  // …but attestation expires and is re-probed.
  clock += 60_001;
  await cascadeRpc("1", provider, req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(probes, probesAfterMatch + 1);
});

test("RPC-10 Solana genesis attestation: wrong genesis quarantined, transient is not", async () => {
  let clock = 3_000_000;
  let genesis = PUBKEY; // well-formed, wrong chain
  const { cascadeRpc, quarantined } = createRpcCascade({
    now: () => clock,
    quarantineTtlMs: 60_000,
    transientCooldownMs: 5_000,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "getGenesisHash") {
        if (genesis === "transient") {
          return jsonResponse({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "x" } });
        }
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result: genesis });
      }
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: 123 });
    },
  });
  const providers = [{ name: "sol", url: "https://sol.example" }];
  const opts = { expectedGenesisHash: SOLANA_MAINNET_GENESIS_HASH };
  await assert.rejects(cascadeRpc("solana", providers, req("getSlot"), opts));
  assert.equal(quarantined.size, 1);
  genesis = SOLANA_MAINNET_GENESIS_HASH;
  clock += 60_001;
  const res = await cascadeRpc("solana", providers, req("getSlot"), opts);
  assert.equal(res.body.result, 123);
  assert.equal(quarantined.size, 0);
});

test("RPC-09 cascadeHttp shares attestation, circuits and size bound", async () => {
  let clock = 4_000_000;
  const seen = [];
  const { cascadeHttp, cascadeRpc } = createRpcCascade({
    now: () => clock,
    maxResponseBytes: 200,
    fetchImpl: async (url, init) => {
      seen.push([url, init.method]);
      if (init.method === "POST") {
        const body = JSON.parse(init.body);
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x1" });
      }
      if (url.includes("big")) {
        return {
          status: 200, headers: { get: () => null },
          body: new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode("x".repeat(500))); c.close(); },
          }),
        };
      }
      return jsonResponse({ price: "1" });
    },
  });
  const providers = [{ name: "quicknode", url: "https://qn.example/key" }];
  const res = await cascadeHttp("1", providers, "/addon/614/swap/v1/price?sellToken=ETH",
    { expectedChainId: 1 });
  assert.equal(res.body.price, "1");
  assert.ok(seen.some(([u, m]) => m === "POST"), "attestation probe ran");
  assert.ok(seen.some(([u]) => u === "https://qn.example/key/addon/614/swap/v1/price?sellToken=ETH"));
  // Oversize price body is stream-aborted, same bound as RPC.
  await assert.rejects(
    cascadeHttp("1", [{ name: "quicknode", url: "https://big.example" }], "/addon/614/swap/v1/price",
      { expectedChainId: 1 }),
  );
  // Shared circuit: a 429 on the RPC path also opens the price path.
  const limited = createRpcCascade({
    now: () => clock,
    fetchImpl: async (_url, init) => {
      if (init.method === "POST") {
        const body = JSON.parse(init.body);
        if (body.method === "eth_chainId") {
          return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x1" });
        }
      }
      return { status: 429, headers: { get: () => null }, body: null };
    },
  });
  await assert.rejects(limited.cascadeRpc("1", providers, req("eth_blockNumber"), { expectedChainId: 1 }));
  await assert.rejects(
    limited.cascadeHttp("1", providers, "/addon/614/swap/v1/price", { expectedChainId: 1 }),
    (err) => err.code === "RPC_CIRCUIT_OPEN",
  );
  void cascadeRpc;
});

test("CodeQL endpoint key: opaque ID, rotation re-probes, key material never stored", async () => {
  // Source guard: endpoint identity (may embed an API key) is never
  // hashed at all — no fast hash, no HMAC sink for CodeQL to flag.
  const source = read("../src/lib/rpcCascade.mjs");
  assert.equal(source.includes("createHash"), false);
  assert.equal(source.includes("createHmac"), false);
  assert.match(source, /endpointIds\.get\(identity\)/);

  let probes = 0;
  const events = [];
  const { cascadeRpc, attestedUntil, quarantined } = createRpcCascade({
    attestationTtlMs: 60_000,
    onEvent: (e) => events.push(e),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === "eth_chainId") {
        probes++;
        return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x1" });
      }
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x10" });
    },
  });
  const secretA = "test-key-material-alpha";
  const secretB = "test-key-material-beta";
  const providerA = [{ name: "alchemy", url: `https://eth.example/v2/${secretA}` }];
  const providerB = [{ name: "alchemy", url: `https://eth.example/v2/${secretB}` }];

  await cascadeRpc("1", providerA, req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(probes, 1);
  // Same endpoint within TTL: attestation reused, no re-probe.
  await cascadeRpc("1", providerA, req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(probes, 1);
  // Rotated endpoint URL (new embedded key): prior attestation must not
  // carry over — the new endpoint is probed again.
  await cascadeRpc("1", providerB, req("eth_blockNumber"), { expectedChainId: 1 });
  assert.equal(probes, 2);

  // Stored keys are opaque sequential IDs and contain neither the
  // endpoint host nor the embedded key material; events stay log-safe.
  const stored = [...attestedUntil.keys(), ...quarantined];
  assert.equal(stored.length, 2);
  for (const key of stored) {
    assert.match(key, /^1:alchemy:\d+$/);
    assert.equal(key.includes(secretA), false);
    assert.equal(key.includes(secretB), false);
    assert.equal(key.includes("eth.example"), false);
  }
  assert.equal(JSON.stringify(events).includes(secretA), false);
  assert.equal(JSON.stringify(events).includes(secretB), false);
});
