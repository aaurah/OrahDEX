import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  parseMarketPagination, paginateWithTotal, marketsETagFor,
  marketPriceProvenance, marketReadiness, canonicalTokenIdentity,
  tokenIdentityStatus, isMissingColumnError,
} from "../src/lib/marketCatalogTruth.mjs";
import { toCompactMarket } from "../src/lib/compactMarket.mjs";

test("MKT-PERF-01 pagination bounded default100 max500, invalid never widens", () => {
  assert.deepEqual(parseMarketPagination({}), { limit: 100, offset: 0 });
  assert.deepEqual(parseMarketPagination({ limit: "50000", offset: "-5" }), { limit: 500, offset: 0 });
  assert.deepEqual(parseMarketPagination({ limit: "0" }), { limit: 1, offset: 0 });
  assert.deepEqual(parseMarketPagination({ limit: "abc", offset: "xyz" }), { limit: 100, offset: 0 });
  assert.deepEqual(parseMarketPagination({ limit: "-100" }), { limit: 1, offset: 0 });
});

test("MKT-01 total before pagination, 250 rows across pages, cached=uncached shape", () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ symbol: `T${i}/USDT`, lastPrice: i + 1 }));
  const p1 = paginateWithTotal(rows, { limit: 100, offset: 0 });
  const p3 = paginateWithTotal(rows, { limit: 100, offset: 200 });
  assert.equal(p1.total, 250); assert.equal(p1.items.length, 100); assert.equal(p1.hasMore, true);
  assert.equal(p3.total, 250); assert.equal(p3.items.length, 50); assert.equal(p3.hasMore, false);
  assert.equal(paginateWithTotal(rows, { limit: 100, offset: 999 }).total, 250);
});

test("MKT-03 ETag changes on any displayed field, stable when identical", () => {
  const base = [{ symbol: "BTC/USDT", lastPrice: 1, volume24h: 2, priceSource: "observed", executionReady: false }];
  const etag = marketsETagFor(base, { total: 250, variant: "0:100" });
  assert.equal(marketsETagFor(structuredClone(base), { total: 250, variant: "0:100" }), etag);
  for (const change of [
    { lastPrice: 2 }, { volume24h: 3 }, { priceSource: "symbol-cross-reference" },
    { executionReady: true }, { symbol: "ETH/USDT" },
  ]) {
    assert.notEqual(
      marketsETagFor([{ ...base[0], ...change }], { total: 250, variant: "0:100" }), etag,
      JSON.stringify(change));
  }
  assert.notEqual(marketsETagFor(base, { total: 251, variant: "0:100" }), etag);
  // Row beyond the old 20-row spot-check still changes the ETag.
  const many = Array.from({ length: 100 }, (_, i) => ({ symbol: `T${i}`, lastPrice: 1 }));
  const changed = structuredClone(many); changed[99].lastPrice = 2;
  assert.notEqual(marketsETagFor(many, { total: 100 }), marketsETagFor(changed, { total: 100 }));
});

test("MKT-02/05 PRC-01 provenance: observed only verbatim stored, derived is reference", () => {
  const observed = marketPriceProvenance({
    lastPrice: 10, storedPrice: 10, priceSource: "gate", priceObserved: true,
    priceObservedAt: "2026-12-29T00:00:00Z",
  });
  assert.equal(observed.priceObserved, true);
  assert.equal(observed.priceReferenceOnly, false);
  for (const derivedSource of ["symbol-cross-reference", "direct-pair-reference", "static-fallback-seed"]) {
    const p = marketPriceProvenance({ lastPrice: 10, storedPrice: 0, derivedSource });
    assert.equal(p.priceObserved, false, derivedSource);
    assert.equal(p.priceReferenceOnly, true, derivedSource);
    assert.equal(p.priceSymbolKeyed, true, derivedSource);
    assert.equal(p.priceObservedAt, null, derivedSource);
  }
  const unobserved = marketPriceProvenance({
    lastPrice: 1, storedPrice: 1, priceSource: "static-fallback-seed", priceObserved: false,
  });
  assert.equal(unobserved.priceObserved, false);
  assert.equal(unobserved.priceNominal, true);
  assert.equal(marketPriceProvenance({ lastPrice: 0 }).priceSource, null);
});

test("MKT-04 CAT-02/03 readiness separated, listing never tradable", () => {
  const virtual = marketReadiness({ type: "catalog", virtual: true });
  assert.equal(virtual.catalogListed, true);
  assert.equal(virtual.classification, "generated_candidate");
  assert.equal(virtual.identityVerified, false);
  assert.equal(virtual.providerRouteVerified, false);
  assert.equal(virtual.executionReady, false);
  assert.equal(virtual.executable, false);
  assert.equal(virtual.externalRouting, false);
  const provider = marketReadiness({ type: "simpleswap", enabled: true });
  assert.equal(provider.configured, true);
  assert.equal(provider.providerCandidate, true);
  assert.equal(provider.providerRouteVerified, false);
  assert.equal(provider.executionReady, false);
  const native = marketReadiness({ type: "spot", pinned: true, enabled: true });
  assert.equal(native.nativeTrading, true);
  assert.equal(native.executionReady, false);
  assert.equal(marketReadiness({ type: "spot", pinned: false }).nativeTrading, false);
  assert.equal(marketReadiness({ type: "letsexchange" }).externalRouting, false);
});

test("TOK-01 fake same-symbol contract inherits nothing; exact registry match verifies", () => {
  const registryEntry = { chainId: 1, address: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6 };
  const real = tokenIdentityStatus({ symbol: "USDT", chainId: 1, ...registryEntry, registryEntry });
  assert.equal(real.identityVerified, true);
  assert.equal(real.priceInheritance, true);
  assert.equal(real.assetId, "evm:1:0xdac17f958d2ee523a2206206994597c13d831ec7");
  const fake = tokenIdentityStatus({
    symbol: "USDT", chainId: 1,
    address: "0x1111111111111111111111111111111111111111", decimals: 6, registryEntry,
  });
  assert.equal(fake.identityVerified, false);
  assert.equal(fake.priceInheritance, false);
  assert.notEqual(fake.assetId, real.assetId);
  // Wrong chain and wrong decimals are distinct, unverified identities.
  assert.equal(tokenIdentityStatus({ symbol: "USDT", address: registryEntry.address, decimals: 6, chainId: 56, registryEntry }).identityVerified, false);
  assert.equal(tokenIdentityStatus({
    symbol: "USDT", chainId: 1, address: registryEntry.address, decimals: 18, registryEntry,
  }).identityVerified, false);
  // Zero address / malformed / bad decimals fail closed.
  assert.equal(canonicalTokenIdentity({ chainId: 137, address: "0x0000000000000000000000000000000000000000", decimals: 18 }), null);
  assert.equal(canonicalTokenIdentity({ chainId: 1, address: "0x123", decimals: 6 }), null);
  assert.equal(canonicalTokenIdentity({ chainId: 1, address: registryEntry.address, decimals: 99 }), null);
});

test("schema-compat: missing provenance column detected, other errors not swallowed", () => {
  assert.equal(isMissingColumnError({ code: "42703", message: "column price_source does not exist" }), true);
  assert.equal(isMissingColumnError(new Error('column "price_observed" does not exist')), true);
  assert.equal(isMissingColumnError({ code: "42P01", message: "relation does not exist" }), false);
  assert.equal(isMissingColumnError(null), false);
});

test("compact row carries provenance/readiness fail-closed", () => {
  const c = toCompactMarket({ symbol: "A/ETH", lastPrice: 1, type: "catalog" });
  assert.equal(c.priceObserved, false);
  assert.equal(c.priceReferenceOnly, true);
  assert.equal(c.executionReady, false);
  assert.equal(c.nativeTrading, false);
});

test("source guards: bounded markets, totals, no weak ETag, no unbounded consumers", async () => {
  const markets = await readFile(new URL("../src/routes/markets.ts", import.meta.url), "utf8");
  assert.match(markets, /parseMarketPagination\(req\.query/);
  assert.match(markets, /paginateWithTotal\(filtered/);
  assert.match(markets, /X-Total-Count", String\(page\.total\)/);
  assert.match(markets, /X-Total-Count", String\(total\)/);
  assert.doesNotMatch(markets, /Math\.min\(50_000/);
  assert.doesNotMatch(markets, /function makeETag/);
  assert.doesNotMatch(markets, /X-Total-Count", String\((?:out|result)\.length\)/);
  assert.doesNotMatch(markets, /externalRouting: (?:type|m\.type) === "simpleswap"/);
  assert.match(markets, /selectMarketsWhere/);
  assert.match(markets, /queryMarketsRaw/);
  const catalog = await readFile(new URL("../src/routes/catalog.ts", import.meta.url), "utf8");
  assert.doesNotMatch(catalog, /maxLimit: 5000/);
  assert.match(catalog, /generated_candidate_route_not_verified/);
  const registry = await readFile(new URL("../src/lib/tokenRegistry.ts", import.meta.url), "utf8");
  assert.doesNotMatch(registry, /GHO:\s+\{ address: "0x0000/);
  assert.match(registry, /0x3c499c542cef5e3811e1192ce70d8cc03d5c3359/);
  const staged = await readFile(
    new URL("../../bsv-dex/src/hooks/useStagedMarkets.ts", import.meta.url), "utf8");
  assert.match(staged, /MAX_STAGED_ROWS = 2000/);
  assert.doesNotMatch(staged, /fetchMarkets\("pricedOnly=true&compact=1"\)/);
});
