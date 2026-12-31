import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeSimpleSwapCurrency, dedupeCatalogCoins, catalogPairCandidates,
  pickUsdPrice, planValuesInsertChunks, planArrayInsertChunks,
  catalogInsertChunkSize, PG_MAX_BIND_PARAMS, canonicalContractAddress,
  tokenAssetId, catalogPairIdentityKey, dedupeByCatalogIdentity,
} from "../src/lib/catalogUsdSync.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("CT-08 30k candidates: no chunk exceeds 65,535 bind params", () => {
  // 30,000 candidates at 4 params/row (old 25k chunk = 100,000 params).
  const coins = Array.from({ length: 1500 }, (_, i) =>
    normalizeSimpleSwapCurrency({ symbol: `coin${i}`, name: `Coin ${i}`, network: "ERC20" }));
  const candidates = catalogPairCandidates(coins);
  assert.ok(candidates.length >= 30000, `candidates=${candidates.length}`);

  for (const plan of [planValuesInsertChunks(30000, 4), planValuesInsertChunks(candidates.length, 4)]) {
    assert.equal(plan.reduce((n, c) => n + c.rows, 0), plan === undefined ? 0 : plan.at(-1).end);
    assert.ok(plan.every(c => c.params <= PG_MAX_BIND_PARAMS), JSON.stringify(plan));
    assert.ok(plan.every(c => c.params === c.rows * 4));
  }
  // Array/UNNEST bulk used by catalogSync: one param per column.
  const arrayPlan = planArrayInsertChunks(30000, 4);
  assert.equal(arrayPlan.reduce((n, c) => n + c.rows, 0), 30000);
  assert.ok(arrayPlan.every(c => c.params === 4 && c.params <= PG_MAX_BIND_PARAMS));
  assert.ok(catalogInsertChunkSize(4) * 4 <= PG_MAX_BIND_PARAMS);
  assert.ok(catalogInsertChunkSize(13, 500) * 13 <= PG_MAX_BIND_PARAMS);

  const sync = read("../src/lib/catalogSync.ts");
  assert.ok(!sync.includes("25000"), "25k VALUES chunk remains");
  assert.match(sync, /UNNEST\(\$1::text\[\], \$2::text\[\], \$3::text\[\], \$4::text\[\], \$5::text\[\]\)/);
  assert.match(sync, /planArrayInsertChunks\(candidates\.length, 5\)/);
});

test("CT-09 conflicting duplicate assetId permanently rejected (A/B/A)", () => {
  const a = normalizeSimpleSwapCurrency({ symbol: "usdterc20", name: "Tether" });
  const b = { ...a, symbol: "EVIL" };
  const { coins, quarantined, rejectedAssetIds } = dedupeCatalogCoins([a, b, a, b, a]);
  assert.deepEqual(coins, []);
  assert.equal(quarantined.length, 5);
  assert.deepEqual(rejectedAssetIds, [a.assetId]);
  // Unrelated coin in same run unaffected.
  const other = normalizeSimpleSwapCurrency({ symbol: "eth", name: "Ethereum" });
  assert.deepEqual(dedupeCatalogCoins([a, b, other, a]).coins.map(c => c.assetId), [other.assetId]);
});

test("CT-09 EVM checksum/lowercase equivalent; Solana case-sensitive", () => {
  const checksum = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const lower = checksum.toLowerCase();
  assert.equal(canonicalContractAddress("ERC20", checksum), lower);
  const a = normalizeSimpleSwapCurrency({ symbol: "usdcerc20", contract_address: checksum });
  const b = normalizeSimpleSwapCurrency({ symbol: "usdcerc20", contract_address: lower });
  assert.equal(a.assetId, b.assetId);
  assert.equal(a.contractAddress, lower);
  // Checksum variant is an exact duplicate, not a conflict.
  assert.equal(dedupeCatalogCoins([a, b]).coins.length, 1);

  const solA = normalizeSimpleSwapCurrency({ symbol: "foo", network: "SOL", contract_address: "AbCdEf" });
  const solB = normalizeSimpleSwapCurrency({ symbol: "foo", network: "SOL", contract_address: "aBcDeF" });
  assert.notEqual(solA.assetId, solB.assetId);
  assert.equal(solA.contractAddress, "AbCdEf");
  assert.equal(dedupeCatalogCoins([solA, solB]).coins.length, 2);
});

test("CT-10 same-symbol distinct chain/contract preserved in identity keys", () => {
  const a = normalizeSimpleSwapCurrency({ symbol: "fooerc20", contract_address: "0x" + "a".repeat(40) });
  const b = normalizeSimpleSwapCurrency({ symbol: "foo", network: "BSC", contract_address: "0x" + "b".repeat(40) });
  const c = normalizeSimpleSwapCurrency({ symbol: "fooerc20", contract_address: "0x" + "c".repeat(40) });
  assert.equal(a.symbol, "FOO"); assert.equal(b.symbol, "FOO"); assert.equal(c.symbol, "FOO");
  const pairs = [a, b, c].map(coin => ({
    symbol: "FOO/USDT", baseAsset: "FOO", quoteAsset: "USDT", baseAssetId: coin.assetId,
  }));
  assert.equal(dedupeByCatalogIdentity(pairs, catalogPairIdentityKey).length, 3);
  assert.notEqual(tokenAssetId(1, "0x" + "A".repeat(40)), tokenAssetId(56, "0x" + "A".repeat(40)));
  assert.equal(tokenAssetId(1, "0x" + "A".repeat(40)), `evm:1:0x${"a".repeat(40)}`);

  const le = read("../src/routes/letsexchange.ts");
  assert.ok(!le.includes("seenSymbols"), "simpleswap pairs still dedupe by symbol");
  assert.ok(!le.includes("bySymbol"), "legacy pairs still dedupe by symbol");
  assert.match(le, /baseAssetId: coin\.assetId/);
  assert.match(le, /assetId: c\.assetId/);
  assert.match(le, /identityStatus: "legacy_symbol_only"/);

  const tokens = read("../src/routes/tokens.ts");
  assert.ok(!/DISTINCT ON \(symbol\)/.test(tokens), "tokens list collapses by symbol");
  assert.match(tokens, /assetId:\s+tokenAssetId\(r\.chain_id, r\.address\)/);
  assert.match(tokens, /ambiguous = entry\.addresses\.length > 1/);
});

test("CT-11 cached price keeps observation time/source; nominal labelled", () => {
  const now = 1_800_000_000_000;
  const old = now - 3 * 3600_000;
  // Fresh caller asOf must not re-date a cached entry.
  const hit = pickUsdPrice("ETH", [{
    source: "gate/coingecko", asOf: now,
    prices: { ETH: { usd: 3000, observedAt: old, source: "gate", nominal: false, observed: true } },
  }], { now, allowStale: true });
  assert.equal(hit.observedAt, old);
  assert.equal(hit.source, "gate");
  assert.equal(hit.stale, true);
  assert.equal(hit.ageMs, 3 * 3600_000);
  // Without allowStale the stale cached price is refused, not refreshed.
  assert.equal(pickUsdPrice("ETH", [{
    source: "gate/coingecko", asOf: now,
    prices: { ETH: { usd: 3000, observedAt: old, source: "gate" } },
  }], { now }), null);
  // Nominal entry never masquerades as observed/fresh.
  const nominal = pickUsdPrice("USDT", [{
    source: "x", asOf: now,
    prices: { USDT: { usd: 1, observedAt: now, source: "stablecoin-nominal", nominal: true, observed: false } },
  }], { now });
  assert.equal(nominal.nominal, true);
  assert.equal(nominal.observed, false);
  assert.equal(nominal.stale, true);
  assert.equal(nominal.observedAt, null);
  assert.equal(pickUsdPrice("USDT", [{
    source: "x", prices: { USDT: { usd: 1, nominal: true } },
  }], { now, allowNominal: false }), null);

  for (const rel of ["../src/routes/catalog.ts", "../src/routes/externalSwap.ts", "../src/routes/swap.ts"]) {
    assert.ok(!/asOf:\s*Date\.now\(\)|asOf = Date\.now\(\)/.test(read(rel)), `${rel} re-dates cached prices`);
  }
  const updater = read("../src/lib/priceUpdater.ts");
  assert.match(updater, /observedAt, source: "coingecko"/);
  assert.match(updater, /source: "static-fallback", nominal: true, observed: false/);
  const le = read("../src/routes/letsexchange.ts");
  assert.ok(!le.includes("FALLBACK_USD"), "static fallback cross-rates remain");
  assert.ok(!le.includes('["USDT", "USDC"].includes(coinFrom) ? 1'), "nominal peg values caps");
});

test("FE-R08 frontend uses canonical catalog, not retired 410 endpoint", () => {
  const panel = read("../../bsv-dex/src/components/LetsExchangePanel.tsx");
  const hook = read("../../bsv-dex/src/hooks/useLetsExchangeCoins.ts");
  for (const src of [panel, hook]) {
    assert.ok(!src.includes("letsexchange/currencies"), "frontend still depends on 410 endpoint");
    assert.ok(src.includes("simpleswap/currencies"), "canonical catalog not used");
  }
  assert.match(panel, /coin\.assetId/);
  assert.match(hook, /getCoinByAssetId/);
});
