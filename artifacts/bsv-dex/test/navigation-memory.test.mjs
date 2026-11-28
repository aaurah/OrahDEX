import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tradeJs = compile(await readFile(new URL("../src/lib/lastTradeRoute.ts", import.meta.url), "utf8"));
const memoryJs = compile(await readFile(new URL("../src/lib/navigationMemory.ts", import.meta.url), "utf8"));
const hookJs = compile(await readFile(new URL("../src/hooks/useRememberedView.ts", import.meta.url), "utf8"));

function load(storage = new Map(), blocked = false) {
  const window = {
    location: { pathname: "/home", search: "" },
    localStorage: {
      getItem(key) { if (blocked) throw Error("Blocked"); return storage.get(key) ?? null; },
      setItem(key, value) { if (blocked) throw Error("Blocked"); storage.set(key, value); },
      removeItem(key) { if (blocked) throw Error("Blocked"); storage.delete(key); },
    },
  };
  const evaluate = (js, require = () => { throw Error("Unexpected dependency"); }) => {
    const exports = {};
    vm.runInNewContext(js, { exports, require, window, URLSearchParams });
    return exports;
  };
  const trade = evaluate(tradeJs);
  const memory = evaluate(memoryJs, name => {
    assert.equal(name, "./lastTradeRoute");
    return trade;
  });
  return { memory, window, storage, evaluate };
}

test("each main section independently returns to its last page and survives reload", () => {
  const { memory, storage } = load();
  for (const [page, search] of [
    ["/swap", "tab=buy"], ["/trade/APE-ETH", ""],
    ["/futures/ETH-USDT-PERP", ""], ["/settings/api-keys", ""],
    ["/markets", "category=meme&quote=ETH"], ["/dex", "view=coins"],
    ["/liquidity", "tab=positions"], ["/prediction", "tab=history"],
    ["/p2p", "view=direct"], ["/copy", "tab=my"], ["/nft", "tab=feed"],
    ["/staking", "tab=earn"], ["/explorer", ""], ["/genesis", ""],
    ["/keeper", ""], ["/fees", ""], ["/sovereign", ""], ["/tutorials", ""],
  ]) memory.rememberAppPage(page, search);
  for (const instance of [memory, load(storage).memory]) {
    assert.equal(instance.getNavigationDestination("/swap"), "/swap?tab=buy");
    assert.equal(instance.getNavigationDestination("/trade"), "/trade/APE-ETH");
    assert.equal(instance.getNavigationDestination("/futures"), "/futures/ETH-USDT-PERP");
    assert.equal(instance.getNavigationDestination("/settings"), "/settings/api-keys");
    assert.equal(instance.getNavigationDestination("/markets"), "/markets?category=meme&quote=ETH");
    assert.equal(instance.getNavigationDestination("/dex"), "/dex?view=coins");
    assert.equal(instance.getNavigationDestination("/liquidity"), "/liquidity?tab=positions");
    assert.equal(instance.getNavigationDestination("/staking"), "/staking?tab=earn");
  }
});

test("all four Exchange views are remembered, including explicit return to Swap", () => {
  const { memory } = load();
  for (const tab of ["buy", "bridge", "dex", "buy", "swap"]) {
    const search = tab === "swap" ? "" : `tab=${tab}`;
    memory.rememberAppPage("/swap", search);
    memory.rememberAppPage("/markets");
    assert.equal(memory.getNavigationDestination("/swap"), `/swap${search ? `?${search}` : ""}`);
  }
});

test("Wallet and Portfolio remember their shared mobile workspace but remain independent on desktop", () => {
  const { memory } = load();
  assert.equal(memory.getNavigationDestination("/wallet"), "/wallet");
  assert.equal(memory.getNavigationDestination("/portfolio"), "/portfolio");
  memory.rememberAppPage("/portfolio/ETH");
  assert.equal(memory.getNavigationDestination("/wallet", true), "/portfolio/ETH");
  assert.equal(memory.getNavigationDestination("/wallet"), "/wallet");
  memory.rememberAppPage("/wallet", "tab=addresses");
  assert.equal(memory.getNavigationDestination("/wallet", true), "/wallet?tab=addresses");
  assert.equal(memory.getNavigationDestination("/portfolio"), "/portfolio/ETH");
  assert.equal(memory.getNavigationDestination("/wallet"), "/wallet?tab=addresses");
});

test("pair redirect placeholders and other sections cannot overwrite pair memory", () => {
  const { memory } = load();
  memory.rememberAppPage("/trade/A8-ETH");
  memory.rememberAppPage("/futures/BTC-USDT-PERP");
  for (const path of ["/trade", "/futures", "/settings", "/swap"]) memory.rememberAppPage(path);
  assert.equal(memory.getNavigationDestination("/trade"), "/trade/A8-ETH");
  assert.equal(memory.getNavigationDestination("/futures"), "/futures/BTC-USDT-PERP");
});

test("active tab links use the current page before the tracking effect runs", () => {
  const { memory, window } = load();
  memory.rememberAppPage("/swap", "tab=buy");
  window.location = { pathname: "/swap", search: "?tab=bridge" };
  assert.equal(memory.getNavigationDestination("/swap"), "/swap?tab=bridge");
  memory.rememberAppPage("/trade/BSV-USDT");
  window.location = { pathname: "/trade/APE-ETH", search: "" };
  assert.equal(memory.getNavigationDestination("/trade"), "/trade/APE-ETH");
});

test("navigation storage excludes credentials, financial forms and transaction state", () => {
  const { memory, storage } = load();
  memory.rememberAppPage("/swap", "tab=buy&amount=250&recipient=private&token=secret&uri=wc-secret&txHash=proof&from=ETH&to=BTC");
  assert.equal(memory.getNavigationDestination("/swap"), "/swap?tab=buy&from=ETH&to=BTC");
  for (const path of ["/admin/users", "/admin/login", "/auth/callback", "/login", "//evil.com", "/swap/../admin"]) {
    memory.rememberAppPage(path, "token=secret");
  }
  assert.equal(storage.size, 1);
  assert.doesNotMatch([...storage.values()].join(), /secret|private|proof|250/);
});

test("malformed and cross-section stored destinations are rejected", () => {
  for (const path of ["https://evil.com/swap", "//evil.com/swap", "/trade/APE-ETH", "/swap/../admin", "/swap#token"]) {
    const { memory } = load(new Map([["orahdex:last-page:swap", path]]));
    assert.equal(memory.getNavigationDestination("/swap"), "/swap");
  }
});

test("blocked browser storage still preserves navigation and view choices in session", () => {
  const { memory } = load(new Map(), true);
  memory.rememberAppPage("/swap", "tab=buy");
  memory.rememberViewChoice("markets.category", "eth");
  assert.equal(memory.getNavigationDestination("/swap"), "/swap?tab=buy");
  assert.equal(memory.readViewChoice("markets.category", "usd", ["usd", "eth"]), "eth");
});

test("view choices are isolated, validated and restored without storing full page data", () => {
  const { memory, storage } = load();
  memory.rememberViewChoice("markets.category", "eth");
  memory.rememberViewChoice("buy.coin", "ETH");
  memory.rememberViewChoice("buy.fiat", "AUD");
  const reloaded = load(storage).memory;
  assert.equal(reloaded.readViewChoice("markets.category", "usd", ["usd", "eth"]), "eth");
  assert.equal(reloaded.readViewChoice("buy.coin", "BTC", ["BTC", "ETH"]), "ETH");
  assert.equal(reloaded.readViewChoice("buy.fiat", "USD", ["USD", "AUD"]), "AUD");
  assert.equal(reloaded.readViewChoice("markets.category", "usd", ["usd", "btc"]), "usd");
  memory.rememberViewChoice("portfolio.tab", null);
  assert.equal(memory.readViewChoice("portfolio.tab", "assets", ["assets", null]), null);
});

function hookHarness(env) {
  let cells = [], cursor = 0, effects = [];
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
      return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return cells[index] ??= { current: initial }; },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) {
      const index = cursor++;
      if (!cells[index] || deps.some((d, i) => !Object.is(d, cells[index][i]))) effects.push(fn);
      cells[index] = deps;
    },
  };
  const { useRememberedView } = env.evaluate(hookJs, name => {
    if (name === "react") return react;
    if (name === "@/lib/navigationMemory") return env.memory;
    throw Error(name);
  });
  return (...args) => {
    cursor = 0; effects = [];
    const result = useRememberedView(...args);
    effects.forEach(effect => effect());
    return result;
  };
}

test("remembered-view hook preserves choices on remount and explicit links take precedence", () => {
  const env = load();
  let render = hookHarness(env);
  let [value, update] = render("wallet.tab", "portfolio", ["portfolio", "activity"]);
  assert.equal(value, "portfolio");
  update("activity");
  [value] = render("wallet.tab", "portfolio", ["portfolio", "activity"]);
  assert.equal(value, "activity");
  render = hookHarness(env);
  [value] = render("wallet.tab", "portfolio", ["portfolio", "activity"]);
  assert.equal(value, "activity");
  [value] = hookHarness(env)("wallet.tab", "portfolio", ["portfolio", "activity"], "portfolio");
  assert.equal(value, "portfolio");
});

test("functional tab updates work repeatedly and hidden pages do not reset view choices", () => {
  const env = load();
  const render = hookHarness(env);
  let [value, update] = render("portfolio.tab", null, ["orders", null]);
  update(previous => previous === "orders" ? null : "orders");
  update(previous => previous === "orders" ? null : "orders");
  update(previous => previous === "orders" ? null : "orders");
  [value] = render("portfolio.tab", null, ["orders", null]);
  assert.equal(value, "orders");
  env.memory.rememberAppPage("/swap", "tab=buy");
  [value] = render("portfolio.tab", null, ["orders", null]);
  assert.equal(value, "orders");
});

test("desktop/mobile navigation and Exchange's hidden-page guard use shared navigation memory", async () => {
  const read = path => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
  const [desktop, mobile, swap, keeper] = await Promise.all([
    read("components/Layout.tsx"), read("components/mobile/MobileLayout.tsx"),
    read("pages/Swap.tsx"), read("components/mobile/MobileTabKeeper.tsx"),
  ]);
  assert.match(desktop, /href=\{getNavigationDestination\(href\)\}/);
  assert.match(desktop, /href=\{getNavigationDestination\(link.href\)\}/);
  assert.match(mobile, /navigate\(getNavigationDestination\(tab.path, true\)\)/);
  assert.match(swap, /if \(location === "\/swap"\) setActiveTab\(getExchangeTab\(urlTab\)\)/);
  assert.match(keeper, /location === "\/portfolio" \? "portfolio" : undefined/);
});
