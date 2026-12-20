import assert from "node:assert/strict";
import test from "node:test";
import { getOrderbookConfig, type OrderbookEnv } from "../src/orders.ts";

// Every RPC/database response is an offline fixture. These tests do not
// attest to a live contract, authorize settlement or move any funds.
const previousFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = previousFetch; });
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
function fixture(overrides: Record<string, string> = {}, unresolved = 0) {
  const calls: string[] = [];
  const results: Record<string, string> = {
    eth_chainId: "0x1",
    eth_getCode: "0x6000",
    eth_call: word(10n),
    eth_gasPrice: "0x1",
    eth_getBalance: "0x1000000000000",
    ...overrides,
  };
  globalThis.fetch = async (input, init) => {
    const incoming = input instanceof Request ? input : new Request(input, init);
    assert.equal(incoming.url, "https://rpc.fixture.invalid/");
    const request = await incoming.json() as { id: number; method: string; params?: Array<{ data?: string }> };
    calls.push(request.method);
    assert.ok(Object.hasOwn(results, request.method), `Only fixture read methods allowed: ${request.method}`);
    // eth_call answers depend on the selector: feeBps=10, paused=false,
    // owner=non-zero, isRelayer=true. A single word is not a valid bool.
    let result = results[request.method];
    if (request.method === "eth_call") {
      const selector = String(request.params?.[0]?.data ?? "").slice(0, 10);
      result = selector === "0x5c975abb" ? word(0n)
        : selector === "0x8da5cb5b" ? word(BigInt(`0x${"3".repeat(40)}`))
        : selector === "0x541d5548" ? word(1n)
        : (overrides.eth_call ?? word(10n));
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  const env = {
    // Deterministic test-only key, never used against any real network.
    EVM_ORDERBOOK_RELAYER_KEY: `0x${"1".repeat(64)}`,
    EVM_ORDERBOOK_ESCROW_ENABLED: "true",
    EVM_ORDERBOOK_MATCHING_ENABLED: "true",
    EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
    EVM_ORDERBOOK_ESCROW_ETH: `0x${"2".repeat(40)}`,
    EVM_ORDERBOOK_ESCROW_ETH_DEPLOY_BLOCK: "100",
    ETH_RPC_URL: "https://rpc.fixture.invalid",
    DB: {
      prepare: (sql: string) => {
        assert.match(sql, /^SELECT COUNT/);
        return { first: async () => ({ count: unresolved }) };
      },
    },
  } as unknown as OrderbookEnv;
  return { env, calls };
}

test("MOCK: incomplete setup reports all public blockers without probing any RPC", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw Error("Unexpected network"); };
  const config = await getOrderbookConfig({ DB: {} as D1Database });
  assert.equal(config.available, false);
  assert.equal(config.blockers.length, 6);
  assert.deepEqual(config.supportedPairs, []);
  assert.equal(calls, 0);
});

test("MOCK: passing read-only probes cannot activate the independent Cloudflare matcher", async () => {
  const { env, calls } = fixture();
  const config = await getOrderbookConfig(env);
  assert.equal(config.available, false);
  assert.equal(config.chainId, 1);
  assert.equal(config.backend, "cloudflare-orderbook");
  assert.deepEqual(config.supportedPairs, []);
  assert.equal(config.blockers[0]?.code, "matching_disabled");
  assert.ok(calls.includes("eth_chainId"));
});

for (const [name, rpc, code] of [
  ["wrong RPC chain", { eth_chainId: "0xaa36a7" }, "rpc_wrong_chain"],
  ["missing deployed code", { eth_getCode: "0x" }, "escrow_code_missing"],
  ["unsupported fee", { eth_call: word(201n) }, "escrow_fee_unsupported"],
  ["insufficient gas reserve", { eth_getBalance: "0x0" }, "relayer_gas_insufficient"],
] as const) {
  test(`MOCK: ${name} cannot enable trading`, async () => {
    const { env } = fixture(rpc);
    const config = await getOrderbookConfig(env);
    assert.equal(config.available, false);
    assert.deepEqual(config.supportedPairs, []);
    assert.equal(config.blockers[0]?.code, code);
  });
}

test("MOCK: unresolved settlement keeps trading disabled", async () => {
  const { env } = fixture({}, 1);
  const config = await getOrderbookConfig(env);
  assert.equal(config.available, false);
  assert.equal(config.blockers[0]?.code, "settlements_need_review");
});

test("MOCK: verification errors never expose raw URLs or credential-bearing errors", async () => {
  const { env } = fixture();
  env.DB.prepare = () => { throw Error("offline-secret-error-marker https://rpc.fixture.invalid"); };
  const config = await getOrderbookConfig(env);
  assert.equal(config.available, false);
  assert.equal(config.blockers[0]?.code, "verification_failed");
  assert.doesNotMatch(JSON.stringify(config), /offline-secret-error-marker|rpc\.fixture\.invalid/);
});

test("MOCK: mainnet approval cannot be inferred from valid-looking contract or relayer settings", async () => {
  const { env, calls } = fixture();
  delete env.EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED;
  const config = await getOrderbookConfig(env);
  assert.equal(config.available, false);
  assert.equal(config.blockers[0]?.code, "mainnet_not_approved");
  assert.equal(calls.length, 0);
});
