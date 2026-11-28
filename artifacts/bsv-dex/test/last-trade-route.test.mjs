import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/lastTradeRoute.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function createMemory(storage = new Map(), blocked = false) {
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    window: { localStorage: {
      getItem(key) { if (blocked) throw new Error("Blocked"); return storage.get(key) ?? null; },
      setItem(key, value) { if (blocked) throw new Error("Blocked"); storage.set(key, value); },
    } },
  });
  return exports;
}

test("first visit has a default, but leaving Trade preserves the selected pair", () => {
  const memory = createMemory();
  assert.equal(memory.getLastTradeRoute(), "/trade/BSV-USDT");
  memory.rememberTradeRoute("/trade/A8-ETH");
  for (const tab of ["/swap", "/markets", "/wallet", "/settings", "/trade"]) {
    memory.rememberTradeRoute(tab);
    assert.equal(memory.getLastTradeRoute(), "/trade/A8-ETH");
  }
});

test("the latest explicitly opened pair wins, including after a page reload", () => {
  const storage = new Map();
  const memory = createMemory(storage);
  memory.rememberTradeRoute("/trade/A8-ETH");
  memory.rememberTradeRoute("/trade/APE-ETH");
  assert.equal(createMemory(storage).getLastTradeRoute(), "/trade/APE-ETH");
  memory.rememberTradeRoute("/trade/BSV-USDT");
  assert.equal(memory.getLastTradeRoute(), "/trade/BSV-USDT");
});

test("unrelated, malformed and external stored destinations cannot become Trade links", () => {
  for (const path of ["/trade", "/trade/", "/trade/../settings", "/trade/A8-ETH/extra", "https://evil.test/trade/A8-ETH", "//evil.test", "/futures/A8-ETH", "/trade/<script>-ETH"]) {
    const storage = new Map([["orahdex:last-trade-route", path]]);
    const memory = createMemory(storage);
    assert.equal(memory.getLastTradeRoute(), "/trade/BSV-USDT", path);
    memory.rememberTradeRoute("/trade/APE-ETH");
    memory.rememberTradeRoute(path);
    assert.equal(memory.getLastTradeRoute(), "/trade/APE-ETH", path);
  }
});

test("query strings are excluded and existing underscore pair links are supported", () => {
  const memory = createMemory();
  memory.rememberTradeRoute("/trade/APE-ETH?source=markets#orders");
  assert.equal(memory.getLastTradeRoute(), "/trade/APE-ETH");
  memory.rememberTradeRoute("/trade/A8_ETH");
  assert.equal(memory.getLastTradeRoute(), "/trade/A8_ETH");
});

test("blocked browser storage does not break in-session pair memory", () => {
  const memory = createMemory(new Map(), true);
  assert.equal(memory.getLastTradeRoute(), "/trade/BSV-USDT");
  memory.rememberTradeRoute("/trade/A8-ETH");
  memory.rememberTradeRoute("/swap");
  assert.equal(memory.getLastTradeRoute(), "/trade/A8-ETH");
});

test("desktop and mobile tabs use the remembered-route entry point", async () => {
  for (const path of ["../src/components/Layout.tsx", "../src/components/mobile/MobileLayout.tsx"]) {
    const text = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(text, /(?:href|path):\s*"\/trade",\s*(?:matchPrefix:\s*"\/trade",\s*)?label:\s*"Trade"/);
  }
  const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /rememberAppPage\(location, search\)/);
  assert.match(app, /path="\/trade"><RedirectTo href=\{getLastTradeRoute\(\)\}/);
});
