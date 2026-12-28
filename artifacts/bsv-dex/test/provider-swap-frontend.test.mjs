import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
async function loadLib() {
  const source = await read("../src/lib/providerSwapFrontend.ts");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, URLSearchParams });
  return exports;
}
const ASSET_FROM = "simpleswap|ETH|ETH|1|-|18|eth|-";
const ASSET_TO = "simpleswap|USDT|ERC20|1|0xdac17f958d2ee523a2206206994597c13d831ec7|6|usdterc20|-";
const input = {
  ownerWallet: "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  coinFrom: "eth", coinTo: "usdt", networkFrom: "ETH", networkTo: "ERC20",
  amount: "0.01", recipient: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  refundAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  venue: "simpleswap", minReceived: "24.5",
  assetFrom: ASSET_FROM, assetTo: ASSET_TO,
  idempotencyKey: "pswap-test-1",
};
const created = {
  transaction_id: "tx-123", intent_state: "created", status: "wait",
  deposit: "0xcccccccccccccccccccccccccccccccccccccccc",
  deposit_amount: "0.01", withdrawal: input.recipient,
  coin_from: "ETH", coin_to: "USDT",
  coin_from_network: "ethereum", coin_to_network: "ERC20",
  best_venue: "simpleswap",
  refund_address: input.refundAddress, idempotency_key: input.idempotencyKey,
  accepted_output: "24.5", withdrawal_amount: "24.5", min_received: "24.5",
  asset_from: ASSET_FROM, asset_to: ASSET_TO,
  owner_wallet: input.ownerWallet.toLowerCase(),
  quote_expires_at: Date.now() + 60_000,
};
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

// FE-04: complete signed binding, body and fingerprint
test("create body + proof context bind venue/networks/refund/minReceived", async () => {
  const lib = await loadLib();
  const body = lib.buildProviderSwapCreateBody(input);
  assert.equal(body.owner_wallet, input.ownerWallet.toLowerCase());
  assert.equal(body.idempotency_key, "pswap-test-1");
  assert.equal(body.deposit_amount, "0.01");
  assert.equal(body.return, input.refundAddress);
  assert.equal(body.venue, "simpleswap");
  assert.equal(body.min_received, "24.5"); // explicit user floor, proof-bound
  assert.equal(body.asset_from, ASSET_FROM);
  assert.equal(body.asset_to, ASSET_TO);
  assert.deepEqual({ ...lib.providerSwapCreateProofContext(input) }, {
    action: "provider-swap.create", idempotencyKey: "pswap-test-1",
    pair: "ETH/USDT", amount: "0.01", recipient: input.recipient,
    venue: "simpleswap", networkFrom: "ETH", networkTo: "ERC20",
    refundAddress: input.refundAddress, minReceived: "24.5",
    assetFrom: ASSET_FROM, assetTo: ASSET_TO,
  });
  // Every bound field changes the context and the fingerprint.
  for (const patch of [
    { venue: "changenow" }, { networkFrom: "BSC" }, { networkTo: "BSC" },
    { refundAddress: "0xdddddddddddddddddddddddddddddddddddddddd" },
    { minReceived: "24" }, { amount: "0.02" },
    { assetFrom: "simpleswap|ETH|ETH|1|-|18|eth|eth" },
    { assetTo: ASSET_TO.replace("usdterc20", "usdt") },
    { recipient: "0xdddddddddddddddddddddddddddddddddddddddd" },
  ]) {
    assert.notDeepEqual(
      { ...lib.providerSwapCreateProofContext({ ...input, ...patch }) },
      { ...lib.providerSwapCreateProofContext(input) }, JSON.stringify(patch));
    assert.notEqual(
      lib.providerSwapFingerprint({ ...input, ...patch }),
      lib.providerSwapFingerprint(input), JSON.stringify(patch));
  }
  // Absent networks bind as "" both sides.
  const ctx = lib.providerSwapCreateProofContext({ ...input, networkFrom: null, networkTo: null });
  assert.equal(ctx.networkFrom, "");
  assert.equal(ctx.networkTo, "");
});

test("backend proof context matches frontend fields exactly (source)", async () => {
  const backend = await read("../../api-server/src/routes/letsexchange.ts");
  const handler = backend.slice(
    backend.indexOf('router.post("/provider-swap/exchange"'),
    backend.indexOf('router.get("/provider-swap/intent-status"'));
  for (const field of [
    'venue: String(body.venue ?? "").toLowerCase()',
    'networkFrom: String(body.network_from ?? "")',
    'networkTo: String(body.network_to ?? "")',
    "refundAddress: String(body.return ?? body.refund_address ?? \"\")",
    'minReceived: body.min_received == null ? "" : String(body.min_received)',
    'assetFrom: String(body.asset_from ?? "")',
    'assetTo: String(body.asset_to ?? "")',
  ]) assert.ok(handler.includes(field), field);
});

// FE-01: legacy endpoints gone, intent-status is the only status path
test("intent-status URL uses /provider-swap, status context bound", async () => {
  const lib = await loadLib();
  assert.deepEqual({ ...lib.providerSwapStatusProofContext("k", "p1") }, {
    action: "provider-swap.status", idempotencyKey: "k", providerId: "p1",
  });
  assert.match(lib.providerSwapIntentStatusUrl("/api", "k", "p1", input.ownerWallet),
    /\/provider-swap\/intent-status\?idempotency_key=k&provider_id=p1&owner_wallet=0xaaa/);
});

test("no legacy exchange/status fetch in panel, history, exchange, mobile", async () => {
  for (const path of [
    "../src/components/LetsExchangePanel.tsx",
    "../src/components/BridgeHistory.tsx",
    "../src/pages/Exchange.tsx",
    "../src/pages/mobile/MobilePortfolio.tsx",
    "../src/lib/providerSwapFrontend.ts",
  ]) {
    const source = await read(path);
    assert.doesNotMatch(source, /letsexchange\/exchange/, path);
    assert.doesNotMatch(source, /letsexchange\/status\//, path);
    assert.doesNotMatch(source, /letsexchange\/intent-status/, path);
  }
  const panel = await read("../src/components/LetsExchangePanel.tsx");
  assert.match(panel, /\/provider-swap\/exchange/);
  for (const path of [
    "../src/components/BridgeHistory.tsx",
    "../src/pages/Exchange.tsx",
    "../src/pages/mobile/MobilePortfolio.tsx",
  ]) {
    const source = await read(path);
    assert.match(source, /providerSwapIntentStatusUrl/, path);
    assert.match(source, /Refresh status \(sign once\)/, path);
    assert.match(source, /PROVIDER_SWAP_STATUS_UNAVAILABLE/, path);
  }
});

// FE-03: manual status only, no polling sign prompts
test("status refresh is manual only in history surfaces", async () => {
  const bridge = await read("../src/components/BridgeHistory.tsx");
  assert.doesNotMatch(bridge, /setInterval/);
  assert.doesNotMatch(bridge, /pollPending/);
  const exchange = await read("../src/pages/Exchange.tsx");
  const tracker = exchange.slice(exchange.indexOf("function StatusTracker"), exchange.indexOf("// ─── Main Page"));
  assert.doesNotMatch(tracker, /setInterval|setTimeout\(poll|useEffect/);
  const mobile = await read("../src/pages/mobile/MobilePortfolio.tsx");
  assert.doesNotMatch(mobile, /setInterval\(fetchAll/);
  assert.doesNotMatch(mobile, /venueSuffix/);
  const panel = await read("../src/components/LetsExchangePanel.tsx");
  assert.match(panel, /Refresh status \(sign once\)/);
  assert.doesNotMatch(panel, /setInterval\(tick, 10_000\)/);
});

// FE-07/FE-02: readiness fail-closed before sign, sign once, one POST
test("readiness decision fails closed unless executionEnabled===true", async () => {
  const lib = await loadLib();
  assert.equal(lib.providerSwapReadinessDecision(200, { executionEnabled: true }).ready, true);
  for (const [status, data] of [
    [200, { executionEnabled: false }], [200, {}], [200, null],
    [503, { executionEnabled: true }], [500, null], [404, {}],
  ]) assert.equal(lib.providerSwapReadinessDecision(status, data).ready, false, `${status}`);
});

test("readiness fetch failure / gated / non-JSON fails closed, zero sign implied", async () => {
  const lib = await loadLib();
  const calls = [];
  const gated = await lib.checkProviderSwapReadiness(async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({ executionEnabled: false }) };
  }, "/api");
  assert.equal(gated.ready, false);
  assert.match(gated.message, /disabled.*no signature/i);
  assert.deepEqual(calls, ["/api/provider-swap/pairs"]);
  const thrown = await lib.checkProviderSwapReadiness(async () => { throw new Error("down"); }, "/api");
  assert.equal(thrown.ready, false);
  assert.match(thrown.message, /nothing was signed or submitted/i);
  const nonJson = await lib.checkProviderSwapReadiness(
    async () => ({ status: 502, json: async () => { throw new Error("html"); } }), "/api");
  assert.equal(nonJson.ready, false);
  const ready = await lib.checkProviderSwapReadiness(
    async () => ({ status: 200, json: async () => ({ executionEnabled: true }) }), "/api");
  assert.equal(ready.ready, true);
});

test("panel order: validation, readiness, persist, sign once, POST, validate", async () => {
  const panel = await read("../src/components/LetsExchangePanel.tsx");
  const start = panel.indexOf("const handleAddressContinue");
  const flow = panel.slice(start, panel.indexOf("const handleReset", start));
  const memoAt = flow.indexOf("providerSwapMemoRequired(toCoin)");
  const readyAt = flow.indexOf("checkProviderSwapReadiness((url, init) => fetch(url, init), API)");
  const persistAt = flow.indexOf("resolveProviderSwapIdempotencyLocked(");
  const signAt = flow.indexOf("walletRequestAuthHeaders({");
  const postAt = flow.indexOf("fetch(`${API}/provider-swap/exchange`");
  const validateAt = flow.indexOf("validateProviderSwapCreatedResponse(input, d)");
  const orderAt = flow.indexOf("setOrder(newOrder)");
  assert.ok(memoAt > 0 && memoAt < readyAt, "memo before readiness");
  assert.ok(readyAt < persistAt && persistAt < signAt, "readiness, persist, sign");
  assert.ok(signAt < postAt && postAt < validateAt && validateAt < orderAt, "sign, post, validate, show");
  // No unsigned first POST / 401 retry flow remains.
  assert.doesNotMatch(flow, /r\.status === 401/);
  assert.equal(flow.match(/walletRequestAuthHeaders/g).length, 1);
  assert.equal(flow.match(/provider-swap\/exchange/g).length, 1);
  // Synchronous double-click guard before any await.
  assert.match(flow, /if \(createInFlightRef\.current\) return;\s*\n\s*createInFlightRef\.current = true;/);
  assert.ok(flow.indexOf("createInFlightRef.current = true") < flow.indexOf("await "));
});

// FE-05: persistent idempotency
test("idempotency persists before submit and is reused after reload", async () => {
  const lib = await loadLib();
  const storage = memoryStorage();
  let n = 0;
  const make = () => `pswap-${++n}`;
  const first = lib.resolveProviderSwapIdempotency(storage, "fp-1", make);
  assert.equal(first.key, "pswap-1");
  assert.equal(first.reused, false);
  // Persisted collection of records (FE-R01)
  const records = JSON.parse(storage.map.get(lib.PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY));
  assert.equal(records.length, 1);
  assert.equal(records[0].fingerprint, "fp-1");
  assert.equal(records[0].key, "pswap-1");
  assert.equal(records[0].state, "pending");
  // Simulated reload: fresh resolve against same storage reuses.
  const reloaded = lib.resolveProviderSwapIdempotency(storage, "fp-1", make);
  assert.equal(reloaded.key, "pswap-1");
  assert.equal(reloaded.reused, true);
  assert.equal(n, 1);
});

test("changed intent cannot reuse key; unknown outcome preserves key", async () => {
  const lib = await loadLib();
  const storage = memoryStorage();
  let n = 0;
  const make = () => `pswap-${++n}`;
  const a = lib.resolveProviderSwapIdempotency(storage, "fp-a", make);
  lib.markProviderSwapIdempotency(storage, "fp-a", a.key, "submitted-unknown");
  // Same intent after unknown: same key, never auto-minted.
  assert.equal(lib.resolveProviderSwapIdempotency(storage, "fp-a", make).key, a.key);
  assert.equal(lib.loadProviderSwapIdempotency(storage).state, "submitted-unknown");
  // Changed intent: different key.
  const b = lib.resolveProviderSwapIdempotency(storage, "fp-b", make);
  assert.notEqual(b.key, a.key);
});

test("definite rejection clears, validated creation resolves to fresh key", async () => {
  const lib = await loadLib();
  const storage = memoryStorage();
  let n = 0;
  const make = () => `pswap-${++n}`;
  const a = lib.resolveProviderSwapIdempotency(storage, "fp", make);
  lib.clearProviderSwapIdempotency(storage, "fp", "wrong-key");
  assert.ok(lib.loadProviderSwapIdempotency(storage), "mismatched clear is a no-op");
  lib.clearProviderSwapIdempotency(storage, "fp", a.key);
  assert.equal(lib.loadProviderSwapIdempotency(storage), null);
  const b = lib.resolveProviderSwapIdempotency(storage, "fp", make);
  assert.notEqual(b.key, a.key);
  lib.markProviderSwapIdempotency(storage, "fp", b.key, "resolved");
  const c = lib.resolveProviderSwapIdempotency(storage, "fp", make);
  assert.notEqual(c.key, b.key);
  // FE-R06: corrupted storage fails closed, never reads as no record.
  storage.setItem(lib.PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY, "{nope");
  assert.throws(() => lib.loadProviderSwapIdempotency(storage), /storage/i);
  assert.throws(() => lib.resolveProviderSwapIdempotency(storage, "fp", make), /storage/i);
});

test("outcome classification: journal-confirmed definite only (FE-R02)", async () => {
  const lib = await loadLib();
  // FE-R06: only journal definite terminal clears a submitted key.
  assert.equal(lib.classifyProviderSwapCreateOutcome(503, { orderCreated: false, retrySafe: true }), "unknown");
  assert.equal(lib.classifyProviderSwapCreateOutcome(422, { intent_state: "failed_definite" }), "definite-rejection");
  assert.equal(lib.classifyProviderSwapCreateOutcome(200, { intent_state: "terminal_settled" }), "definite-rejection");
  assert.equal(lib.classifyProviderSwapCreateOutcome(422, { intent_state: "terminal_failed" }), "definite-rejection");
  assert.equal(lib.classifyProviderSwapCreateOutcome(400, { orderCreated: false, retrySafe: true }), "unknown");
  for (const status of [400, 401, 403, 409, 410, 422, 429]) {
    assert.equal(lib.classifyProviderSwapCreateOutcome(status, {}), "unknown", `${status}`);
  }
  for (const [status, data] of [[500, {}], [502, { orderCreated: false, retrySafe: false }], [503, {}], [504, null]]) {
    assert.equal(lib.classifyProviderSwapCreateOutcome(status, data), "unknown", `${status}`);
  }
  assert.match(lib.PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE, /unknown.*Do not send funds.*same swap key/is);
});

// FE-06: deposit validation
test("created response validation accepts exact match (network aliases ok)", async () => {
  const lib = await loadLib();
  assert.equal(lib.validateProviderSwapCreatedResponse(input, created).ok, true);
  assert.equal(lib.validateProviderSwapCreatedResponse(input,
    { ...created, intent_state: "wait", deposit_amount: 0.01, withdrawal: input.recipient.toUpperCase().replace("0X", "0x") }).ok, true);
  // Non-EVM source: bounded non-empty deposit address.
  const btcAsset = "simpleswap|BTC|BTC|-|-|8|btc|-";
  const btc = { ...input, coinFrom: "BTC", networkFrom: "BTC", assetFrom: btcAsset };
  assert.equal(lib.validateProviderSwapCreatedResponse(btc, {
    ...created, coin_from: "BTC", coin_from_network: "BTC", asset_from: btcAsset,
    deposit: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
  }).ok, true);
});

test("created response validation rejects every mismatch, do-not-send-funds", async () => {
  const lib = await loadLib();
  for (const [label, patch] of [
    ["missing tx", { transaction_id: "" }],
    ["bad deposit", { deposit: "not-an-evm-address" }],
    ["missing deposit", { deposit: "" }],
    ["bad state", { intent_state: "pending_submission" }],
    ["missing state", { intent_state: undefined }],
    ["coin_from", { coin_from: "BTC" }],
    ["coin_to", { coin_to: "USDC" }],
    ["network_from", { coin_from_network: "BSC" }],
    ["network_to", { coin_to_network: "TRON" }],
    ["amount", { deposit_amount: "0.02" }],
    ["recipient", { withdrawal: "0xdddddddddddddddddddddddddddddddddddddddd" }],
    ["venue", { best_venue: "changenow" }],
  ]) {
    const result = lib.validateProviderSwapCreatedResponse(input, { ...created, ...patch });
    assert.equal(result.ok, false, label);
    assert.match(result.error, /Do not send funds/, label);
  }
  assert.equal(lib.validateProviderSwapCreatedResponse(input, null).ok, false);
});

// FE-08/FE-09: prefill, address validation, memo
test("prefill only for EVM wallet + EVM network; refund/recipient formats", async () => {
  const lib = await loadLib();
  const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.equal(lib.providerSwapPrefillAddress(wallet, "ETH"), wallet);
  assert.equal(lib.providerSwapPrefillAddress(wallet, "ethereum"), wallet);
  assert.equal(lib.providerSwapPrefillAddress(wallet, "BTC"), "");
  assert.equal(lib.providerSwapPrefillAddress("bc1qexampleaddress", "ETH"), "");
  assert.equal(lib.providerSwapPrefillAddress(null, "ETH"), "");
  assert.equal(lib.validateProviderSwapAddress(wallet, "ETH").ok, true);
  assert.equal(lib.validateProviderSwapAddress("0x123", "ETH").ok, false);
  assert.equal(lib.validateProviderSwapAddress(wallet, "BSC").ok, true);
  assert.equal(lib.validateProviderSwapAddress("bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh", "BTC").ok, true);
  assert.equal(lib.validateProviderSwapAddress("short", "BTC").ok, false);
  assert.equal(lib.validateProviderSwapAddress("has space in it ok", "BTC").ok, false);
});

test("memo requirement detected from every catalog field spelling", async () => {
  const lib = await loadLib();
  for (const coin of [
    { hasExtraId: true }, { has_extra_id: true }, { has_extra: true },
    { extra_id_required: true }, { requires_memo: true },
  ]) assert.equal(lib.providerSwapMemoRequired(coin), true, JSON.stringify(coin));
  assert.equal(lib.providerSwapMemoRequired({ hasExtraId: false }), false);
  assert.equal(lib.providerSwapMemoRequired(null), false);
  const panel = await read("../src/components/LetsExchangePanel.tsx");
  assert.match(panel, /providerSwapPrefillAddress\(walletAddress, toCoin\.network/);
  assert.match(panel, /providerSwapPrefillAddress\(walletAddress, fromCoin\.network/);
  assert.match(panel, /key=\{`\$\{fromCoin\.symbol\}-\$\{toCoin\.symbol\}-\$\{ownerIdentity\}`\}/);
});

// Errors + disclosure stay truthful
test("gated/cap/allowlist errors are truthful, disclosure names A8", async () => {
  const lib = await loadLib();
  assert.match(lib.providerSwapErrorMessage(503, { code: "PROVIDER_SWAP_EXECUTION_DISABLED" }), /disabled.*no order/i);
  assert.match(lib.providerSwapErrorMessage(403, {}), /not allowlisted/i);
  assert.match(lib.providerSwapErrorMessage(400, { code: "CAP_EXCEEDED" }), /\$25\/order, \$50\/day/);
  assert.match(lib.PROVIDER_SWAP_DISCLOSURE, /LetsExchange ceased operations on 1 Oct 2026/);
  assert.match(lib.PROVIDER_SWAP_DISCLOSURE, /custodial third-party/i);
  assert.match(lib.PROVIDER_SWAP_DISCLOSURE, /A8 is not provider-supported/);
});

// FE-10: preview proxy classification, exercised behaviourally
async function loadProxy(fetchImpl) {
  const source = await read("../functions/api/[[path]].ts");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, URL, Response, Headers, fetch: fetchImpl });
  return exports.onRequest;
}

test("proxy: provider-swap execution POST blocked 503, upstream never called", async () => {
  let upstreamCalls = 0;
  const onRequest = await loadProxy(async () => { upstreamCalls++; throw new Error("must not proxy"); });
  for (const path of ["/api/provider-swap/exchange", "/api/letsexchange/exchange"]) {
    const res = await onRequest({ request: new Request(`https://preview.example${path}`, { method: "POST", body: "{}" }) });
    assert.equal(res.status, 503, path);
    const data = await res.json();
    assert.equal(data.code, "PROVIDER_SWAP_EXECUTION_DISABLED");
    assert.equal(data.orderCreated, false);
  }
  assert.equal(upstreamCalls, 0);
});

test("proxy: pairs + intent-status GET proxied, auth headers only on intent-status", async () => {
  const seen = [];
  const onRequest = await loadProxy(async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(JSON.stringify({ executionEnabled: false }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  });
  const pairs = await onRequest({ request: new Request("https://preview.example/api/provider-swap/pairs") });
  assert.equal(pairs.status, 200);
  assert.match(seen[0].url, /\/api\/provider-swap\/pairs$/);
  assert.equal(seen[0].headers["X-Wallet-Auth-Challenge"], undefined);

  const status = await onRequest({ request: new Request(
    "https://preview.example/api/provider-swap/intent-status?idempotency_key=k&provider_id=p&owner_wallet=0xaaa",
    { headers: { "X-Wallet-Auth-Challenge": "chal-1", "X-Wallet-Auth-Signature": "sig-1" } }) });
  assert.equal(status.status, 200);
  assert.match(seen[1].url, /\/api\/provider-swap\/intent-status\?/);
  assert.equal(seen[1].headers["X-Wallet-Auth-Challenge"], "chal-1");
  assert.equal(seen[1].headers["X-Wallet-Auth-Signature"], "sig-1");
});

test("proxy: no broad provider-swap allowance, legacy status blocked, writes 405", async () => {
  let upstreamCalls = 0;
  const onRequest = await loadProxy(async () => {
    upstreamCalls++;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  for (const [method, path, expected] of [
    ["GET", "/api/provider-swap/other", 403],
    ["GET", "/api/provider-swap/exchange", 405],
    ["POST", "/api/provider-swap/pairs", 405],
    ["POST", "/api/provider-swap/intent-status", 405],
    ["GET", "/api/letsexchange/status/tx-1", 403],
    ["GET", "/api/letsexchange/intent-status", 403],
  ]) {
    const res = await onRequest({ request: new Request(`https://preview.example${path}`, { method }) });
    assert.equal(res.status, expected, `${method} ${path}`);
  }
  assert.equal(upstreamCalls, 0);
});

// FE-R01/R02/R03/R04/R05 residual regressions
test("FE-R01 changed fingerprint/wallet preserves unresolved records", async () => {
  const lib = await loadLib();
  const storage = memoryStorage();
  let n = 0;
  const make = () => `pswap-${++n}`;
  const a = lib.resolveProviderSwapIdempotency(storage, "0xaaa|fp-a", make);
  lib.markProviderSwapIdempotency(storage, "0xaaa|fp-a", a.key, "submitted-unknown");
  const b = lib.resolveProviderSwapIdempotency(storage, "0xbbb|fp-b", make);
  assert.notEqual(b.key, a.key);
  const records = lib.loadProviderSwapIdempotencyRecords(storage);
  assert.equal(records.length, 2);
  assert.equal(records.find((r) => r.key === a.key).state, "submitted-unknown");
  // Original intent still recovers its key.
  assert.equal(lib.resolveProviderSwapIdempotency(storage, "0xaaa|fp-a", make).key, a.key);
});

test("FE-R03 cross-tab locked resolve mints one key for one intent", async () => {
  const lib = await loadLib();
  const storage = memoryStorage();
  let chain = Promise.resolve();
  const locks = { request: (_name, cb) => (chain = chain.then(cb)) };
  let n = 0;
  const make = () => `pswap-${++n}`;
  const [a, b] = await Promise.all([
    lib.resolveProviderSwapIdempotencyLocked(storage, "fp", make, locks),
    lib.resolveProviderSwapIdempotencyLocked(storage, "fp", make, locks),
  ]);
  assert.equal(a.key, b.key);
  assert.equal(n, 1);
});

test("FE-R04 missing venue/network/refund/min blocks funding display", async () => {
  const lib = await loadLib();
  const withFloor = { ...input, minReceived: "24" };
  const okData = { ...created, min_received: "24" };
  assert.equal(lib.validateProviderSwapCreatedResponse(withFloor, okData).ok, true);
  for (const patch of [
    { best_venue: undefined }, { coin_from_network: undefined },
    { coin_to_network: "" }, { refund_address: "0xdddddddddddddddddddddddddddddddddddddddd" },
    { refund_address: undefined }, { min_received: "23" },
    { accepted_output: "23.5", withdrawal_amount: "23.5" },
    { idempotency_key: "other" },
  ]) {
    assert.equal(lib.validateProviderSwapCreatedResponse(withFloor, { ...okData, ...patch }).ok, false,
      JSON.stringify(patch));
  }
});

test("FE-R05 quote-only venue cannot substitute; panel has no fallback", async () => {
  const lib = await loadLib();
  for (const v of ["stealthex", "swapzone", "lifi", "openocean", "letsexchange", "", null]) {
    assert.equal(lib.providerSwapExecutableVenue(v), null, String(v));
  }
  assert.equal(lib.providerSwapExecutableVenue("changenow"), "changenow");
  const panel = await read("../src/components/LetsExchangePanel.tsx");
  assert.match(panel, /providerSwapExecutableVenue\(estimate\?\.best_venue\)/);
  assert.doesNotMatch(panel, /estimateVenue[\s\S]{0,120}: "simpleswap"/);
});

test("PS-R07 fake/custom/Reown substitution rejected; funding registry only", async () => {
  const lib = await loadLib();
  const usdt = { symbol: "USDT", network: "ERC20" };
  assert.equal(lib.providerSwapCoinAssetIdentity("simpleswap", usdt), ASSET_TO);
  for (const coin of [
    { ...usdt, tokenAddress: "0x000000000000000000000000000000000000dead", tokenDecimals: 6, chainId: 1 },
    { ...usdt, tokenAddress: "0xdAC17F958D2ee523a2206206994597C13D831ec7", tokenDecimals: 18, chainId: 1 },
    { ...usdt, tokenAddress: "0xdAC17F958D2ee523a2206206994597C13D831ec7", tokenDecimals: 6, chainId: 56 },
    { ...usdt, tokenSource: "reown" },
    { symbol: "USDT", network: "TRC20" },
  ]) assert.equal(lib.providerSwapCoinAssetIdentity("simpleswap", coin), null, JSON.stringify(coin));
  assert.deepEqual({ ...lib.providerSwapFundingToken("simpleswap", "USDT", "ERC20") }, {
    chainId: 1, contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7",
    decimals: 6, native: false,
  });
  const panel = await read("../src/components/LetsExchangePanel.tsx");
  assert.doesNotMatch(panel, /matchingCustomTokens|selectedReownErc20|useCustomTokenStore/);
  assert.match(panel, /providerSwapFundingToken\(venue, fromCoin\.symbol, fromCoin\.network\)/);
  assert.match(panel, /providerSwapCoinAssetIdentity\(venue, fromCoin\)/);
});

test("FE-R06 storage failure fails closed before sign/submit", async () => {
  const lib = await loadLib();
  const throwing = {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("denied"); },
    removeItem: () => { throw new Error("denied"); },
  };
  assert.throws(() => lib.resolveProviderSwapIdempotency(throwing, "fp", () => "k"), /storage/i);
  const silentNoop = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  assert.throws(() => lib.resolveProviderSwapIdempotency(silentNoop, "fp", () => "k"), /storage/i);
  const quota = memoryStorage();
  const a = lib.resolveProviderSwapIdempotency(quota, "fp", () => "pswap-1");
  lib.resolveProviderSwapIdempotency(quota, "fp-other", () => "pswap-2");
  quota.setItem = () => { throw new Error("quota"); };
  assert.throws(() => lib.markProviderSwapIdempotency(quota, "fp", a.key, "submitted-unknown"), /storage/i);
  assert.throws(() => lib.clearProviderSwapIdempotency(quota, "fp", a.key), /storage/i);
});

test("FE-R07 historical deposit needs fresh owner/status/expiry; switch invalidates", async () => {
  const lib = await loadLib();
  const NOW = Date.now();
  const owner = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const entry = {
    transaction_id: "tx-1", idempotency_key: "key-1", owner_wallet: owner,
    deposit: "0xcccccccccccccccccccccccccccccccccccccccc",
    deposit_amount: "0.01", asset_from: ASSET_FROM, asset_to: ASSET_TO,
  };
  const fresh = {
    transaction_id: "tx-1", idempotency_key: "key-1", owner_wallet: owner,
    intent_state: "created", status: "waiting", funding_allowed: true,
    funding_expires_at: NOW + 60_000, checked_at: NOW,
    deposit: entry.deposit, deposit_amount: "0.01",
    asset_from: ASSET_FROM, asset_to: ASSET_TO,
  };
  assert.equal(lib.evaluateHistoricalProviderSwapDeposit(entry, fresh, owner, NOW).allowed, true);
  for (const [label, e, f, connected] of [
    ["no fresh", entry, null, owner],
    ["wallet switch", entry, fresh, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
    ["disconnected", entry, fresh, null],
    ["stale check", entry, { ...fresh, checked_at: NOW - 61_000 }, owner],
    ["expired", entry, { ...fresh, funding_expires_at: NOW - 1 }, owner],
    ["terminal", entry, { ...fresh, status: "finished", funding_allowed: false }, owner],
    ["unknown status", entry, { ...fresh, status: "unknown" }, owner],
    ["deposit mismatch", entry, { ...fresh, deposit: "0xdddddddddddddddddddddddddddddddddddddddd" }, owner],
    ["amount mismatch", entry, { ...fresh, deposit_amount: "0.02" }, owner],
    ["asset mismatch", entry, { ...fresh, asset_from: ASSET_TO }, owner],
    ["owner mismatch", entry, { ...fresh, owner_wallet: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, owner],
    ["legacy entry", { ...entry, idempotency_key: undefined }, fresh, owner],
  ]) {
    const d = lib.evaluateHistoricalProviderSwapDeposit(e, f, connected, NOW);
    assert.equal(d.allowed, false, label);
    assert.equal(d.deposit, null, label);
  }
  for (const path of [
    "../src/components/LetsExchangePanel.tsx",
    "../src/components/BridgeHistory.tsx",
    "../src/pages/mobile/MobilePortfolio.tsx",
  ]) {
    const source = await read(path);
    assert.match(source, /evaluateHistoricalProviderSwapDeposit/, path);
    assert.doesNotMatch(source, /entry\.deposit!|copyText\(depositAddr\)|\{entry\.deposit\}/, path);
  }
});
