import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/orderbookChartSource.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const fill = { symbol: "A8/ETH", lastPrice: 0.0000005, priceSource: "orahdex-confirmed-fills" };
function load({ enabled = true, available = true, pairs = ["A8/ETH"], ticker = fill, fail = false } = {}) {
  const calls = { config: 0, pairs: 0, fills: 0 };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    process: { env: { EVM_ORDERBOOK_MATCHING_ENABLED: String(enabled), EVM_ORDERBOOK_ESCROW_ENABLED: String(enabled) } },
    require: path => {
      if (path.includes("ethereumOrderbookMarkets")) return { getActiveEthereumOrderbookPairs: async () => { calls.pairs++; return pairs; } };
      if (path.includes("evmOrderbookEscrow")) return { getEvmOrderbookEscrowConfig: async () => {
        calls.config++; if (fail) throw Error("Offline RPC fixture"); return { available };
      } };
      if (path.includes("executedCandleRanges")) return { fetchConfirmedTradeTicker: async () => { calls.fills++; return ticker; } };
      throw Error(`Unexpected import ${path}`);
    },
  });
  return { get: exports.getOrderbookChartTicker, calls };
}
test("an active verified pair uses the last confirmed fill without requiring two-sided depth", async () => {
  const api = load();
  assert.equal(await api.get("A8/ETH"), fill);
  assert.equal(api.calls.fills, 1);
});
test("disabled, unverified, unsupported, and failed routes fall back without inventing fills", async () => {
  for (const options of [{ enabled: false }, { available: false }, { pairs: [] }, { fail: true }]) {
    const api = load(options);
    assert.equal(await api.get("A8/ETH"), null);
    assert.equal(api.calls.fills, 0);
  }
});
test("a verified empty orderbook with no completed trades falls back to online reference", async () => {
  assert.equal(await load({ ticker: null }).get("A8/ETH"), null);
});
test("concurrent chart consumers share the read-only runtime verification", async () => {
  const api = load();
  await Promise.all(Array.from({ length: 10 }, () => api.get("A8/ETH")));
  assert.equal(api.calls.config, 1);
});
