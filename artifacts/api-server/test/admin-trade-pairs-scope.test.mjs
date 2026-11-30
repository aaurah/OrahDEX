import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const adminRoute = await readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8");
const pairCounts = await readFile(new URL("../src/lib/marketPairCounts.ts", import.meta.url), "utf8");

test("admin Trade Pairs count and rows share the configured exchange-market scope", () => {
  const route = adminRoute.slice(
    adminRoute.indexOf('router.get("/pairs",'),
    adminRoute.indexOf('router.patch("/pairs/:symbol/status",'),
  );

  assert.match(route, /exchangeMarketScope\(\)/);
  assert.match(route, /const where = and\(exchangeMarketScope\(\), \.\.\.conditions\)/);
  assert.equal((route.match(/\.where\(where\)/g) ?? []).length, 2);
  assert.match(route, /Unsupported exchange market type/);
});

test("shared exchange-market scope excludes provider catalogs and synthetic BASE spot rows", () => {
  assert.match(pairCounts, /EXCHANGE_MARKET_TYPES = \["spot", "futures", "perpetual"\]/);
  assert.match(pairCounts, /inArray\(marketsTable\.type, EXCHANGE_MARKET_TYPES\)/);
  assert.match(pairCounts, /ne\(marketsTable\.type, "spot"\)/);
  assert.match(pairCounts, /ne\(marketsTable\.quoteAsset, "BASE"\)/);
  assert.match(pairCounts, /\.where\(exchangeMarketScope\(\)\)/);
});
