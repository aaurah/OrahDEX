import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { transform } from "esbuild";

const source = await readFile(new URL("../src/routes/handcash.ts", import.meta.url), "utf8");
const { code } = await transform(source.replaceAll('import("@handcash/sdk")', "Promise.resolve(mockSDK)"), {
  loader: "ts", format: "cjs",
});

function harness() {
  const handlers = new Map();
  const state = { configured: true, profile: { data: { publicProfile: { handle: "test-user", paymail: "custom@example.com" } } },
    balances: { data: { items: [{ currencyCode: "BSV", spendableBalance: 0.125 }] } }, calls: [] };
  const router = {
    get: (path, fn) => handlers.set(path, fn),
    post: (path, fn) => handlers.set(path, fn),
    route: (path) => ({ all: fn => handlers.set(path, fn) }),
  };
  const Connect = {
    getCurrentUserProfile: async opts => { state.calls.push(opts); return state.profile; },
    getSpendableBalances: async opts => { state.calls.push(opts); return state.balances; },
  };
  vm.runInNewContext(code, {
    module: { exports: {} }, exports: {}, Promise,
    mockSDK: { Connect, getInstance: () => ({
      getRedirectionUrl: () => "https://app.handcash.io/#/authorizeApp?appId=test",
      getAccountClient: () => ({}),
    }) },
    require: name => {
      if (name === "express") return { Router: () => router };
      if (name.includes("logger")) return { logger: { warn() {}, error() {} } };
      if (name.includes("handcashCredentials")) return {
        getHandCashCredentials: async () => state.configured ? { appId: "test-id", appSecret: "test-secret" } : {},
      };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  return { state, async call(path, { method = "POST", token = "test-token" } = {}) {
    const res = { statusCode: 200, headers: {}, status(n) { this.statusCode = n; return this; },
      setHeader(k, v) { this.headers[k] = v; }, json(body) { this.body = body; return this; } };
    await handlers.get(path)({ method, body: { authToken: token }, query: { authToken: token } }, res, () => {});
    return res;
  } };
}

test("missing credentials can recover without caching an unavailable SDK", async () => {
  const h = harness();
  h.state.configured = false;
  assert.equal((await h.call("/handcash/auth-url")).statusCode, 503);
  h.state.configured = true;
  const res = await h.call("/handcash/auth-url");
  assert.equal(res.statusCode, 200);
  assert.equal(new URL(res.body.url).host, "app.handcash.io");
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.doesNotMatch(JSON.stringify(res.body), /test-secret/);
});

test("POST profile preserves provider paymail and requests SDK error propagation", async () => {
  const h = harness();
  const res = await h.call("/handcash/profile");
  assert.equal(res.body.handle, "test-user");
  assert.equal(res.body.paymail, "custom@example.com");
  assert.equal(h.state.calls[0].throwOnError, true);
  assert.equal(res.headers["Cache-Control"], "no-store");
});

test("upstream rejection cannot connect an empty profile or expose SDK errors", async () => {
  const h = harness();
  h.state.profile = { error: { headers: { "app-secret": "private-fixture" } } };
  const res = await h.call("/handcash/profile");
  assert.equal(res.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(res.body), /private-fixture/);
});

test("missing auth token is rejected before the SDK is called", async () => {
  const h = harness();
  assert.equal((await h.call("/handcash/profile", { token: "" })).statusCode, 400);
  assert.equal(h.state.calls.length, 0);
});

test("legacy GET profile remains compatible", async () => {
  const h = harness();
  assert.equal((await h.call("/handcash/profile", { method: "GET" })).body.handle, "test-user");
});

test("balance uses SDK spendableBalance, not the nonexistent amount field", async () => {
  const h = harness();
  const res = await h.call("/handcash/balance");
  assert.equal(res.body.bsv, 0.125);
  assert.equal(h.state.calls[0].throwOnError, true);
});

test("unavailable balances are not reported as zero", async () => {
  const h = harness();
  h.state.balances = { error: {} };
  assert.equal((await h.call("/handcash/balance")).statusCode, 400);
  h.state.balances = { data: { items: [] } };
  assert.equal((await h.call("/handcash/balance")).statusCode, 400);
});

test("a confirmed zero spendable balance remains valid", async () => {
  const h = harness();
  h.state.balances.data.items[0].spendableBalance = 0;
  assert.equal((await h.call("/handcash/balance")).body.bsv, 0);
});

test("frontend sends tokens in POST bodies and removes the callback token before fetching", async () => {
  const app = await readFile(new URL("../../bsv-dex/src/App.tsx", import.meta.url), "utf8");
  const store = await readFile(new URL("../../bsv-dex/src/store/useHandCashStore.ts", import.meta.url), "utf8");
  assert.doesNotMatch(app, /handcash\/profile\?authToken/);
  assert.doesNotMatch(store, /handcash\/balance\?authToken/);
  const callback = app.slice(app.indexOf('const hcToken = params.get("authToken")'));
  assert.ok(callback.indexOf("window.history.replaceState") < callback.indexOf("await fetch"));
  assert.match(callback, /HandCash connection failed/);
});
