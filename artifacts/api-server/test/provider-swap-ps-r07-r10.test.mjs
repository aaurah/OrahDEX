import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  validateProviderSwapRequest, validateProviderSwapEnvelope,
  validateProviderSwapUsdValuation, applyServerQuote,
  providerAssetIdentity, providerAssetIdentityString,
  createMemoryProviderSwapStore, providerSwapFundingDecision,
  getProviderSwapStatus,
} from "../src/lib/providerSwapExecution.mjs";
import {
  createJournalProviderSwapStore, createProviderSwapAdapters,
  executeProviderSwapIntent, providerSwapIntentStatus,
} from "../src/lib/providerSwapJournal.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const assetFrom = providerAssetIdentityString("simpleswap", "ETH", "ETH");
const assetTo = providerAssetIdentityString("simpleswap", "USDT", "ERC20");
const base = {
  venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01,
  recipient: EVM, refundAddress: EVM2, ownerWallet: EVM,
  idempotencyKey: "psr07-key-1234567890", minReceived: 29,
  assetFrom, assetTo,
};
const valuation = (over = {}) => ({
  assetIdentity: assetFrom, priceId: "ethereum", priceUsd: 2500,
  observedAt: NOW, source: "coingecko:ethereum", nominal: false, ...over,
});
const envelope = { valuation: valuation(), env: {
  PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
  PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20,simpleswap:USDT/ERC20>ETH/ETH",
  PROVIDER_SWAP_MAX_ORDER_USD: "25", PROVIDER_SWAP_MAX_DAILY_USD: "50",
} };
const quote = async () => ({ estimatedOutput: 30, minAmount: 0.001, maxAmount: 1,
  rateId: "rate-1", rateType: "fixed", expiresAt: NOW + 60_000 });
function fakeExecutor() {
  const rows = new Map();
  return { rows,
    async insert(row) { if (rows.has(row.idempotencyKey)) return false;
      rows.set(row.idempotencyKey, { ...row, createdAt: new Date(NOW), updatedAt: new Date(NOW) }); return true; },
    async selectByKey(k) { return rows.get(k) ?? null; },
    async selectBySettlementTx(tx) {
      for (const r of rows.values())
        if ([r.payoutTx, r.refundTx].some((t) => t && t.toLowerCase() === String(tx).toLowerCase())) return r;
      return null; },
    async updateByKey(k, patch) { rows.set(k, { ...rows.get(k), ...patch }); } };
}
function clients(status = "waiting") {
  const calls = [];
  return { calls, clients: { simpleswap: {
    async create(args) { calls.push(args);
      return { ok: true, exchange: { id: "ss-1", depositAddress: EVM2, estimatedAmount: 29.5,
        binding: { recipient: args.address, refundAddress: args.refundAddress,
          from: "eth", to: "usdterc20", amountFrom: args.amount } } }; },
    async status() { return { status, providerId: "ss-1", txTo: status === "finished" ? "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" : null, payoutAmount: status === "finished" ? 29.5 : null, recipient: status === "finished" ? EVM : null }; } } } };
}
const run = (over = {}) => executeProviderSwapIntent({
  gate: { allowed: true }, store: createJournalProviderSwapStore(fakeExecutor()),
  adapters: createProviderSwapAdapters(clients().clients),
  request: base, quoteProvider: quote, envelope, now: NOW, ...over,
});

test("PS-R07 exact chain+contract+decimals+provider asset; fake/custom rejected", async () => {
  assert.deepEqual(
    (({ chainId, contractAddress, decimals, providerAsset }) =>
      ({ chainId, contractAddress, decimals, providerAsset }))(
      providerAssetIdentity("simpleswap", "USDT", "ERC20")),
    { chainId: 1, contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
      decimals: 6, providerAsset: "usdterc20" });
  // Fake USDT contract, wrong decimals, wrong chain, generic ticker: all reject.
  for (const bad of [
    assetTo.replace("0xdac17f958d2ee523a2206206994597c13d831ec7",
      "0x000000000000000000000000000000000000dead"),
    assetTo.replace("|6|", "|18|"),
    assetTo.replace("|1|", "|56|"),
    assetTo.replace("usdterc20", "usdt"),
  ]) {
    assert.equal(validateProviderSwapRequest({ ...base, assetTo: bad }, NOW).code,
      "PROVIDER_SWAP_ASSET_IDENTITY_MISMATCH", bad);
  }
  const { calls, clients: c } = clients();
  const ok = await run({ adapters: createProviderSwapAdapters(c) });
  assert.equal(ok.status, 201);
  assert.equal(ok.intent.assetFrom, assetFrom);
  assert.equal(ok.intent.assetTo, assetTo);
  assert.equal(calls[0].assetFrom, assetFrom);
  assert.equal(calls[0].assetTo, assetTo);
});

test("PS-R08 fresh identity-bound observed USD; stale/nominal/depeg fail closed", () => {
  const v = validateProviderSwapRequest(base, NOW).value;
  assert.equal(validateProviderSwapUsdValuation({ value: v, valuation: valuation(), now: NOW }).amountUsd, 25);
  for (const bad of [
    valuation({ observedAt: NOW - 6 * 60_000 }),
    valuation({ observedAt: NOW + 120_000 }),
    valuation({ nominal: true, priceUsd: 1 }),
    valuation({ source: "stablecoin-nominal" }),
    valuation({ assetIdentity: assetTo }),
    valuation({ priceId: "tether" }),
    null,
  ]) {
    assert.equal(validateProviderSwapUsdValuation({ value: v, valuation: bad, now: NOW }).code,
      "PROVIDER_SWAP_USD_VALUATION_UNAVAILABLE", JSON.stringify(bad));
  }
  // Depegged stable: observed price is fresh and identity-bound, still closed.
  const stableReq = { ...base, coinFrom: "USDT", networkFrom: "ERC20",
    coinTo: "ETH", networkTo: "ETH", amount: 25, minReceived: 0.009,
    assetFrom: assetTo, assetTo: assetFrom };
  const sv = validateProviderSwapRequest(stableReq, NOW).value;
  const depeg = { assetIdentity: assetTo, priceId: "tether", priceUsd: 0.97,
    observedAt: NOW, source: "coingecko:tether", nominal: false };
  assert.equal(validateProviderSwapUsdValuation({ value: sv, valuation: depeg, now: NOW }).code,
    "PROVIDER_SWAP_USD_DEPEG");
  assert.equal(validateProviderSwapEnvelope({ value: sv, valuation: depeg,
    env: envelope.env, now: NOW }).code, "PROVIDER_SWAP_USD_DEPEG");
  // Caller-supplied amountUsd is never trusted.
  assert.equal(validateProviderSwapEnvelope({ value: v, amountUsd: 1,
    env: envelope.env, now: NOW }).code, "PROVIDER_SWAP_USD_VALUATION_UNAVAILABLE");
  // Route no longer values stables at nominal $1 / symbol-only market map.
  const route = readFileSync(new URL("../src/routes/letsexchange.ts", import.meta.url), "utf8");
  const handler = route.slice(route.indexOf('router.post("/provider-swap/exchange"'),
    route.indexOf('router.get("/provider-swap/intent-status"'));
  assert.doesNotMatch(handler, /fetchMarketUsdPrices|\? 1 :/);
  assert.match(handler, /providerSwapUsdValuation/);
});

test("PS-R09 created unsettled exposure retained till terminal, then released", async () => {
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${EVM}:created-old`, ownerWallet: EVM,
    amountUsd: 40, state: "created", createdAt: NOW - 72 * 3600_000 });
  const blocked = await store.reserve(
    { idempotencyKey: `${EVM}:new`, ownerWallet: EVM, amountUsd: 25,
      state: "pending_submission", createdAt: NOW },
    { ownerWallet: EVM, amountUsd: 25, maxDailyUsd: 50, now: NOW });
  assert.deepEqual(blocked, { inserted: false, reason: "daily_cap" });

  // Provider-confirmed terminal status closes the journal exposure.
  const ex = fakeExecutor();
  const jstore = createJournalProviderSwapStore(ex);
  const { clients: c } = clients("finished");
  const adapters = createProviderSwapAdapters(c);
  const created = await run({ store: jstore, adapters });
  assert.equal(created.intent.state, "created");
  const st = await providerSwapIntentStatus({ store: jstore, adapters,
    idempotencyKey: base.idempotencyKey, providerId: "ss-1", ownerWallet: EVM,
    verifyEvmTransfer: async () => ({ ok: true, amountRaw: "29500000", confirmations: 3 }) });
  assert.equal(st.intent.state, "terminal_settled");
  assert.equal(st.terminal, true);
  assert.equal(st.funding.allowed, false);
  assert.equal([...ex.rows.values()][0].state, "terminal_settled");
  // DB reserve/daily SQL counts created, excludes only terminal states.
  const db = readFileSync(new URL("../src/lib/providerSwapJournalDb.ts", import.meta.url), "utf8");
  assert.equal(db.match(/not in \('failed_definite','terminal_settled','terminal_failed'\)/g).length, 2);
  assert.doesNotMatch(db, /state\} in \('pending_submission','unknown_submission'\)/);
});

test("PS-R10 provider expiry + explicit signed minReceived; no local/server-derived", async () => {
  // Missing minReceived rejects before quote/journal/provider.
  const { calls, clients: c } = clients();
  const ex = fakeExecutor();
  const noMin = await run({ store: createJournalProviderSwapStore(ex),
    adapters: createProviderSwapAdapters(c), request: { ...base, minReceived: undefined } });
  assert.equal(noMin.code, "PROVIDER_SWAP_MIN_RECEIVED_REQUIRED");
  assert.equal(ex.rows.size, 0); assert.equal(calls.length, 0);
  // applyServerQuote never derives a floor.
  const v = validateProviderSwapRequest(base, NOW).value;
  assert.equal(applyServerQuote({ ...v, clientMinReceived: null },
    { estimatedOutput: 30, minAmount: 0.001, maxAmount: 1, rateId: "r",
      rateType: "fixed", expiresAt: NOW + 60_000 }, NOW).code,
    "PROVIDER_SWAP_MIN_RECEIVED_REQUIRED");
  // Missing provider expiry rejects (no local 60s substitute).
  assert.equal(applyServerQuote(v,
    { estimatedOutput: 30, minAmount: 0.001, maxAmount: 1, rateId: "r",
      rateType: "fixed" }, NOW).code, "PROVIDER_SWAP_QUOTE_INVALID");
  for (const f of ["simpleswap.ts", "changenow.ts", "changelly.ts"]) {
    const src = readFileSync(new URL(`../src/lib/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /Date\.now\(\) \+ 60_000/, f);
    assert.match(src, /parseProviderExpiryMs/, f);
  }
  // Funding decision: fresh fundable status + unexpired only.
  const intent = { state: "created", depositAddress: EVM2, quoteExpiresAt: NOW + 60_000 };
  assert.equal(providerSwapFundingDecision(intent, "waiting", NOW).allowed, true);
  assert.equal(providerSwapFundingDecision(intent, "finished", NOW).allowed, false);
  assert.equal(providerSwapFundingDecision(intent, "unknown", NOW).allowed, false);
  assert.equal(providerSwapFundingDecision(intent, "waiting", NOW + 61_000).allowed, false);
  const st = await getProviderSwapStatus({
    store: { async get() { return { ...intent, ownerWallet: EVM, providerId: "p1" }; },
      async update() {} },
    provider: { async status() { return { status: "waiting", providerId: "p1" }; } },
    idempotencyKey: base.idempotencyKey, providerId: "p1", ownerWallet: EVM });
  assert.equal(typeof st.funding.allowed, "boolean");
});
