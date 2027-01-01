import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const source = await readFile(new URL("../src/lib/walletOrderPages.ts", import.meta.url), "utf8");
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const wallet = `0x${"a".repeat(40)}`, other = `0x${"b".repeat(40)}`;
const sign = async () => "0xsignature";
function load(fetch = () => { throw Error("Unexpected fetch"); }) {
  const exports = {};
  vm.runInNewContext(compile(source), { exports, URLSearchParams, fetch, require: name =>
    name.endsWith("walletReadProof")
      ? { getWalletReadProof: async (wallet, scope, signMessage, signal, options) => {
            void wallet; void scope; void signal;
            if (options?.allowSign === false) throw new Error("Sign once to view your account data.");
            return { sig: await signMessage("challenge"), bundleId: "bundle", nonce: "0.nonce", expiresAt: 9999999999 };
          },
          walletReadHeaders: proof => ({
            "x-wallet-read-sig": proof.sig, "x-wallet-read-bundle": proof.bundleId,
            "x-wallet-read-nonce": proof.nonce, "x-wallet-read-expires": String(proof.expiresAt),
          }) }
      : { API_BASE: "/api" } });
  return exports;
}
// Hook harness: connected wallet with a valid signed proof, so queries are
// authorised. The no-proof sign-once gating is covered in
// no-sign-on-refresh.test.mjs.
function hookRequire(extra = {}) {
  return name => {
    if (name === "react") return {
      useMemo: callback => callback(),
      useEffect: () => {},
      useRef: value => ({ current: value }),
      useState: factory => [typeof factory === "function" ? factory() : factory, () => {}],
      ...(extra.react ?? {}),
    };
    if (name === "wagmi") return {
      useAccount: () => ({ address: wallet }),
      useSignMessage: () => ({ signMessageAsync: async () => "0xsignature" }),
    };
    if (name.endsWith("walletReadProof")) return {
      hasValidWalletReadProof: () => true,
      walletReadProofExpiresAt: () => Math.floor(Date.now() / 1000) + 300,
      getWalletReadProof: async () => ({ sig: "0xsignature", bundleId: "bundle", nonce: "0.nonce", expiresAt: 9999999999 }),
    };
    if (name.endsWith("walletSignQueue")) return {
      runWalletSignExclusive: task => task(),
      dedupeWalletSign: (key, task) => { void key; return task(); },
    };
    if (name === "@tanstack/react-query") return extra.query;
    return load();
  };
}
const plain = value => JSON.parse(JSON.stringify(value));
const order = (id, symbol, status = "open", createdAt = "2026-11-01T00:00:00Z") =>
  ({ id, symbol, status, createdAt, walletAddress: wallet });
function response(rows, total = rows.length, active = rows.filter(o => load().isActiveOrder(o)).length) {
  return { ok: true, headers: new Headers({
    "X-Orders-Total": String(total), "X-Orders-Active": String(active),
    "X-Orders-Selected-Pair": String(rows.filter(o => o.symbol === "A8/ETH").length),
  }), json: async () => rows };
}

test("selected pair comes first even for older closed orders, without removing other pairs or mutating input", () => {
  const api = load();
  const rows = [order("new", "BTC/USDT", "open", "2026-11-28"), order("old", "A8/ETH", "filled"),
    order("middle", "ETH/USDT", "cancelled", "2026-11-20"), order("old", "A8/ETH", "filled")];
  assert.deepEqual(plain(api.selectedPairFirst(rows, "A8/ETH")).map(o => o.id), ["old", "new", "middle"]);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].id, "new");
  assert.deepEqual(plain(api.selectedPairFirst(rows, "BTC/USDT")).map(o => o.id), ["new", "middle", "old"]);
});
test("all pending and partially filled orders remain active, not falsely closed", () => {
  const { isActiveOrder } = load();
  for (const status of ["open", "partial", "pending", "processing", "settlement_pending"]) {
    assert.equal(isActiveOrder({ status }), true);
  }
  for (const status of ["filled", "cancelled", "expired"]) assert.equal(isActiveOrder({ status }), false);
});
test("wallet deduplication is case-insensitive only for EVM addresses", () => {
  const { orderWallets } = load();
  assert.deepEqual(plain(orderWallets([wallet, `0x${"A".repeat(40)}`, null, other, wallet])), [wallet, other]);
  assert.deepEqual(plain(orderWallets(["SolAbC", "Solabc", "SolAbC"])), ["SolAbC", "Solabc"]);
});
test("pages request all pairs, bounded limits and accurate total counts beyond the loaded page", async () => {
  let requests = 0;
  const api = load(async (url, options) => {
    const query = new URL(url, "https://fixture.invalid").searchParams;
    assert.equal(query.get("limit"), "200");
    assert.equal(query.get("prioritizeSymbol"), "A8/ETH");
    assert.equal(query.has("symbol"), false, "selected pair must not become a filter");
    assert.equal(query.get("offset"), requests++ === 0 ? "0" : "200");
    assert.equal(options.cache, "no-store");
    assert.equal(query.has("sig"), false, "proof never travels in the URL");
    assert.equal(options.headers["x-wallet-read-bundle"], "bundle");
    return response([order(String(requests), "A8/ETH")], 301, 27);
  });
  const first = await api.fetchWalletOrderPage([wallet], "A8/ETH", 0, undefined, sign);
  const next = await api.fetchWalletOrderPage([wallet], "A8/ETH", 200, undefined, sign);
  assert.equal(first.total, 301);
  assert.equal(first.active, 27);
  assert.equal(first.more, true);
  assert.equal(next.offset, 200);
  assert.equal(next.orders[0].ownerWalletAddress, wallet);
});
test("a complete final page and an empty wallet do not offer endless loading", async () => {
  const first = load(async () => response([order("last", "BTC/USDT")], 201, 1));
  assert.equal((await first.fetchWalletOrderPage([wallet], "A8/ETH", 200, undefined, sign)).more, false);
  const empty = load(async () => response([], 0, 0));
  const page = await empty.fetchWalletOrderPage([wallet], "A8/ETH", 0, undefined, sign);
  assert.equal(page.total, 0); assert.equal(page.more, false);
});
test("alternate wallets retain individual owners and totals without mixing ownership", async () => {
  const api = load(async url => {
    const requested = new URL(url, "https://fixture.invalid").searchParams.get("walletAddress");
    return response([{ ...order(requested, "A8/ETH"), walletAddress: requested }], requested === wallet ? 5 : 9, 2);
  });
  const page = await api.fetchWalletOrderPage([wallet, other], "A8/ETH", 0, undefined, sign);
  assert.equal(page.total, 14); assert.equal(page.active, 4);
  assert.deepEqual(plain(page.orders).map(o => o.ownerWalletAddress), [wallet, other]);
});
test("outages, missing totals and foreign wallet rows fail explicitly rather than appearing as zero orders", async () => {
  await assert.rejects(() => load(async () => ({ ok: false, status: 503 })).fetchWalletOrderPage([wallet], "A8/ETH", 0, undefined, sign), /503/);
  await assert.rejects(() => load(async () => ({ ...response([]), headers: new Headers() })).fetchWalletOrderPage([wallet], "A8/ETH", 0, undefined, sign), /totals/);
  await assert.rejects(() => load(async () => response([{ ...order("foreign", "A8/ETH"), walletAddress: other }])).fetchWalletOrderPage([wallet], "A8/ETH", 0, undefined, sign), /invalid wallet/);
});
test("only the first page polls; older history is on demand and merged orders are memoized", async () => {
  const source = await readFile(new URL("../src/hooks/useWalletOrderPages.ts", import.meta.url), "utf8");
  let headOptions, olderOptions;
  const head = { data: { orders: [order("first", "BTC/USDT")], total: 250, active: 15, selected: 1, more: true } };
  const older = { data: { pages: [{ orders: [order("old", "A8/ETH", "filled")], offset: 200, more: false }] } };
  const exports = {};
  vm.runInNewContext(compile(source), { exports, require: hookRequire({ query: {
    useQuery: options => { headOptions = options; return head; },
    useInfiniteQuery: options => { olderOptions = options; return older; },
  } }) });
  const data = exports.useWalletOrderPages([wallet], "A8/ETH");
  assert.equal(headOptions.enabled, true);
  assert.equal(headOptions.refetchInterval(), 5_000);
  assert.equal(olderOptions.enabled, false);
  assert.equal(olderOptions.refetchInterval, undefined);
  assert.equal(olderOptions.initialPageParam, 200);
  assert.equal(data.orders[0].id, "old");
  assert.equal(data.hasMore, false);
  assert.equal(data.total, 250);
  assert.match(source, /\[head.data, older.data, symbol\]/);
});
test("retry also recovers a failed first request for older orders", async () => {
  const source = await readFile(new URL("../src/hooks/useWalletOrderPages.ts", import.meta.url), "utf8");
  const calls = [];
  const exports = {};
  vm.runInNewContext(compile(source), { exports, require: hookRequire({ query: {
    useQuery: () => ({ refetch: async () => calls.push("head") }),
    useInfiniteQuery: () => ({ isError: true, refetch: async () => calls.push("older") }),
  } }) });
  await exports.useWalletOrderPages([wallet], "A8/ETH").refetch();
  assert.deepEqual(calls, ["head", "older"]);
});
test("older pages become refreshable only after the customer requests them, independently for each pair", async () => {
  const source = await readFile(new URL("../src/hooks/useWalletOrderPages.ts", import.meta.url), "utf8");
  let requested = new Set(), options, requests = 0;
  const exports = {};
  let stateCall = 0;
  vm.runInNewContext(compile(source), { exports, require: hookRequire({
    react: { useState: factory => {
      stateCall++;
      if (stateCall % 5 === 1) return [requested, update => { requested = update(requested); }];
      return [typeof factory === "function" ? factory() : factory, () => {}];
    } },
    query: {
      useQuery: () => ({}),
      useInfiniteQuery: value => { options = value; return { fetchNextPage: async () => { requests++; } }; },
    },
  }) });
  const first = exports.useWalletOrderPages([wallet], "A8/ETH");
  assert.equal(options.enabled, false);
  await first.loadMore();
  assert.equal(requests, 1);
  exports.useWalletOrderPages([wallet], "A8/ETH");
  assert.equal(options.enabled, true, "explicit trade/cancel invalidations can now refresh loaded older orders");
  assert.equal(options.refetchInterval, undefined);
  exports.useWalletOrderPages([wallet], "BTC/USDT");
  assert.equal(options.enabled, false, "changing pairs must not load older history automatically");
});
test("summary shows full counts, selected pair and loading controls, but never fake zero totals on errors", async () => {
  const source = await readFile(new URL("../src/components/WalletOrdersSummary.tsx", import.meta.url), "utf8");
  const exports = {};
  const element = (type, props) => ({ type, props });
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText, { exports, require: () => ({ jsx: element, jsxs: element, Fragment: "fragment" }) });
  const text = node => node == null || typeof node === "boolean" ? "" :
    Array.isArray(node) ? node.map(text).join("") : typeof node === "object" ? text(node.props?.children) : String(node);
  let loaded = 0;
  const base = { hasWallet: true, hasData: true, total: 301, active: 27, selected: 82,
    orders: Array(200).fill({}), hasMore: true, loadMore() { loaded++; },
    needsAuthorization: false, isAuthorizing: false, authorizationDeclined: false,
    authorizeOrders: async () => true };
  const rendered = exports.WalletOrdersSummary({ data: base, symbol: "A8/ETH" });
  assert.match(text(rendered), /301 total orders/);
  assert.match(text(rendered), /27 active/);
  assert.match(text(rendered), /274 in history/);
  assert.match(text(rendered), /A8\/ETH first \(82\)/);
  assert.match(text(rendered), /Loaded 200 of 301/);
  const button = rendered.props.children.find(child => child?.type === "button");
  button.props.onClick();
  assert.equal(loaded, 1);
  const failed = exports.WalletOrdersSummary({ data: {
    ...base, hasData: false, isError: true, total: 0, hasMore: false, error: Error("offline"),
  }, symbol: "A8/ETH" });
  assert.match(text(failed), /offline/);
  assert.doesNotMatch(text(failed), /0 total orders/);
  assert.equal(exports.WalletOrdersSummary({ data: { ...base, hasWallet: false }, symbol: "A8/ETH" }), null);
});
test("both trade views use all-pair pages; mobile groups the selected pair before other pairs", async () => {
  for (const path of ["Spot.tsx", "mobile/MobileTrade.tsx"]) {
    const source = await readFile(new URL(`../src/pages/${path}`, import.meta.url), "utf8");
    assert.match(source, /useWalletOrderPages\(\[address, altAddress\], symbol\)/);
    assert.match(source, /WalletOrdersSummary data=\{orderPages\}/);
    assert.doesNotMatch(source, /hideOtherPairs|No orders for \{symbol\}/);
    if (path.includes("Mobile")) {
      assert.ok(source.indexOf("Selected pair`, rows:") < source.indexOf('label: "Other pairs", rows:'));
      assert.match(source, /group.rows.filter\(isActiveOrder\)/);
      assert.match(source, /Cancel shown/);
      assert.match(source, /if \(!\["open", "partial"\].includes\(order.status\)\) continue/);
    }
  }
});
