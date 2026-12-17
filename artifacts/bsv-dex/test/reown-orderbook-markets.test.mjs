import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(
  new URL("../src/lib/reownOrderbookMarkets.ts", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exports = {};
vm.runInNewContext(compiled, { exports });
const { buildReownOrderbookMarkets, readReownReferenceTicker } = exports;

test("uses verified settlement pairs, including escrow-enabled bridge markets", () => {
  const rows = buildReownOrderbookMarkets(
    ["a8/eth", "LINK/ETH", "LINK/USDC", "ETH/ETH"],
    [
      {
        symbol: "A8/ETH",
        baseAsset: "A8",
        quoteAsset: "ETH",
        type: "simpleswap",
        status: "active",
        enabled: true,
        lastPrice: 0.0000016,
        priceChangePercent24h: 2.5,
      },
      {
        symbol: "LINK/ETH",
        baseAsset: "LINK",
        quoteAsset: "ETH",
        type: "spot",
        status: "active",
        enabled: true,
        lastPrice: 0.004,
        priceChangePercent24h: -1.25,
      },
      {
        symbol: "LINK/USDC",
        baseAsset: "LINK",
        quoteAsset: "USDC",
        type: "spot",
        status: "active",
        enabled: true,
        lastPrice: 10,
      },
      {
        symbol: "UNI/ETH",
        baseAsset: "UNI",
        quoteAsset: "ETH",
        type: "spot",
        status: "active",
        enabled: true,
        lastPrice: 0.002,
      },
      {
        symbol: "ETH/ETH",
        baseAsset: "ETH",
        quoteAsset: "ETH",
        type: "spot",
        status: "active",
        enabled: true,
        lastPrice: 1,
      },
    ],
  );

  assert.deepEqual(Array.from(rows, row => row.symbol), ["A8/ETH", "LINK/ETH"]);
  assert.equal(rows[0].network, "ethereum");
  assert.equal(rows[0].reownOrderbook, true);
  assert.equal(rows[0].swapOnly, false);
  assert.equal(rows[0].lastPrice, 0.0000016);
  assert.equal(rows[1].priceChangePercent24h, -1.25);
});

test("does not show unsupported, inactive, disabled, or unpriced pairs", () => {
  const rows = buildReownOrderbookMarkets(
    ["AAVE/ETH", "MATIC/ETH", "FET/ETH"],
    [
      { symbol: "AAVE/ETH", baseAsset: "AAVE", quoteAsset: "ETH", status: "active", enabled: false, lastPrice: 0.01 },
      { symbol: "MATIC/ETH", baseAsset: "MATIC", quoteAsset: "ETH", status: "paused", enabled: true, lastPrice: 0.0001 },
      { symbol: "FET/ETH", baseAsset: "FET", quoteAsset: "ETH", status: "active", enabled: true, lastPrice: 0 },
      { symbol: "DOGE/ETH", baseAsset: "DOGE", quoteAsset: "ETH", status: "active", enabled: true, lastPrice: 0.00001 },
    ],
  );

  assert.equal(rows.length, 0);
});

test("rejects malformed settlement pair lists", () => {
  const rows = buildReownOrderbookMarkets(
    ["ETH/ETH", "A8/USDT", "A8 /ETH", "???/ETH"],
    [{ symbol: "A8/ETH", baseAsset: "A8", quoteAsset: "ETH", status: "active", enabled: true, lastPrice: 1 }],
  );

  assert.equal(rows.length, 0);
});

test("reads a verified reference ticker without mixing its price and change", () => {
  const point = readReownReferenceTicker({
    lastPrice: 0.0000014,
    priceChangePercent24h: -3.25,
    source: "cross-reference",
  });

  assert.equal(point.price, 0.0000014);
  assert.equal(point.change, -3.25);
  assert.equal(point.source, "cross-reference");
  assert.equal(readReownReferenceTicker({
    lastPrice: 0.0000005,
    priceChangePercent24h: 2,
    source: "orahdex-confirmed-fills",
  }), null);
  assert.equal(readReownReferenceTicker({
    lastPrice: 0.0000014,
    priceChangePercent24h: null,
    source: "cross-reference",
  }), null);
});
