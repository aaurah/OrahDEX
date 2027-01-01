import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyServerQuote, validateProviderSwapEnvelope, validateProviderSwapRequest,
  createProviderSwap, createMemoryProviderSwapStore, PROVIDER_SWAP_SUPPORTED,
} from "../src/lib/providerSwapExecution.mjs";
import {
  createJournalProviderSwapStore, createProviderSwapAdapters,
  executeProviderSwapIntent, providerSwapIntentStatus, PROVIDER_SWAP_KEY_NAMES,
} from "../src/lib/providerSwapJournal.mjs";
import { providerSwapExecutionDecision, spotReadinessGate } from "../src/lib/spotTradingFlags.mjs";

const NOW = 1_800_000_000_000;
const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01,
  recipient: EVM, refundAddress: EVM2, ownerWallet: OWNER,
  idempotencyKey: "f1f5-key-1234567890", minReceived: 29,
  // Client-fabricated quote must be ignored (F3).
  quote: { estimatedOutput: 999999, minAmount: 0, maxAmount: 999, expiresAt: NOW + 99999999 },
};
const serverQuote = async () => ({
  estimatedOutput: 30, minAmount: 0.001, maxAmount: 1, rateId: "rate-1", rateType: "fixed", expiresAt: NOW + 60_000,
});
const envelope = { valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, dailyUsdUsed: 0, env: { PROVIDER_SWAP_WALLET_ALLOWLIST: OWNER, PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20" } };
const openGate = { allowed: true };

function fakeExecutor() {
  const rows = new Map();
  return { rows,
    async insert(row) { if (rows.has(row.idempotencyKey)) return false;
      rows.set(row.idempotencyKey, { ...row, createdAt: new Date(NOW), updatedAt: new Date(NOW) }); return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async updateByKey(k, patch) { rows.set(k, { ...rows.get(k), ...patch }); } };
}
function mockSS(behavior = {}) {
  const calls = [];
  return { calls, clients: { simpleswap: {
    async create(args) { calls.push(args);
      if (behavior.result) return behavior.result;
      return { ok: true, exchange: { id: "ss-1", depositAddress: EVM2, estimatedAmount: 30, binding: { recipient: args.address, refundAddress: args.refundAddress, from: "eth", to: "usdterc20", amountFrom: args.amount } } }; },
    async status() { return { status: "waiting", providerId: "ss-1" }; } } } };
}
const run = (over = {}) => executeProviderSwapIntent({
  gate: openGate, store: createJournalProviderSwapStore(fakeExecutor()),
  adapters: createProviderSwapAdapters(mockSS().clients),
  request: base, quoteProvider: serverQuote, envelope, now: NOW, ...over,
});

test("F2/F1 gate: default OFF, kill beats flip, middleware latent routes never revive", async () => {
  assert.equal(providerSwapExecutionDecision({}).allowed, false);
  assert.equal(providerSwapExecutionDecision({ PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false" }).allowed, false); // PS-ENV preflight/env mandatory
  assert.equal(providerSwapExecutionDecision({ PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false",
      NODE_ENV: "production", BUILD_COMMIT_SHA: "82edc81",
      PROVIDER_SWAP_WALLET_ALLOWLIST: "0x1111111111111111111111111111111111111111",
      PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
      SIMPLESWAP_API_KEY: "present-name-only" }).allowed, false); // H2: schema evidence also required
  assert.equal(providerSwapExecutionDecision({ PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "true" }).code, "SPOT_KILL_SWITCH_ACTIVE");
  // H2: middleware needs live schema evidence; stub the verified decision.
  const mw = (env) => spotReadinessGate(() => env, {
    providerSwapSchemaDecision: async () => providerSwapExecutionDecision(env,
      { schemaReady: true, settlementSchemaReady: true }) });
  const drive = async (gate, path) => { let status = null, nexted = false;
    await gate({ method: "POST", path, body: {} },
      { status(c) { status = c; return { json: () => {} }; } }, () => { nexted = true; });
    return { status, nexted }; };
  const flip = { PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false",
    NODE_ENV: "production", BUILD_COMMIT_SHA: "82edc81",
    PROVIDER_SWAP_WALLET_ALLOWLIST: "0x1111111111111111111111111111111111111111",
    PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
    SIMPLESWAP_API_KEY: "present-name-only" };
  assert.deepEqual(await drive(mw(flip), "/provider-swap/exchange"), { status: null, nexted: true });
  for (const p of ["/swap/execute", "/buy/execute", "/external-swap/execute", "/SWAP//execute"]) {
    assert.equal((await drive(mw(flip), p)).status, 503, p);
  }
  assert.equal((await drive(mw({ ...flip, TRADING_KILL_SWITCH: "true" }), "/provider-swap/exchange")).status, 503);
  assert.equal((await drive(mw({}), "/provider-swap/exchange")).status, 503);
});

test("F3/PS-01 server fixed quote only: client quote ignored, min/max enforced", async () => {
  const { calls, clients } = mockSS();
  const executor = fakeExecutor();
  const res = await run({ store: createJournalProviderSwapStore(executor),
    adapters: createProviderSwapAdapters(clients) });
  assert.equal(res.status, 201);
  assert.equal(res.intent.estimatedOutput, 30);
  assert.equal(calls[0].networkFrom, "ETH"); assert.equal(calls[0].refundAddress, EVM2);
  const row = [...executor.rows.values()][0];
  assert.equal(row.ownerWallet, OWNER); assert.equal(row.amountUsd, "20");
  assert.ok(row.idempotencyKey.startsWith(`${OWNER}:`));
  // Incomplete / below-min quotes reject pre-journal (floating: no rate_id).
  for (const q of [async () => ({ estimatedOutput: 0, minAmount: 0.001, maxAmount: 1 }),
                   async () => ({ estimatedOutput: 30, minAmount: 1, maxAmount: 2 })]) {
    const ex = fakeExecutor();
    const r = await run({ store: createJournalProviderSwapStore(ex), quoteProvider: q });
    assert.equal(r.ok, false); assert.equal(ex.rows.size, 0);
  }
  const bad = await run({ request: { ...base, minReceived: 31 } });
  assert.equal(bad.code, "PROVIDER_SWAP_QUOTE_INVALID");
});

test("F4 SimpleSwap-only (LetsExchange closed), memo coins excluded, extra-id rejected", async () => {
  assert.deepEqual(Object.keys(PROVIDER_SWAP_KEY_NAMES), ["simpleswap", "changenow", "changelly"]);
  for (const coin of ["XRP", "XLM", "ATOM", "TON", "A8"]) assert.ok(!(coin in PROVIDER_SWAP_SUPPORTED), coin);
  for (const venue of ["stealthex", "swapzone", "lifi", "openocean", "letsexchange"]) {
    assert.equal(validateProviderSwapRequest({ ...base, venue }, NOW).code, "PROVIDER_SWAP_VENUE_UNSUPPORTED");
  }
  assert.equal(validateProviderSwapRequest({ ...base, recipientExtraId: "123" }, NOW).code,
    "PROVIDER_SWAP_EXTRA_ID_UNSUPPORTED");
});

test("F5 envelope: allowlist, pair, order+daily caps, owner-namespaced keys", async () => {
  const v = validateProviderSwapRequest(base, NOW).value;
  assert.equal(validateProviderSwapEnvelope({ value: v, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, env: {}, now: NOW }).ok, false);
  assert.equal(validateProviderSwapEnvelope({ value: v, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2600, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, env: envelope.env, now: NOW }).code,
    "PROVIDER_SWAP_ORDER_CAP_EXCEEDED");
  assert.equal(validateProviderSwapEnvelope({ value: v, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, dailyUsdUsed: 40, env: envelope.env, now: NOW }).code,
    "PROVIDER_SWAP_DAILY_CAP_EXCEEDED");
  assert.equal(validateProviderSwapEnvelope({ value: { ...v, coinTo: "BTC" }, valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, env: envelope.env, now: NOW }).code,
    "PROVIDER_SWAP_PAIR_NOT_ALLOWLISTED");
  // Same client key, different owner: separate intent, no read-back.
  const executor = fakeExecutor(); const store = createJournalProviderSwapStore(executor);
  const { clients } = mockSS(); const adapters = createProviderSwapAdapters(clients);
  await run({ store, adapters });
  const other = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const r2 = await run({ store, adapters, request: { ...base, ownerWallet: other },
    envelope: { valuation: { assetIdentity: "simpleswap|ETH|ETH|1|-|18|eth|-", priceId: "ethereum", priceUsd: 2000, observedAt: NOW, source: "coingecko:ethereum", nominal: false }, env: { PROVIDER_SWAP_WALLET_ALLOWLIST: `${OWNER},${other}`, PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20" } } });
  assert.equal(r2.status, 201); assert.equal(executor.rows.size, 2);
  const st = await providerSwapIntentStatus({ store, adapters,
    idempotencyKey: base.idempotencyKey, providerId: "ss-1", ownerWallet: other });
  assert.equal(st.ok, true); // own intent
  const stWrong = await providerSwapIntentStatus({ store, adapters,
    idempotencyKey: base.idempotencyKey, providerId: "ss-1",
    ownerWallet: "0xcccccccccccccccccccccccccccccccccccccccc" });
  assert.equal(stWrong.status, 404);
});

test("F6 definite narrow: 429 unknown, duplicate truthful, output-below-min withheld", async () => {
  for (const [status, code] of [[422, "PROVIDER_SWAP_REJECTED"], [429, "PROVIDER_SWAP_UNKNOWN_SUBMISSION"],
                                [408, "PROVIDER_SWAP_UNKNOWN_SUBMISSION"], [504, "PROVIDER_SWAP_UNKNOWN_SUBMISSION"]]) {
    const { clients } = mockSS({ result: { ok: false, error: "x", status } });
    const executor = fakeExecutor();
    const args = { store: createJournalProviderSwapStore(executor),
      adapters: createProviderSwapAdapters(clients) };
    const r = await run(args); assert.equal(r.code, code, String(status));
    const dup = await run(args);
    assert.equal(dup.ok, false); assert.equal(dup.code, code);
  }
  const low = mockSS({ result: { ok: true, exchange: { id: "ss-9", depositAddress: EVM2, estimatedAmount: 1 } } });
  const r = await run({ adapters: createProviderSwapAdapters(low.clients) });
  assert.equal(r.code, "PROVIDER_SWAP_PROVIDER_RETURN_INVALID");
  assert.equal(r.intent.depositAddress, null);
});

test("F1/F8/F9 source: latent handlers deleted, legacy status off, no creation commission", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const swap = read("../src/routes/swap.ts"), buy = read("../src/routes/buy.ts"),
        le = read("../src/routes/letsexchange.ts");
  for (const src of [swap, buy]) {
    assert.match(src, /PROVIDER_SWAP_ROUTE_DISABLED/);
    assert.doesNotMatch(src, /create(?:CN|SX|Changelly)Exchange\(|leRequest\("\/v1\/transaction", "POST"/);
  }
  assert.match(swap, /PROVIDER_SWAP_LEGACY_STATUS_DISABLED/);
  assert.match(le, /PROVIDER_SWAP_LEGACY_STATUS_DISABLED/);
  assert.doesNotMatch(le, /recordBridgeFee|bridge_pending/);
  assert.match(le, /requireFinancialActionProof/);
  assert.match(le, /quoteProviderForSwap/);
  assert.match(le, /\/provider-swap\/exchange/);
  assert.match(le, /PROVIDER_VENUE_CLOSED/);
  assert.doesNotMatch(le, /best_venue:\s*"cached"|serving cached DB rate/);
  const sql = read("../../../lib/db/drizzle/0005_provider_swap_owner_caps.sql");
  assert.match(sql, /ADD COLUMN IF NOT EXISTS "owner_wallet"/);
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE)\b/i);
});
