import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { transform } from "esbuild";

const source = await readFile(new URL("../src/routes/handcash.ts", import.meta.url), "utf8");
const { code } = await transform(source.replaceAll('import("@handcash/sdk")', "Promise.resolve(mockSDK)"), {
  loader: "ts", format: "cjs",
});
const diagnosticSource = await readFile(new URL("../src/lib/handcashConnectionError.ts", import.meta.url), "utf8");
const diagnosticCode = await transform(diagnosticSource, { loader: "ts", format: "esm" });
const diagnostic = await import(`data:text/javascript;base64,${Buffer.from(diagnosticCode.code).toString("base64")}`);
const pairingSource = await readFile(new URL("../src/lib/handcashCredentialPairing.ts", import.meta.url), "utf8");
const pairingCode = await transform(pairingSource, { loader: "ts", format: "esm" });
const pairing = await import(`data:text/javascript;base64,${Buffer.from(pairingCode.code).toString("base64")}`);
const validationSource = await readFile(new URL("../src/lib/handcashValidation.ts", import.meta.url), "utf8");
const validationCode = await transform(validationSource, { loader: "ts", format: "esm" });
const validation = await import(`data:text/javascript;base64,${Buffer.from(validationCode.code).toString("base64")}`);

function harness() {
  const handlers = new Map();
  const state = { configured: true, profile: { data: { publicProfile: { handle: "test-user", paymail: "custom@example.com" } } },
    balances: { data: { items: [{ currencyCode: "BSV", spendableBalance: 0.125 }] } }, calls: [],
    upstreamStatus: undefined, responseInterceptor: undefined, permissions: null };
  const router = {
    get: (path, ...fns) => handlers.set(path, fns[fns.length - 1]),
    post: (path, ...fns) => handlers.set(path, fns[fns.length - 1]),
    route: (path) => ({ all: (...fns) => handlers.set(path, fns[fns.length - 1]) }),
  };
  const Connect = {
    getCurrentUserProfile: async opts => {
      state.calls.push(opts);
      if (state.upstreamStatus !== undefined) state.responseInterceptor?.({ status: state.upstreamStatus });
      if (state.upstreamStatus >= 400) throw { secret: "do-not-log-provider-body" };
      return state.profile;
    },
    getSpendableBalances: async opts => {
      state.calls.push(opts);
      if (state.upstreamStatus !== undefined) state.responseInterceptor?.({ status: state.upstreamStatus });
      if (state.upstreamStatus >= 400) throw { secret: "do-not-log-provider-body" };
      return state.balances;
    },
    getPermissions: async opts => {
      state.calls.push(opts);
      if (!state.permissions) throw { secret: "do-not-log-provider-body" };
      return state.permissions;
    },
  };
  vm.runInNewContext(code, {
    module: { exports: {} }, exports: {}, Promise, Buffer, URL, AbortSignal, fetch: globalThis.fetch,
    mockSDK: { Connect, getInstance: () => ({
      getRedirectionUrl: (params = {}) => `https://app.handcash.io/#/authorizeApp?appId=test&state=${params.state ?? ""}`,
      getAccountClient: () => ({
        interceptors: { response: { use: fn => { state.responseInterceptor = fn; } } },
        setConfig() {},
      }),
    }) },
    require: name => {
      if (name === "express") return { Router: () => router };
      if (name === "express-rate-limit") {
        const rateLimit = () => (_req, _res, next) => next();
        rateLimit.default = rateLimit;
        return rateLimit;
      }
      if (name === "node:crypto") return { createHash };
      if (name.includes("handcashValidation")) return validation;
      if (name.includes("logger")) return { logger: { warn() {}, error() {} } };
      if (name.includes("handcashConnectionError")) return diagnostic;
      if (name.includes("unverifiedMoneyPaths")) return {
        rejectUnverifiedMoneyPath: (res) => { res.status(503).json({ code: "HANDCASH_PAY_DISABLED" }); return true; },
      };
      if (name.includes("handcashCredentials")) return {
        getHandCashCredentials: async () => state.configured ? { appId: "test-id", appSecret: "test-secret" } : {},
      };
      throw new Error(`Unexpected dependency ${name}`);
    },
  });
  return { state, async call(path, { method = "POST", token = "test-token" } = {}) {
    const res = { statusCode: 200, headers: {}, status(n) { this.statusCode = n; return this; },
      setHeader(k, v) { this.headers[k] = v; }, json(body) { this.body = body; return this; } };
    await handlers.get(path)({ method, body: { authToken: token }, query: { authToken: token, state: "a".repeat(43) } }, res, () => {});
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
  // HC-01: state is forwarded to HandCash for callback binding.
  assert.match(res.body.url, /state=a{43}/);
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
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, "HANDCASH_CONNECTION_FAILED");
  assert.doesNotMatch(JSON.stringify(res.body), /private-fixture/);
});

test("missing auth token is rejected before the SDK is called", async () => {
  const h = harness();
  assert.equal((await h.call("/handcash/profile", { token: "" })).statusCode, 400);
  assert.equal(h.state.calls.length, 0);
});

test("HC-R01 GET profile/balance with query token is refused, SDK untouched", async () => {
  const h = harness();
  const profile = await h.call("/handcash/profile", { method: "GET" });
  assert.equal(profile.statusCode, 405);
  assert.equal(profile.headers.Allow, "POST");
  assert.equal((await h.call("/handcash/balance", { method: "GET" })).statusCode, 405);
  assert.equal(h.state.calls.length, 0);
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
  assert.equal((await h.call("/handcash/balance")).statusCode, 502);
  h.state.balances = { data: { items: [] } };
  assert.equal((await h.call("/handcash/balance")).statusCode, 502);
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
  assert.doesNotMatch(callback, /HandCash did not authorize the connection/);
  assert.match(callback, /knownCodes\.includes/);
});

for (const [upstream, expected, code] of [
  [401, 401, "HANDCASH_ACCESS_REJECTED"],
  [403, 401, "HANDCASH_ACCESS_REJECTED"],
  [429, 503, "HANDCASH_RATE_LIMITED"],
  [503, 502, "HANDCASH_PROVIDER_UNAVAILABLE"],
]) {
  test(`provider HTTP ${upstream} returns sanitized ${code}`, async () => {
    const h = harness();
    h.state.upstreamStatus = upstream;
    const res = await h.call("/handcash/profile");
    assert.equal(res.statusCode, expected);
    assert.equal(res.body.code, code);
    assert.doesNotMatch(JSON.stringify(res.body), /do-not-log|test-secret/);
  });
}

test("a successful HTTP response with no public profile is distinguished from denied access", async () => {
  const h = harness();
  h.state.upstreamStatus = 200;
  h.state.profile = { data: {} };
  const res = await h.call("/handcash/profile");
  assert.equal(res.body.code, "HANDCASH_PROFILE_INVALID");
  assert.equal(res.statusCode, 502);
});

test("actual installed HandCash SDK signs synthetic tokens and exposes safe response status", async () => {
  const { getInstance, Connect } = await import("@handcash/sdk");
  const sdk = getInstance({ appId: "synthetic-id", appSecret: "synthetic-secret" });
  const client = sdk.getAccountClient("1".repeat(64));
  let observedStatus;
  let signed = false;
  client.interceptors.response.use(response => { observedStatus = response.status; return response; });
  client.setConfig({ fetch: async request => {
    signed = request.headers.has("oauth-signature");
    return new Response(JSON.stringify({ message: "private-provider-body" }), {
      status: 403, headers: { "Content-Type": "application/json" },
    });
  } });
  await assert.rejects(Connect.getCurrentUserProfile({ client, throwOnError: true }));
  assert.equal(signed, true);
  assert.equal(observedStatus, 403);
  assert.equal(diagnostic.handCashConnectionError(observedStatus).code, "HANDCASH_ACCESS_REJECTED");
});

test("credential pairing is atomic: mixed env/admin pair is never used", () => {
  const mixed = pairing.resolveHandCashCredentialPair(
    { appId: "env-id", appSecret: "" }, { appId: "", appSecret: "panel-secret" });
  assert.equal(mixed.appId, "");
  assert.equal(mixed.appSecret, "");
  assert.equal(mixed.diagnostic.configured, false);
  assert.equal(mixed.diagnostic.mixedPairPrevented, true);
  assert.doesNotMatch(JSON.stringify(mixed.diagnostic), /panel-secret|env-id/);
});

test("complete env pair wins; complete admin pair is the fallback", () => {
  const env = pairing.resolveHandCashCredentialPair(
    { appId: "env-id", appSecret: "env-secret" }, { appId: "panel-id", appSecret: "panel-secret" });
  assert.equal(env.appId, "env-id");
  assert.equal(env.diagnostic.source, "env");
  assert.match(env.diagnostic.appIdFingerprint, /^[0-9a-f]{12}$/);
  assert.doesNotMatch(JSON.stringify(env.diagnostic), /env-secret|panel-secret/);
  const admin = pairing.resolveHandCashCredentialPair(
    { appId: "env-id", appSecret: "" }, { appId: "panel-id", appSecret: "panel-secret" });
  assert.equal(admin.appId, "panel-id");
  assert.equal(admin.diagnostic.source, "admin");
  assert.equal(admin.diagnostic.mixedPairPrevented, true);
});

test("profile 403 with getPermissions lacking USER_PUBLIC_PROFILE is permission-missing", async () => {
  const h = harness();
  h.state.upstreamStatus = 403;
  h.state.permissions = { data: { items: ["PAY"], appId: "test-id" } };
  const res = await h.call("/handcash/profile");
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "HANDCASH_PERMISSION_MISSING");
  assert.doesNotMatch(JSON.stringify(res.body), /do-not-log|test-secret/);
});

test("profile 403 with permission granted stays credential/auth rejected", async () => {
  const h = harness();
  h.state.upstreamStatus = 403;
  h.state.permissions = { data: { items: ["USER_PUBLIC_PROFILE"], appId: "test-id" } };
  const res = await h.call("/handcash/profile");
  assert.equal(res.body.code, "HANDCASH_ACCESS_REJECTED");
});
