import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const read = path => readFile(new URL(path, import.meta.url), "utf8");
const wallet = `0x${"a".repeat(40)}`;

async function loadQueue() {
  const exports = {};
  vm.runInNewContext(compile(await read("../src/lib/walletSignQueue.ts")), { exports, setTimeout, clearTimeout, require: () => ({}) });
  return exports;
}

test("sign queue serialises prompts and a declined sign does not block the next", async () => {
  const { runWalletSignExclusive } = await loadQueue();
  const events = [];
  const slow = runWalletSignExclusive(async () => {
    events.push("first:start");
    await new Promise(resolve => setTimeout(resolve, 20));
    events.push("first:end");
    throw new Error("declined");
  });
  const second = runWalletSignExclusive(async () => {
    events.push("second:start");
    return "signed";
  });
  await assert.rejects(slow, /declined/);
  assert.equal(await second, "signed");
  assert.deepEqual(events, ["first:start", "first:end", "second:start"]);
});

test("dedupe shares one in-flight sign and releases the key after settle", async () => {
  const { dedupeWalletSign } = await loadQueue();
  let calls = 0;
  const task = async () => { calls++; await new Promise(r => setTimeout(r, 10)); return calls; };
  const [a, b] = await Promise.all([dedupeWalletSign("k", task), dedupeWalletSign("k", task)]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await dedupeWalletSign("k", task), 2, "later explicit request signs again");
});

async function loadProof({ expiresInSeconds = 300 } = {}) {
  const queue = await loadQueue();
  const exports = {};
  let fetches = 0;
  const fetch = async () => {
    fetches++;
    return {
      ok: true,
      json: async () => ({
        message: "challenge",
        bundleId: "bundle",
        nonces: ["0.aaa", "1.bbb", "2.ccc", "3.ddd", "4.eee", "5.fff"],
        expiresAt: Math.floor(Date.now() / 1000) + expiresInSeconds,
      }),
    };
  };
  vm.runInNewContext(compile(await read("../src/lib/walletReadProof.ts")), {
    exports, URLSearchParams, fetch,
    require: name => {
      if (name.endsWith("walletSignQueue")) return queue;
      if (name.endsWith("tradeAuth")) return { signWalletMessage: async () => "0xsig" };
      if (name.endsWith("walletSigner")) return { signBsvChallengeFromAddress: async () => "bsvsig" };
      return { API_BASE: "/api" };
    },
  });
  return { api: exports, fetches: () => fetches };
}

test("allowSign:false never fetches or signs without a cached proof (refresh path)", async () => {
  const { api, fetches } = await loadProof();
  let signs = 0;
  await assert.rejects(
    () => api.getWalletReadProof(wallet, "orders", async () => { signs++; return "0xsig"; }, undefined, { allowSign: false }),
    error => error.name === "WalletReadProofRequiredError",
  );
  assert.equal(signs, 0);
  assert.equal(fetches(), 0);
  assert.equal(api.hasValidWalletReadProof(wallet, "orders"), false);
});

test("explicit sign caches in memory only; later no-sign reads reuse it, concurrent signs dedupe", async () => {
  const { api, fetches } = await loadProof();
  let signs = 0;
  const sign = async () => { signs++; await new Promise(r => setTimeout(r, 10)); return "0xsig"; };
  const [a, b] = await Promise.all([
    api.getWalletReadProof(wallet, "orders", sign),
    api.getWalletReadProof(wallet, "orders", sign),
  ]);
  assert.equal(signs, 1, "one prompt for concurrent explicit requests");
  assert.equal(fetches(), 1);
  assert.equal(a.sig, b.sig);
  assert.notEqual(a.nonce, b.nonce, "each request spends a distinct single-use nonce");
  const headers = api.cachedWalletReadHeaders(wallet, "orders");
  assert.equal(headers["x-wallet-read-bundle"], "bundle");
  assert.ok(headers["x-wallet-read-nonce"], "cached headers spend a nonce without signing");
  assert.equal(Object.keys(api.cachedWalletReadHeaders(wallet, "portfolio")).length, 0,
    "orders bundle never unlocks portfolio reads");
  assert.equal(api.hasValidWalletReadProof(wallet, "orders"), true);
  const cached = await api.getWalletReadProof(
    wallet, "orders", async () => { signs++; return "0xother"; }, undefined, { allowSign: false });
  assert.equal(cached.sig, "0xsig");
  assert.equal(signs, 1, "poll/refresh reuses proof without signing");
});

test("expired proof is not reused and no-sign reads refuse instead of auto-signing", async () => {
  const { api } = await loadProof({ expiresInSeconds: 5 });
  let signs = 0;
  await api.getWalletReadProof(wallet, "orders", async () => { signs++; return "0xsig"; });
  assert.equal(signs, 1);
  assert.equal(api.hasValidWalletReadProof(wallet, "orders"), false, "inside expiry buffer = invalid");
  await assert.rejects(
    () => api.getWalletReadProof(wallet, "orders", async () => { signs++; return "0xsig"; }, undefined, { allowSign: false }),
    error => error.name === "WalletReadProofRequiredError",
  );
  assert.equal(signs, 1, "expiry never auto-signs");
});

// Minimal hook harness: state slots persist across renders, setState re-renders.
async function loadOrderPagesHook({ signImpl }) {
  const source = await read("../src/hooks/useWalletOrderPages.ts");
  const orderPagesSource = await read("../src/lib/walletOrderPages.ts");
  const proof = await loadProof();
  const queue = await loadQueue();
  let signCalls = 0;
  const stateSlots = [];
  const refSlots = [];
  let stateIndex = 0;
  let refIndex = 0;
  let headOptions;
  let olderOptions;
  let rendered;
  const exports = {};

  const orderPagesExports = {};
  vm.runInNewContext(compile(orderPagesSource), {
    exports: orderPagesExports, URLSearchParams,
    fetch: async () => ({
      ok: true,
      headers: new Headers({
        "X-Orders-Total": "1", "X-Orders-Active": "1", "X-Orders-Selected-Pair": "1",
      }),
      json: async () => [{ id: "1", symbol: "A8/ETH", status: "open", walletAddress: wallet }],
    }),
    require: name => name.endsWith("walletReadProof") ? proof.api : { API_BASE: "/api" },
  });

  function render() {
    stateIndex = 0;
    refIndex = 0;
    rendered = exports.useWalletOrderPages([wallet], "A8/ETH");
    return rendered;
  }
  const react = {
    useMemo: callback => callback(),
    useEffect: () => {},
    useRef: value => {
      const index = refIndex++;
      if (!refSlots[index]) refSlots[index] = { current: value };
      return refSlots[index];
    },
    useState: factory => {
      const index = stateIndex++;
      if (!(index in stateSlots)) {
        stateSlots[index] = typeof factory === "function" ? factory() : factory;
      }
      const setState = update => {
        stateSlots[index] = typeof update === "function" ? update(stateSlots[index]) : update;
        render();
      };
      return [stateSlots[index], setState];
    },
  };
  vm.runInNewContext(compile(source), {
    exports, setTimeout, clearTimeout,
    require: name => {
      if (name === "react") return react;
      if (name === "wagmi") return {
        useAccount: () => ({ address: wallet }),
        useSignMessage: () => ({
          signMessageAsync: async () => { signCalls++; return signImpl(); },
        }),
      };
      if (name === "@tanstack/react-query") return {
        useQuery: options => {
          headOptions = options;
          return {
            data: undefined, isLoading: options.enabled, isError: false, error: null,
            refetch: async () => options.queryFn({ signal: undefined }),
          };
        },
        useInfiniteQuery: options => {
          olderOptions = options;
          return {
            data: undefined, isError: false, error: null, isFetching: false,
            fetchNextPage: async () => {}, refetch: async () => {},
          };
        },
      };
      if (name.endsWith("walletOrderPages")) return orderPagesExports;
      if (name.endsWith("walletReadProof")) return proof.api;
      if (name.endsWith("walletSignQueue")) return queue;
      throw new Error(`unexpected require ${name}`);
    },
  });
  return {
    render,
    signCalls: () => signCalls,
    headOptions: () => headOptions,
    olderOptions: () => olderOptions,
  };
}

test("mount with connected wallet and no proof: zero signs, query gated, sign-once offered", async () => {
  const hook = await loadOrderPagesHook({ signImpl: async () => "0xsig" });
  const data = hook.render();
  assert.equal(hook.signCalls(), 0, "page load/refresh must not sign");
  assert.equal(data.needsAuthorization, true);
  assert.equal(data.isPending, false, "gated query is not fake loading");
  assert.equal(hook.headOptions().enabled, false);
  assert.equal(hook.headOptions().refetchInterval(), false, "poll does not run/sign without proof");
  assert.equal(hook.olderOptions().enabled, false);
  // Programmatic refetch (order placed/cancelled) also never signs.
  await data.refetch();
  assert.equal(hook.signCalls(), 0);
});

test("explicit authorizeOrders signs exactly once, then queries enable and poll", async () => {
  const hook = await loadOrderPagesHook({ signImpl: async () => "0xsig" });
  const data = hook.render();
  assert.equal(await data.authorizeOrders(), true);
  assert.equal(hook.signCalls(), 1);
  const after = hook.render();
  assert.equal(after.needsAuthorization, false);
  assert.equal(hook.headOptions().enabled, true);
  assert.equal(hook.headOptions().refetchInterval(), 5_000);
  // Poll queryFn itself is allowSign:false — it reuses the cached proof.
  const page = await hook.headOptions().queryFn({ signal: undefined });
  assert.equal(page.total, 1);
  assert.equal(hook.signCalls(), 1, "poll never re-signs while proof valid");
});

test("declined sign stays gated and is never retried automatically", async () => {
  const hook = await loadOrderPagesHook({
    signImpl: async () => { throw new Error("User rejected the request"); },
  });
  const data = hook.render();
  assert.equal(await data.authorizeOrders(), false);
  assert.equal(hook.signCalls(), 1);
  const after = hook.render();
  assert.equal(after.needsAuthorization, true);
  assert.equal(after.authorizationDeclined, true);
  assert.equal(hook.headOptions().enabled, false);
  assert.equal(hook.headOptions().refetchInterval(), false);
  await after.refetch();
  assert.equal(hook.signCalls(), 1, "no interval/programmatic retry after decline");
});

test("no auto-sign effects remain on page load surfaces", async () => {
  const app = await read("../src/App.tsx");
  assert.doesNotMatch(app, /useInternalBsvWallet|useInternalEvmWallet/);
  const layout = await read("../src/components/Layout.tsx");
  assert.doesNotMatch(layout, /follow-official|signSocialMutation/);
  for (const path of ["../src/hooks/useInternalBsvWallet.ts", "../src/hooks/useInternalEvmWallet.ts"]) {
    const source = await read(path);
    assert.doesNotMatch(source, /useEffect/, `${path} must not provision from an effect`);
    assert.match(source, /export async function provisionInternal/);
  }
  const hook = await read("../src/hooks/useWalletOrderPages.ts");
  assert.match(hook, /allowSign: false/);
  assert.doesNotMatch(hook, /enabled: wallets\.length > 0,/);
  const proof = await read("../src/lib/walletReadProof.ts");
  assert.doesNotMatch(proof, /localStorage\.|sessionStorage\./, "proof must never be persisted");
});
