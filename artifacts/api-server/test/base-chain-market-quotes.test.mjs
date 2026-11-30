import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const routes = await readFile(new URL("../src/routes/markets.ts", import.meta.url), "utf8");
const pairCounts = await readFile(new URL("../src/lib/marketPairCounts.ts", import.meta.url), "utf8");
const priceUpdater = await readFile(new URL("../src/lib/priceUpdater.ts", import.meta.url), "utf8");

test("public market lists, counts, and search exclude synthetic spot pairs quoted in BASE", () => {
  const marketList = routes.slice(
    routes.indexOf('router.get("/markets",'),
    routes.indexOf('router.get("/markets/count",'),
  );
  const marketCount = routes.slice(
    routes.indexOf('router.get("/markets/count",'),
    routes.indexOf('router.get("/markets/search",'),
  );
  const marketSearch = routes.slice(
    routes.indexOf('router.get("/markets/search",'),
    routes.indexOf('router.get("/markets/catalog",'),
  );
  const catalog = routes.slice(routes.indexOf('router.get("/markets/catalog",'));

  for (const route of [marketList, marketSearch]) {
    assert.match(route, /ne\(marketsTable\.type,\s*"spot"\)/);
    assert.match(route, /ne\(marketsTable\.quoteAsset,\s*"BASE"\)/);
  }
  assert.match(marketCount, /getExchangePairCounts/);
  assert.match(pairCounts, /ne\(marketsTable\.type,\s*"spot"\)/);
  assert.match(pairCounts, /ne\(marketsTable\.quoteAsset,\s*"BASE"\)/);
  assert.match(catalog, /NOT \(type = 'spot' AND quote_asset = 'BASE'\)/);
});

test("market seeding no longer creates BASE-quoted pairs", () => {
  assert.doesNotMatch(priceUpdater, /BASE_PAIRS/);
  assert.doesNotMatch(priceUpdater, /\[\s*BASE_PAIRS\s*,\s*"BASE"/);
});
