/**
 * letsexchange.ts — LetsExchange.io API proxy
 *
 * Real API endpoints (per https://api-doc.letsexchange.io):
 *   GET  /api/v2/coins                  — full coin list
 *   POST /api/v1/info                   — rate + min/max for a pair
 *   POST /api/v1/transaction            — create exchange order
 *   GET  /api/v1/transaction/{id}       — full transaction details
 *   GET  /api/v1/transaction/{id}/status — status string only
 *
 * Our proxy routes:
 *   GET  /api/letsexchange/currencies   → v2/coins
 *   POST /api/letsexchange/estimate     → v1/info
 *   POST /api/letsexchange/exchange     → v1/transaction
 *   GET  /api/letsexchange/status/:id   → v1/transaction/{id}
 *
 * affiliate_id is extracted from the JWT (data.id field) and included in
 * every request so commissions are tracked automatically.
 */

import { Router, type IRouter } from "express";
import { logger } from "../lib/logger.js";
import { db, pool } from "@workspace/db";
import { marketsTable } from "@workspace/db/schema";
import { eq, and, ne, inArray, sql } from "drizzle-orm";
import {
  leRequest, fetchLEPricesUSD, getCachedLEPrices, fetchLEKeyPricesIfNeeded, AFFILIATE_ID,
  isLetsExchangeConfigured,
  type NormalisedCoin,
} from "../lib/lePriceCache.js";
import { fetchGatePairPricesWithMeta, fetchMarketUsdPrices, getCoinChangeMap } from "../lib/priceUpdater.js";
import { getBestExternalQuote, type ExternalVenue } from "../lib/metaRouter.js";
import { fetchSSCurrencies, quoteFromSSPair } from "../lib/simpleswap.js";
import { getExchangePairCounts } from "../lib/marketPairCounts.js";
import { executeProviderSwapIntent, providerSwapIntentStatus } from "../lib/providerSwapJournal.mjs";
import { providerSwapJournalStore, providerSwapAdapters, quoteProviderForSwap, providerSwapDailyUsdUsed, providerSwapUsdValuation, providerSwapExecutionDecisionWithSchema } from "../lib/providerSwapJournalDb.js";
import { verifyProviderEvmTransfer } from "../lib/providerEvmVerify.js";
import { requireFinancialActionProof } from "../lib/financialActionAuth.js";
import { providerSwapPairClassification } from "../lib/providerSwapExecution.mjs";
import {
  normalizeSimpleSwapCurrency, dedupeCatalogCoins, catalogPairIdentityKey,
  canonicalCatalogAssetId, canonicalContractAddress, pickUsdPrice,
} from "../lib/catalogUsdSync.mjs";

const router: IRouter = Router();


const CACHE_TTL = 30 * 60 * 1000; // 30 min — coins list changes rarely
interface CacheEntry { data: unknown; ts: number }
const cache = new Map<string, CacheEntry>();
function cached(k: string, ttl = CACHE_TTL) {
  const e = cache.get(k);
  return e && Date.now() - e.ts < ttl ? e.data : null;
}
function setCache(k: string, d: unknown) { cache.set(k, { data: d, ts: Date.now() }); }

// Stampede guard — only one in-flight fetch for currencies at a time
let currenciesInflight: Promise<NormalisedCoin[]> | null = null;

// Stale-backup for LE currencies: set on first successful fetch, kept forever.
// Eliminates the "timed out — serving built-in fallback" warning after the
// first load; stale data is served silently while a background refresh runs.
let leCurrenciesBackup: NormalisedCoin[] | null = null;

// Stale-backup for SS pairs: once successfully built, kept forever so pairs
// never vanish from the list if the SS API is temporarily down.
// Only the admin hidden-pairs list can suppress individual symbols.
let ssPairsBackup: Record<string, unknown>[] | null = null;

// Admin-managed set of suppressed pair base symbols (e.g. "SCAM").
// Populated via POST /api/admin/hidden-pairs; cleared via DELETE.
const hiddenPairSymbols = new Set<string>();

// ── coin_metadata logo map ────────────────────────────────────────────────────
// Loaded once per cache-fill cycle; maps UPPER symbol → logo URL.
// Used to enrich LE currencies and SS pairs when the provider returns no logo.
async function loadCoinMetaMap(): Promise<Map<string, string>> {
  try {
    const rows = await pool.query<{ symbol: string; image_url: string }>(
      `SELECT symbol, image_url FROM coin_metadata WHERE image_url IS NOT NULL AND image_url != ''`,
    );
    const m = new Map<string, string>();
    for (const r of rows.rows) m.set(r.symbol.toUpperCase(), r.image_url);
    return m;
  } catch {
    return new Map();
  }
}

/** Clear LE currencies + SS pairs caches so the next request re-builds with fresh logos. */
export function clearSwapCaches(): void {
  cache.delete("currencies");
  cache.delete("ss_pairs_v3");
  cache.delete("ss_currencies_v2");
  leCurrenciesBackup = null;
  ssPairsBackup      = null;
  logger.info("swap caches cleared (LE currencies + SS pairs)");
}

async function fetchAndCacheCurrencies(): Promise<NormalisedCoin[]> {
  return []; // LetsExchange closed 2026-10-01; no catalog to fetch.
}

/** Pre-warm the currencies cache at server startup. */
export async function warmCurrenciesCache(): Promise<void> {
  // No-op: LetsExchange closed; SimpleSwap catalog is fetched on demand.
}

/** Non-blocking read of the LE currencies cache. Returns built-in fallback if not yet loaded. */
export function getCachedLECurrencies(): NormalisedCoin[] {
  return []; // LetsExchange closed; never present its stale catalog.
}

// ── Coin normalisation ─────────────────────────────────────────────────────────

function normaliseV2Coins(raw: unknown[]): NormalisedCoin[] {
  const result: NormalisedCoin[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const c = item as Record<string, unknown>;
    const symbol = ((c.code ?? c.ticker ?? c.symbol ?? "") as string).toUpperCase();
    if (!symbol) continue;
    const name      = (c.name ?? symbol) as string;
    const image     = (c.icon ?? c.image ?? null) as string|null;
    const minAmount = (c.min_amount ?? null) as string|null;
    const maxAmount = (c.max_amount ?? null) as string|null;
    const networks  = Array.isArray(c.networks) ? c.networks as Record<string,unknown>[] : [];
    const pushCoin = (net: Record<string, unknown> | null) => {
      const netCode = net ? ((net.code ?? "") as string) : "";
      const contractRaw = net?.contract_address ?? net?.contractAddress ?? net?.token_address
        ?? c.contract_address ?? c.contractAddress ?? c.token_address ?? c.address;
      const contractAddress = canonicalContractAddress(netCode || null,
        typeof contractRaw === "string" ? contractRaw : null);
      // CT-10: identity is chain + provider ticker + contract, never symbol.
      const assetId = canonicalCatalogAssetId({
        source: "letsexchange-legacy", network: netCode || symbol,
        providerTicker: symbol.toLowerCase(), contractAddress,
      });
      if (seen.has(assetId)) return;
      seen.add(assetId);
      result.push({
        assetId, providerTicker: symbol.toLowerCase(), contractAddress,
        identityStatus: contractAddress ? "provider_contract_unverified" : "provider_ticker_unverified",
        settlementVerified: false,
        symbol, name,
        network:     netCode || null,
        networkName: net ? ((net.name ?? null) as string|null) : null,
        image:       net ? ((net.icon ?? image) as string|null) : image,
        hasExtraId:  net ? !!(net.has_extra_id ?? net.has_extra) : false,
        minAmount, maxAmount,
      });
    };
    if (!networks.length) pushCoin(null);
    else for (const net of networks) pushCoin(net);
  }
  return result;
}

// ── GET /api/letsexchange/currencies ─────────────────────────────────────────
// Returns the full LE coin list (1 000+ entries with network variants).
// On cold cache AND with an API key configured, waits up to 5 s for the live
// data so the first response after a restart carries the full list instead of
// the 331-coin built-in fallback.
//
// Both the underlying fetch and the timed Promise.race are deduplicated so that
// N concurrent cold-cache requests produce exactly one API call and one timeout
// timer instead of N separate timers all firing simultaneously.
let _timedCurrencyRace: Promise<NormalisedCoin[]> | null = null;

router.get("/letsexchange/currencies", (_req, res) => {
  // LetsExchange ceased operations 2026-10-01: never serve its stale catalog.
  res.status(410).json({ code: "PROVIDER_VENUE_CLOSED",
    error: "LetsExchange is closed. Use /api/simpleswap/currencies.",
    replacement: "/api/simpleswap/currencies" });
});

// ── GET /api/letsexchange/usd-prices — coin→USD price map from LE cache ──────
// Returns { ETH: 2500, BTC: 95000, ... } from the shared LE price cache.
// Always responds immediately — never blocks on a live LE API call.
// A background refresh is kicked off when the cache is cold so the next
// request (after ~8-10 s) will get fresh data.
router.get("/letsexchange/usd-prices", async (req, res) => {
  const prices = await fetchMarketUsdPrices().catch(() => ({}));
  // CT-11: cached entries keep observedAt/source/nominal. Bare map (legacy
  // shape) carries only fresh observed prices; ?meta=1 exposes provenance
  // incl. stale-labelled entries. Nominal pegs are never served as market.
  const meta: Record<string, unknown> = {};
  const bare: Record<string, number> = {};
  for (const sym of Object.keys(prices)) {
    const hit = pickUsdPrice(sym, [{ source: "gate/coingecko", prices }],
      { allowNominal: false, allowStale: true });
    if (!hit) continue;
    meta[sym] = hit;
    if (!hit.stale && hit.observed) bare[sym] = hit.price;
  }
  if (req.query.meta === "1" || req.query.meta === "true") {
    res.json({ prices: meta });
    return;
  }
  res.json(bare);
});

// ── GET /api/letsexchange/pairs ───────────────────────────────────────────────
// Returns all LE coins expressed as OrahDEX-compatible market objects.
// Each coin gets a virtual pair against every LE_QUOTES entry, so the full
// list is available to any consumer (pair selector, market feed, etc.)
// without the client having to rebuild it from the coin list.
//
// Query params:
//   quote   (string, default "BSV")   — filter to a single quote asset
//   all     (boolean, default false)  — return all quotes, not just BSV
//
// Response shape per item:
//   symbol, baseAsset, quoteAsset, network, networkName,
//   image, hasExtraId, minAmount, maxAmount,
//   lastPrice (0), priceChangePercent24h (0), volume (0),
//   type ("letsexchange"), leSource (true)

// 22 quotes = every QUOTE_TAB currency (all of which the DB already carries).
// With 3 336 LE coins in the DB this yields ≈ 44 940 pairs — above the 44K target.
// fetchLEPairsFromDB() filters to exactly these quotes so the DB query stays lean.
const LE_PAIR_QUOTES = [
  // High-count (3 336 pairs each from DB all-to-all)
  "BSV", "BTC", "ETH", "USDT", "USDC", "BNB",
  // Mid-count (3 315 — self-skip for coins that ARE these quotes)
  "SOL", "XRP", "TRX", "DOGE",
  // Lower-count from DB; live API fills gaps to ~972 per quote
  "LTC", "BCH", "AVAX", "MATIC",
  // QUOTE_TAB currencies with ~198–199 DB rows each (live API tops up to 972)
  "ARB", "OP", "FTM", "CRO", "MNT", "ZK", "SCR", "LINEA",
];
const PAIRS_CACHE_TTL = 10 * 60 * 1000; // 10 min
const MIN_DB_SEEDED_PAIR_COUNT = 100;
const COUNT_CACHE_MAX_AGE_SECONDS = 30;

function buildPairs(coins: NormalisedCoin[]) {
  const changeMap = getCoinChangeMap();
  const pairs: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const coin of coins) {
    for (const q of LE_PAIR_QUOTES) {
      if (coin.symbol === q) continue;
      const key = catalogPairIdentityKey({ ...coin, quoteAsset: q });
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({
        symbol:                `${coin.symbol}/${q}`,
        baseAssetId:           coin.assetId ?? null,
        providerTicker:        coin.providerTicker ?? null,
        contractAddress:       coin.contractAddress ?? null,
        identityStatus:        coin.identityStatus ?? "provider_ticker_unverified",
        settlementVerified:    false,
        baseAsset:             coin.symbol,
        quoteAsset:            q,
        network:               coin.network,
        networkName:           coin.networkName,
        image:                 coin.image,
        hasExtraId:            coin.hasExtraId,
        minAmount:             coin.minAmount,
        maxAmount:             coin.maxAmount,
        lastPrice:             0,
        priceChangePercent24h: changeMap[coin.symbol] ?? 0,
        volume:                0,
        type:                  "letsexchange",
        leSource:              true,
      });
    }
  }
  return pairs;
}

// Helper: fetch stable LE pairs from the markets DB table.
// Returns pairs in the same shape as buildPairs() so they're drop-in compatible.
// Only used when the DB is seeded (>= 100 LE rows) — falls back to live LE otherwise.
async function fetchLEPairsFromDB(): Promise<Record<string, unknown>[]> {
  // Filter to LE_PAIR_QUOTES so we only load the ~44K relevant rows instead of 319K+
  const rows = await db
    .select({
      symbol:                marketsTable.symbol,
      baseAsset:             marketsTable.baseAsset,
      quoteAsset:            marketsTable.quoteAsset,
      lastPrice:             marketsTable.lastPrice,
      priceChangePercent24h: marketsTable.priceChangePercent24h,
      volume:                marketsTable.volume24h,
    })
    .from(marketsTable)
    .where(and(
      eq(marketsTable.type, "letsexchange"),
      eq(marketsTable.enabled, true),
      inArray(marketsTable.quoteAsset, LE_PAIR_QUOTES),
    ));

  const changeMap = getCoinChangeMap();
  return rows.map(r => ({
    symbol:                r.symbol,
    // DB rows carry no chain/contract identity: label, never invent one.
    baseAssetId:           null,
    contractAddress:       null,
    identityStatus:        "legacy_symbol_only",
    settlementVerified:    false,
    baseAsset:             r.baseAsset,
    quoteAsset:            r.quoteAsset,
    network:               null,
    networkName:           null,
    image:                 null,
    hasExtraId:            false,
    minAmount:             null,
    maxAmount:             null,
    lastPrice:             parseFloat(String(r.lastPrice)) || 0,
    priceChangePercent24h: parseFloat(String(r.priceChangePercent24h)) || (changeMap[r.baseAsset] ?? 0),
    volume:                parseFloat(String(r.volume)) || 0,
    type:                  "letsexchange",
    leSource:              true,
  }));
}

// Helper: fetch OrahDEX native spot markets from the DB
async function fetchNativeMarkets(): Promise<Record<string, unknown>[]> {
  const rows = await db.select({
    symbol:               marketsTable.symbol,
    baseAsset:            marketsTable.baseAsset,
    quoteAsset:           marketsTable.quoteAsset,
    lastPrice:            marketsTable.lastPrice,
    priceChangePercent24h: marketsTable.priceChangePercent24h,
    volume:               marketsTable.volume24h,
    type:                 marketsTable.type,
  }).from(marketsTable).where(eq(marketsTable.type, "spot")); // DB-side filter — never loads LE rows

  return rows
    .map(r => ({
      symbol:               r.symbol,
      baseAssetId:          null,
      contractAddress:      null,
      identityStatus:       "native_symbol_only",
      settlementVerified:   false,
      baseAsset:            r.baseAsset,
      quoteAsset:           r.quoteAsset,
      lastPrice:            parseFloat(String(r.lastPrice)) || 0,
      priceChangePercent24h: parseFloat(String(r.priceChangePercent24h)) || 0,
      volume:               parseFloat(String(r.volume)) || 0,
      type:                 "spot",
      leSource:             false,
      orahSource:           true,
    }));
}

router.get("/letsexchange/pairs", async (req, res) => {
  const filterQuote = typeof req.query.quote === "string" ? req.query.quote.toUpperCase() : null;
  const returnAll   = req.query.all === "true" || req.query.all === "1";

  const cacheKey = "le_pairs_all";
  let cachedResult = cached(cacheKey) as Record<string, unknown>[] | null;

  if (!cachedResult) {
    // ── Merge DB catalog + live API for maximum pair coverage ──────────────
    // DB:      36 000+ all-to-all pairs (191 coins × 190 quotes) — real prices
    // Live API: ~14 000 pairs (972 unique coins × 14 quotes)     — newer coins
    // Built-in: ~190 well-known coins × 22 quotes                — always available
    // Combined: ~47 000 unique pairs after deduplication
    //
    // Priority order (lower layer is applied first, higher layers override):
    //   0. built-in catalog  (ultimate fallback — always present)
    //   1. live API buildPairs  (base layer — newer coins, lastPrice=0)
    //   2. DB pairs             (override — real prices, wide all-to-all catalog)
    //   3. native spot pairs    (override — most accurate prices from the DEX)
    const mergeMap = new Map<string, Record<string, unknown>>();

    // Layer 0 (pre-seed): built-in catalog ensures we never serve an empty list
    // even when the LE API key is missing or the API is temporarily unreachable.
    // LetsExchange layers removed (closed): DB + native pairs only below.

    // Layer 2: DB all-to-all pairs — only update price fields; keep live API metadata
    // (network, networkName, image, hasExtraId, minAmount, maxAmount) from Layer 1.
    // XRP/TON/XMR etc. need correct hasExtraId to show memo/tag fields in the UI.
    try {
      const dbPairs = await fetchLEPairsFromDB();
      dbPairs.forEach(p => {
        // CT-10: merge by canonical pair identity, never display symbol.
        const key = catalogPairIdentityKey(p);
        const existing = mergeMap.get(key);
        if (existing) {
          mergeMap.set(key, {
            ...existing,
            lastPrice:             (p.lastPrice as number) > 0 ? p.lastPrice : existing.lastPrice,
            priceChangePercent24h: p.priceChangePercent24h != null ? p.priceChangePercent24h : existing.priceChangePercent24h,
            volume:                p.volume != null ? p.volume : existing.volume,
          });
        } else {
          mergeMap.set(key, p);
        }
      });
      logger.debug({ db: dbPairs.length, total: mergeMap.size }, "letsexchange /pairs: DB layer merged (price-only)");
    } catch (err: any) {
      logger.warn({ err }, "letsexchange /pairs: DB layer failed (non-fatal)");
    }

    cachedResult = Array.from(mergeMap.values());
    if (cachedResult.length > 0) {
      cache.set(cacheKey, { data: cachedResult, ts: Date.now() - (CACHE_TTL - PAIRS_CACHE_TTL) });
      logger.info({ total: cachedResult.length }, "letsexchange /pairs: merged catalog cached");
    }
  }

  const lePairs: Record<string, unknown>[] = cachedResult ?? [];

  // Layer 3: OrahDEX native spot pairs (most accurate prices — override LE)
  let nativePairs: Record<string, unknown>[] = [];
  try {
    const cacheHit = cached("native_markets") as Record<string, unknown>[] | null;
    if (cacheHit) {
      nativePairs = cacheHit;
    } else {
      nativePairs = await fetchNativeMarkets();
      setCache("native_markets", nativePairs);
    }
  } catch (err: any) {
    logger.warn({ err }, "letsexchange /pairs: could not fetch native markets (non-fatal)");
  }

  // CT-10: dedup by canonical pair identity. Native symbol-only rows may
  // replace legacy symbol-only rows, never distinct chain/contract assets.
  const byIdentity = new Map<string, Record<string, unknown>>();
  lePairs.forEach(p => { byIdentity.set(catalogPairIdentityKey(p), p); });
  nativePairs.forEach(p => { byIdentity.set(catalogPairIdentityKey(p), p); });

  // ── Cross-rate enrichment (CT-11) ─────────────────────────────────────
  // Observed symbol-keyed references only, with their original
  // observedAt/source preserved. No static fallback table, no stablecoin
  // peg pinned as a market price, no closed-venue cached rates: pairs
  // without an observed reference keep lastPrice 0 / priceReference null.
  const livePrices = await fetchMarketUsdPrices().catch(() => ({}));
  const usdRefOf = (sym: string) => pickUsdPrice(sym,
    [{ source: "gate/coingecko", prices: livePrices }],
    { allowNominal: false, allowStale: true });
  const direct = await fetchGatePairPricesWithMeta()
    .catch(() => ({ prices: {} as Record<string, number>, observedAt: null, source: "gate" }));

  const allPairs = Array.from(byIdentity.values()).map(p => {
    if ((p.lastPrice as number) > 0) return p;
    const pairSymbol = `${p.baseAsset}/${p.quoteAsset}`.toUpperCase();
    const directPrice = direct.prices[pairSymbol];
    if (directPrice && directPrice > 0) {
      const ageMs = direct.observedAt ? Math.max(0, Date.now() - direct.observedAt) : null;
      return { ...p, lastPrice: directPrice, priceReference: {
        source: direct.source, observedAt: direct.observedAt, ageMs,
        stale: ageMs === null || ageMs > 2 * 60 * 60 * 1000,
        nominal: false, observed: true, symbolKeyed: true, settlementEvidence: false,
      } };
    }
    const baseRef = usdRefOf(String(p.baseAsset ?? ""));
    const quoteRef = usdRefOf(String(p.quoteAsset ?? ""));
    if (!baseRef || !quoteRef) return { ...p, priceReference: null };
    return { ...p, lastPrice: baseRef.price / quoteRef.price, priceReference: {
      source: baseRef.source, quoteSource: quoteRef.source,
      observedAt: Math.min(baseRef.observedAt ?? Infinity, quoteRef.observedAt ?? Infinity) === Infinity
        ? null : Math.min(baseRef.observedAt ?? Infinity, quoteRef.observedAt ?? Infinity),
      ageMs: Math.max(baseRef.ageMs ?? 0, quoteRef.ageMs ?? 0),
      stale: baseRef.stale || quoteRef.stale,
      nominal: false, observed: true, symbolKeyed: true, settlementEvidence: false,
    } };
  });

  let result = allPairs;
  if (!returnAll && filterQuote) {
    result = allPairs.filter(p => p.quoteAsset === filterQuote);
  } else if (!returnAll) {
    // Default: BSV quote
    result = allPairs.filter(p => p.quoteAsset === "BSV");
  }

  res.set("Cache-Control", "public, max-age=60");
  res.json(result);
});

// ── GET /api/simpleswap/currencies ────────────────────────────────────────────
// Keeps every provider ticker/network variant so picker selections can route
// back to the exact SimpleSwap asset rather than guessing from a display symbol.
router.get("/simpleswap/currencies", async (_req, res) => {
  const cacheKey = "ss_currencies_v2";
  let items = cached(cacheKey, 5 * 60 * 1000) as Record<string, unknown>[] | null;
  if (!items) {
    const currencies = await fetchSSCurrencies();
    // CT-10: canonical catalog identity (provider ticker + network +
    // contract); same-symbol distinct assets are all preserved, and
    // conflicting duplicates are quarantined by dedupeCatalogCoins.
    const normalized = currencies
      .map(c => normalizeSimpleSwapCurrency(c))
      .filter((c): c is NonNullable<typeof c> => Boolean(c?.symbol));
    const { coins } = dedupeCatalogCoins(normalized);
    items = coins.map(c => ({
      assetId: c.assetId,
      symbol: c.symbol,
      name: c.name,
      network: c.network,
      networkName: c.network_name,
      image: c.image,
      hasExtraId: c.has_extra_id,
      minAmount: null,
      maxAmount: null,
      provider: "simpleswap",
      providerTicker: c.providerTicker,
      contractAddress: c.contractAddress,
      identityStatus: c.identityStatus,
      settlementVerified: false,
    }));
    if (items.length > 0) setCache(cacheKey, items);
  }
  if (!items.length) {
    res.status(503).json({ error: "SimpleSwap currencies unavailable" });
    return;
  }
  res.set("Cache-Control", "public, max-age=60");
  res.json(items);
});

// ── GET /api/simpleswap/pairs ─────────────────────────────────────────────────
// Returns all SimpleSwap coins expressed as OrahDEX pair objects using the same
// quote currencies as the LE pairs endpoint.  Deduplication against LE happens
// on the frontend (LE wins when both sources carry the same base symbol).
router.get("/simpleswap/pairs", async (req, res) => {
  const filterQuote = typeof req.query.quote === "string" ? req.query.quote.toUpperCase() : null;
  const returnAll   = req.query.all === "true" || req.query.all === "1";

  const SS_PAIRS_TTL = 5 * 60 * 1000;
  const cacheKey = "ss_pairs_v3";
  let builtPairs = cached(cacheKey, SS_PAIRS_TTL) as Record<string, unknown>[] | null;

  if (!builtPairs) {
    // CT-10: pair identity is base assetId (chain+contract) + quote.
    // DB rows are symbol-only price references: they enrich canonical
    // entries by symbol/quote (labelled symbolKeyed) and remain as
    // legacy_symbol_only entries only when no canonical coin covers them.
    const mergeMap = new Map<string, Record<string, unknown>>();
    const dbPriceBySymbolPair = new Map<string, Record<string, unknown>>();

    try {
      const dbRows = await db.select({
        symbol:                marketsTable.symbol,
        baseAsset:             marketsTable.baseAsset,
        quoteAsset:            marketsTable.quoteAsset,
        lastPrice:             marketsTable.lastPrice,
        priceChangePercent24h: marketsTable.priceChangePercent24h,
      }).from(marketsTable).where(
        and(eq(marketsTable.type, "simpleswap"), eq(marketsTable.enabled, true)),
      );
      const changeMap = getCoinChangeMap();
      for (const r of dbRows) {
        const row = {
          symbol: r.symbol, baseAsset: r.baseAsset, quoteAsset: r.quoteAsset,
          baseAssetId: null, contractAddress: null,
          identityStatus: "legacy_symbol_only", settlementVerified: false,
          network: null, networkName: null, image: null, hasExtraId: false,
          minAmount: null, maxAmount: null,
          lastPrice:             parseFloat(String(r.lastPrice)) || 0,
          priceChangePercent24h: parseFloat(String(r.priceChangePercent24h)) || (changeMap[r.baseAsset] ?? 0),
          volume: 0, type: "simpleswap", ssSource: true, leSource: false,
        };
        dbPriceBySymbolPair.set(`${r.baseAsset}/${r.quoteAsset}`, row);
        mergeMap.set(catalogPairIdentityKey(row), row);
      }
      logger.debug({ rows: dbRows.length }, "simpleswap /pairs: DB layer loaded");
    } catch (err: any) {
      logger.warn({ err }, "simpleswap /pairs: DB layer failed (non-fatal)");
    }

    const currencies = await fetchSSCurrencies();
    if (currencies.length > 0) {
      const normalized = currencies
        .map(c => normalizeSimpleSwapCurrency(c))
        .filter((c): c is NonNullable<typeof c> => Boolean(c?.symbol));
      // Distinct assetIds sharing a symbol all survive; conflicts quarantine.
      const { coins: uniqueCoins } = dedupeCatalogCoins(normalized);
      const coveredSymbolPairs = new Set<string>();
      for (const coin of uniqueCoins) {
        for (const q of LE_PAIR_QUOTES) {
          if (coin.symbol === q) continue;
          const sym = `${coin.symbol}/${q}`;
          coveredSymbolPairs.add(sym);
          const dbRef = dbPriceBySymbolPair.get(sym);
          const pair = {
            symbol: sym, baseAsset: coin.symbol, quoteAsset: q,
            baseAssetId: coin.assetId,
            providerTicker: coin.providerTicker,
            contractAddress: coin.contractAddress,
            identityStatus: coin.identityStatus,
            settlementVerified: false,
            network: coin.network, networkName: coin.network_name,
            image: coin.image, hasExtraId: coin.has_extra_id,
            minAmount: null, maxAmount: null,
            // Symbol-keyed DB price is a display reference for this asset,
            // not identity evidence; labelled as such.
            lastPrice:             (dbRef?.lastPrice as number) || 0,
            priceChangePercent24h: (dbRef?.priceChangePercent24h as number) || 0,
            priceReference: dbRef && (dbRef.lastPrice as number) > 0
              ? { source: "markets-db", symbolKeyed: true, settlementEvidence: false } : null,
            volume: 0, type: "simpleswap", ssSource: true, leSource: false,
          };
          mergeMap.set(catalogPairIdentityKey(pair), pair);
        }
      }
      // Drop legacy symbol-only rows now covered by canonical asset(s):
      // keeping them would present an unidentified duplicate as an asset.
      for (const [key, row] of [...mergeMap.entries()]) {
        if (row.baseAssetId == null && coveredSymbolPairs.has(row.symbol as string)) {
          mergeMap.delete(key);
        }
      }
      logger.debug({ coins: uniqueCoins.length }, "simpleswap /pairs: live API layer merged");
    }

    builtPairs = Array.from(mergeMap.values());
    if (builtPairs.length > 0) {
      const metaMap = await loadCoinMetaMap();
      builtPairs = builtPairs.map(p => ({
        ...p,
        image: (p as any).image || metaMap.get(String((p as any).baseAsset ?? "").toUpperCase()) || null,
      }));
      setCache(cacheKey, builtPairs);
      ssPairsBackup = builtPairs;
    }
    logger.info({ total: builtPairs.length }, "simpleswap /pairs: built");
  }

  const source = (builtPairs && builtPairs.length > 0) ? builtPairs : ssPairsBackup;
  if (!source) {
    res.status(503).json({ error: "SimpleSwap currencies unavailable" });
    return;
  }

  const visible = hiddenPairSymbols.size > 0
    ? source.filter((p: Record<string, unknown>) => !hiddenPairSymbols.has(String(p.baseAsset ?? "")))
    : source;

  let result = visible;
  if (!returnAll && filterQuote) {
    result = visible.filter((p: Record<string, unknown>) => p.quoteAsset === filterQuote);
  } else if (!returnAll) {
    result = visible.filter((p: Record<string, unknown>) => p.quoteAsset === "BSV");
  }

  res.set("Cache-Control", "public, max-age=300");
  res.json(result);
});

// ── Admin: hidden pairs management ───────────────────────────────────────────
// POST /api/admin/hidden-pairs        { symbol: "SCAM" }  → hides the pair
// DELETE /api/admin/hidden-pairs/:sym                    → unhides the pair
// GET  /api/admin/hidden-pairs                           → list hidden symbols
router.get("/admin/hidden-pairs", (_req, res) => {
  res.json({ hidden: Array.from(hiddenPairSymbols) });
});

router.post("/admin/hidden-pairs", (req, res) => {
  const sym = typeof req.body?.symbol === "string" ? req.body.symbol.trim().toUpperCase() : null;
  if (!sym) { res.status(400).json({ error: "symbol required" }); return; }
  hiddenPairSymbols.add(sym);
  // Invalidate SS cache so next request rebuilds without hidden coin
  cache.delete("ss_pairs_v3");
  cache.delete("ss_currencies_v2");
  logger.info({ sym }, "admin: pair hidden");
  res.json({ hidden: sym, total: hiddenPairSymbols.size });
});

router.delete("/admin/hidden-pairs/:sym", (req, res) => {
  const sym = req.params.sym?.toUpperCase() ?? "";
  hiddenPairSymbols.delete(sym);
  cache.delete("ss_pairs_v3");
  cache.delete("ss_currencies_v2");
  logger.info({ sym }, "admin: pair unhidden");
  res.json({ unhidden: sym, total: hiddenPairSymbols.size });
});

// ── GET /api/letsexchange/pairs/count ─────────────────────────────────────────
// Lightweight count endpoint so clients can show total pair counts without
// transferring the full pairs payload.
router.get("/letsexchange/pairs/count", async (req, res) => {
  const filterQuote = typeof req.query.quote === "string" ? req.query.quote.toUpperCase() : null;
  const returnAll   = req.query.all === "true" || req.query.all === "1";

  // `all=true` returns native exchange-market counts shared with the admin
  // dashboard. External converter combinations are not exchange markets.
  if (returnAll && !filterQuote) {
    try {
      const counts = await getExchangePairCounts();
      res.set("Cache-Control", `public, max-age=${COUNT_CACHE_MAX_AGE_SECONDS}`);
      res.json({
        count: counts.active,
        activeExchangePairs: counts.active,
        totalExchangePairs: counts.total,
      });
      return;
    } catch (err) {
      logger.warn({ err }, "letsexchange pair count unavailable");
      res.status(503).json({ error: "Exchange market counts are temporarily unavailable" });
      return;
    }
  }

  // Guard: fast-path above may have partially committed headers (e.g. res.set()
  // succeeded but res.json() threw because the socket closed mid-write).
  // If headers are already sent, do not attempt another response.
  if (res.headersSent) return;

  try {
    const cacheKey = "le_pairs_all";
    let lePairs = cached(cacheKey) as Record<string, unknown>[] | null;

    if (!lePairs) {
      // Mirrors /pairs: Layer 0 (built-in) + Layer 1 (live API) + Layer 2 (DB)
      const mergeMap = new Map<string, Record<string, unknown>>();
      // Layer 0: built-in catalog ensures a non-zero count even without API key / DB
      // LetsExchange layers removed (closed): DB pairs only below.
      try {
        const dbPairs = await fetchLEPairsFromDB();
        dbPairs.forEach(p => {
          const existing = mergeMap.get(p.symbol as string);
          if (existing) {
            mergeMap.set(p.symbol as string, {
              ...existing,
              lastPrice:             (p.lastPrice as number) > 0 ? p.lastPrice : existing.lastPrice,
              priceChangePercent24h: p.priceChangePercent24h != null ? p.priceChangePercent24h : existing.priceChangePercent24h,
              volume:                p.volume != null ? p.volume : existing.volume,
            });
          } else {
            mergeMap.set(p.symbol as string, p);
          }
        });
      } catch { /* non-fatal */ }
      lePairs = Array.from(mergeMap.values());
      if (lePairs.length > 0) cache.set(cacheKey, { data: lePairs, ts: Date.now() });
    }

    let nativePairs: Record<string, unknown>[] = [];
    try {
      const cacheHit = cached("native_markets") as Record<string, unknown>[] | null;
      if (cacheHit) nativePairs = cacheHit;
      else {
        nativePairs = await fetchNativeMarkets();
        setCache("native_markets", nativePairs);
      }
    } catch {
      nativePairs = [];
    }

    const byIdentity = new Map<string, Record<string, unknown>>();
    lePairs.forEach(p => { byIdentity.set(catalogPairIdentityKey(p), p); });
    nativePairs.forEach(p => { byIdentity.set(catalogPairIdentityKey(p), p); });

    const allPairs = Array.from(byIdentity.values());
    let filtered = allPairs;
    if (!returnAll && filterQuote) {
      filtered = allPairs.filter(p => p.quoteAsset === filterQuote);
    } else if (!returnAll) {
      filtered = allPairs.filter(p => p.quoteAsset === "BSV");
    }

    res.set("Cache-Control", `public, max-age=${COUNT_CACHE_MAX_AGE_SECONDS}`);
    res.json({ count: filtered.length });
  } catch (err: any) {
    logger.warn({ err }, "letsexchange /pairs/count failed");
    if (!res.headersSent) res.json({ count: 0 });
  }
});

// ── POST /api/letsexchange/estimate ──────────────────────────────────────────
// Hybrid: queries ALL configured venues (LetsExchange, ChangeNOW, StealthEX,
// SimpleSwap) in parallel and returns the best rate.  Response includes
// best_venue so the frontend can route exchange creation to the winner.
// ── Estimate result cache ─────────────────────────────────────────────────────
// Each call fires 5 parallel HTTP requests to external venues.  Multiple users
// polling every 45 s for the same pair would cause unbounded connection growth.
// Cache results for 60 s so concurrent sessions share one outbound request set.
const ESTIMATE_CACHE_TTL_MS = 60_000;
interface EstimateCacheEntry { body: unknown; expiresAt: number }
const estimateCache = new Map<string, EstimateCacheEntry>();
function estimateCacheKey(
  from: string,
  to: string,
  networkFrom: string,
  networkTo: string,
  providerTickerFrom: string,
  providerTickerTo: string,
  amt: number,
  forceVenue: string | null,
): string {
  // Bucket amount to 2 significant figures to improve hit rate without losing precision.
  const mag  = amt > 0 ? Math.pow(10, Math.floor(Math.log10(amt)) - 1) : 1;
  const buck = Math.round(amt / mag) * mag;
  return [
    from, to, networkFrom, networkTo, providerTickerFrom, providerTickerTo,
    buck, forceVenue ?? "",
  ].join(":");
}
// Lazy expiry — purge stale entries periodically to prevent unbounded map growth.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of estimateCache) if (now > v.expiresAt) estimateCache.delete(k);
}, 5 * 60_000).unref();

router.post("/letsexchange/estimate", async (req, res) => {
  const body = req.body ?? {};
  const normalizeUpper = (v: unknown): string =>
    typeof v === "string" ? v.trim().toUpperCase() : "";

  const fromRaw = body.from ?? body.coin_from;
  const toRaw = body.to ?? body.coin_to;
  const from = normalizeUpper(fromRaw);
  const to = normalizeUpper(toRaw);
  const network_from = normalizeUpper(body.network_from);
  const network_to = normalizeUpper(body.network_to);
  const providerTickerFrom = normalizeUpper(body.provider_ticker_from);
  const providerTickerTo = normalizeUpper(body.provider_ticker_to);
  const amount = body.amount ?? body.deposit_amount;
  const isFloat = body.float;

  const missingRequired =
    !from || !to || !network_from || !network_to || amount === null || amount === undefined;
  if (missingRequired) {
    res.status(400).json({ error: "from, to, network_from, network_to, and amount are required" }); return;
  }
  const amt = parseFloat(String(amount));
  if (!isFinite(amt) || amt <= 0) { res.status(400).json({ error: "amount must be positive" }); return; }

  // ── Cache lookup (skip for force_venue calls — those are explicit comparisons) ──
  const forceVenueRaw = typeof body.force_venue === "string" ? body.force_venue as ExternalVenue : null;
  if (!forceVenueRaw) {
    const cacheKey = estimateCacheKey(
      from, to, network_from, network_to, providerTickerFrom, providerTickerTo, amt, null,
    );
    const cached = estimateCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      res.setHeader("X-Cache", "HIT");
      res.json(cached.body);
      return;
    }
  }

  if (forceVenueRaw === "letsexchange") {
    res.status(410).json({ code: "PROVIDER_VENUE_CLOSED", error: "LetsExchange is closed; no quote available." });
    return;
  }
  try {
    const marketPrices = await fetchMarketUsdPrices().catch(() => ({} as Record<string, { usd: number }>));
    // CT-11: preserve cached observedAt/source; nominal peg only as a
    // labelled stale scoring reference, never a fresh observation.
    const inRef  = pickUsdPrice(from, [{ source: "gate/coingecko", prices: marketPrices }]);
    const outRef = pickUsdPrice(to, [{ source: "gate/coingecko", prices: marketPrices }]);
    const inUsd  = inRef?.price ?? 0;
    const outUsd = outRef?.price ?? 0;
    if (!(inUsd > 0) || !(outUsd > 0)) {
      res.status(503).json({ error: "Verified USD reference prices are unavailable" }); return;
    }

    // When force_venue is provided, pin to that single provider only
    const ALL_VENUES: ExternalVenue[] = ["letsexchange", "simpleswap", "changenow", "stealthex", "changelly", "swapzone", "lifi", "openocean"];
    const routePrefs = {
      networkFrom: network_from,
      networkTo: network_to,
      ...(forceVenueRaw ? {
        preferredVenues: [forceVenueRaw],
        blacklistVenues: ALL_VENUES.filter(v => v !== forceVenueRaw),
      } : {}),
    };

    // A SimpleSwap catalog selection carries the exact provider ticker. Keep
    // that identity through quoting instead of remapping from a canonical symbol.
    if (forceVenueRaw === "simpleswap") {
      const providerTickerFrom = typeof body.provider_ticker_from === "string" ? body.provider_ticker_from : undefined;
      const providerTickerTo = typeof body.provider_ticker_to === "string" ? body.provider_ticker_to : undefined;
      if (!providerTickerFrom?.trim() || !providerTickerTo?.trim()) {
        res.status(400).json({ error: "Exact SimpleSwap provider tickers are required for this estimate." });
        return;
      }
      const ss = await quoteFromSSPair(from, to, amt, { from: providerTickerFrom, to: providerTickerTo });
      if (!ss) {
        res.status(503).json({ error: `SimpleSwap has no live rate for ${from}→${to}` });
        return;
      }
      if (ss.minAmount != null && amt < ss.minAmount) {
        res.status(422).json({
          error: "below_minimum",
          min_amount: String(ss.minAmount),
          pair_supported: true,
        });
        return;
      }
      if (ss.maxAmount != null && amt > ss.maxAmount) {
        res.status(422).json({ error: "above_maximum", max_amount: String(ss.maxAmount), pair_supported: true });
        return;
      }
      const rate = ss.estimatedAmount / amt;
      res.json({
        amount: String(ss.estimatedAmount),
        rate: String(rate),
        min_amount: ss.minAmount != null ? String(ss.minAmount) : "",
        max_amount: ss.maxAmount != null ? String(ss.maxAmount) : "",
        rate_id: null,
        rate_id_expired_at: null,
        withdrawal_fee: "0",
        best_venue: typeof body.venue === "string" ? body.venue.toLowerCase() : "simpleswap",
        executionStatus: "quote_only",
        canExecute: false,
        network_from,
        network_to,
        networkVerified: false,
        venue_status: [{ venue: typeof body.venue === "string" ? body.venue.toLowerCase() : "simpleswap", hasQuote: true }],
        venue_quotes: [{
          venue: typeof body.venue === "string" ? body.venue.toLowerCase() : "simpleswap",
          rate: String(rate),
          output: String(ss.estimatedAmount),
          minAmount: ss.minAmount != null ? String(ss.minAmount) : null,
          maxAmount: ss.maxAmount != null ? String(ss.maxAmount) : null,
          canExecute: false,
        }],
      });
      return;
    }

    const { best, all, errors, lowestMin } = await getBestExternalQuote(from, to, amt, inUsd, outUsd, routePrefs);
    if (!best) {
      const errDetails = Object.entries(errors)
        .filter(([, v]) => v !== null)
        .map(([k, v]) => `${k}: ${v}`)
        .join("; ");
      // If lowestMin is set, the pair IS supported — the user just needs to send more.
      // Return 422 with min_amount so the frontend can show a helpful prompt.
      if (lowestMin != null && lowestMin > 0) {
        res.status(422).json({
          error:          "below_minimum",
          min_amount:     String(lowestMin),
          pair_supported: true,
          detail:         errDetails,
        });
        return;
      }
      // No stale/cached rate fallback: a dead venue must read unavailable.
      res.status(503).json({ error: `No rate available for ${from}→${to}`, detail: errDetails }); return;
    }

    const rate_id: string | null = null;
    const rate_id_expired_at: string | null = null;

    const estimatedOutput = best.expectedOutput;
    const rate = amt > 0 ? estimatedOutput / amt : 0;

    // Use the winning venue's minAmount; fall back to lowestMin across all venues
    // so the UI always shows a real minimum (never "0" or blank).
    const resolvedMin = best.minAmount ?? lowestMin;
    const resolvedMax = best.maxAmount ?? null;

    // Per-venue quotes for price comparison UI (LE + SS shown side by side)
    const venue_quotes = all.map(q => ({
      venue:      q.venue,
      rate:       q.inputAmount > 0 ? String(q.expectedOutput / q.inputAmount) : null,
      output:     String(q.expectedOutput),
      minAmount:  q.minAmount != null ? String(q.minAmount) : null,
      maxAmount:  q.maxAmount != null ? String(q.maxAmount) : null,
      canExecute: false,
    }));
    const EXECUTION_VENUES = ["simpleswap", "changenow", "changelly"];
    const venue_status = ALL_VENUES.map(venue => ({
      venue,
      hasQuote: all.some(quote => quote.venue === venue),
      executionCapable: EXECUTION_VENUES.includes(venue),
      quoteOnly: !EXECUTION_VENUES.includes(venue),
      error: venue === "letsexchange" ? "LetsExchange ceased operations 2026-10-01 (closed)" : undefined,
    }));

    const responseBody = {
      amount:             String(estimatedOutput),
      rate:               String(rate),
      min_amount:         resolvedMin != null && resolvedMin > 0 ? String(resolvedMin) : "",
      max_amount:         resolvedMax != null && resolvedMax > 0 ? String(resolvedMax) : "",
      rate_id,
      rate_id_expired_at,
      withdrawal_fee:     "0",
      best_venue:         best.venue,
      executionStatus:    "quote_only",
      canExecute:         false,
      network_from,
      network_to,
      networkVerified:    ["simpleswap", "changenow", "changelly", "openocean"].includes(best.venue),
      venue_status,
      venue_quotes,
      usdReference: { from: inRef, to: outRef },
    };

    // Store in cache (only non-force_venue calls; rate_id is short-lived but still useful)
    if (!forceVenueRaw && rate > 0) {
      const cacheKey = estimateCacheKey(
        from, to, network_from, network_to, providerTickerFrom, providerTickerTo, amt, null,
      );
      estimateCache.set(cacheKey, { body: responseBody, expiresAt: Date.now() + ESTIMATE_CACHE_TTL_MS });
    }

    res.json(responseBody);
  } catch (err: any) {
    logger.error({ err }, "letsexchange /estimate failed");
    res.status(502).json({ error: "Failed to reach exchange providers" });
  }
});

// ── POST /api/letsexchange/exchange ──────────────────────────────────────────
// Single-venue provider swap through the durable intent journal
// (providerSwapJournal.mjs): journal row before the one provider call, no
// auto-fallback (a second venue after an unknown outcome could duplicate
// the exchange), exact coin+network, recipient + refund required, fresh
// quote + idempotency key required. Execution stays hard-gated OFF until
// migration publish, key verification, re-audit and a tiny live test land.
router.post("/provider-swap/exchange", async (req, res) => {
  // H2: env + live journal schema (incl. 0013); DB hit only if env passes.
  const providerDecision = await providerSwapExecutionDecisionWithSchema(process.env);
  const body = req.body ?? {};
  if (!providerDecision.allowed) {
    res.status(503).json({ code: providerDecision.code, error: providerDecision.error,
      orderCreated: false, retrySafe: true });
    return;
  }
  // F5: authenticated allowlisted owner only (wallet-signature proof bound
  // to this create), server-valued USD caps, SimpleSwap only.
  const ownerWallet = String(body.owner_wallet ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(ownerWallet)) {
    res.status(401).json({ code: "PROVIDER_SWAP_OWNER_REQUIRED", error: "Authenticated owner wallet required.", orderCreated: false });
    return;
  }
  // FE-04: proof binds every money-moving field — venue, both networks,
  // refund and min-received included. Canonical strings, "" when absent;
  // must match providerSwapCreateProofContext in the frontend exactly.
  const proofOk = await requireFinancialActionProof(req, res, ownerWallet, {
    action: "provider-swap.create",
    idempotencyKey: String(body.idempotency_key ?? ""),
    pair: `${String(body.coin_from ?? "").toUpperCase()}/${String(body.coin_to ?? "").toUpperCase()}`,
    amount: String(body.deposit_amount ?? ""),
    recipient: String(body.withdrawal ?? ""),
    venue: String(body.venue ?? "").toLowerCase(),
    networkFrom: String(body.network_from ?? ""),
    networkTo: String(body.network_to ?? ""),
    refundAddress: String(body.return ?? body.refund_address ?? ""),
    minReceived: body.min_received == null ? "" : String(body.min_received),
    assetFrom: String(body.asset_from ?? ""),
    assetTo: String(body.asset_to ?? ""),
  });
  if (!proofOk) return;
  try {
    const amount = Number(body.deposit_amount);
    const result = await executeProviderSwapIntent({
      gate: providerDecision,
      gateProvider: () => providerSwapExecutionDecisionWithSchema(process.env),
      store: providerSwapJournalStore,
      adapters: providerSwapAdapters,
      quoteProvider: (v: Record<string, unknown>) => quoteProviderForSwap(v as never),
      envelope: {
        // PS-R08: fresh identity-bound observed price, fetched only after
        // allowlist/route checks; no nominal/stable/symbol-only valuation.
        valuationProvider: (v: Record<string, unknown>) => providerSwapUsdValuation(v as never),
        dailyUsdUsed: await providerSwapDailyUsdUsed(ownerWallet),
        env: process.env,
      },
      request: {
        venue: typeof body.venue === "string" ? body.venue.toLowerCase() : "simpleswap",
        coinFrom: body.coin_from,
        coinTo: body.coin_to,
        networkFrom: body.network_from,
        networkTo: body.network_to,
        amount,
        recipient: body.withdrawal,
        refundAddress: body.return ?? body.refund_address,
        recipientExtraId: body.withdrawal_extra_id || undefined,
        idempotencyKey: body.idempotency_key,
        ownerWallet,
        minReceived: body.min_received,
        assetFrom: body.asset_from ?? undefined,
        assetTo: body.asset_to ?? undefined,
      },
    });
    if (!result.ok || !result.intent) {
      res.status(result.status).json({
        code: result.code,
        error: result.error,
        orderCreated: result.orderCreated,
        retrySafe: result.retrySafe,
        intent_state: result.intent?.state ?? null,
        disclosure: result.disclosure,
      });
      return;
    }
    const intent = result.intent;
    // PS-07/EX-03: deposit instructions only for a fresh, fundable intent.
    // A duplicate (or expired) intent must re-prove fundability through the
    // owner-signed intent-status refresh before any deposit disclosure.
    const fundingAllowed = result.duplicate !== true
      && intent.state === "created"
      && Number(intent.quoteExpiresAt) > Date.now();
    // F9: no commission booked at creation; book only on confirmed completion.
    res.status(result.status).json({
      transaction_id: intent.providerId,
      status: intent.state === "created" ? "wait" : intent.state,
      intent_state: intent.state,
      duplicate: result.duplicate ?? false,
      deposit: fundingAllowed ? intent.depositAddress : null,
      deposit_extra_id: fundingAllowed ? intent.depositExtraId : null,
      funding_allowed: fundingAllowed,
      funding_reason: fundingAllowed ? null : "fresh_provider_status_required",
      deposit_amount: String(intent.amount),
      // PS-R04/FE-R04: accepted fixed output + complete immutable intent.
      withdrawal_amount: String(intent.acceptedOutput ?? intent.estimatedOutput ?? "0"),
      estimated_output: intent.estimatedOutput == null ? null : String(intent.estimatedOutput),
      accepted_output: intent.acceptedOutput == null ? null : String(intent.acceptedOutput),
      min_received: intent.minReceived == null ? null : String(intent.minReceived),
      withdrawal: intent.recipient,
      refund_address: intent.refundAddress,
      idempotency_key: String(body.idempotency_key ?? ""),
      coin_from: intent.coinFrom,
      coin_to: intent.coinTo,
      coin_from_network: intent.networkFrom,
      coin_to_network: intent.networkTo,
      asset_from: intent.assetFrom ?? null,
      asset_to: intent.assetTo ?? null,
      owner_wallet: intent.ownerWallet,
      quote_expires_at: intent.quoteExpiresAt ?? null,
      best_venue: intent.venue,
      disclosure: result.disclosure,
    });
  } catch (err: any) {
    logger.error({ err }, "provider-swap /exchange failed");
    // PS-06: a generic exception proves nothing about creation.
    res.status(502).json({ code: "PROVIDER_SWAP_UNKNOWN_SUBMISSION", error: "Exchange creation outcome unknown; do not retry with a new key.", orderCreated: "unknown", retrySafe: false });
  }
});

// ── GET /api/letsexchange/intent-status ──────────────────────────────────────
// Status bound to the journaled intent: both the idempotency key and the
// recorded provider id must match, so status cannot probe other exchanges.
router.get("/provider-swap/intent-status", async (req, res) => {
  const idempotencyKey = typeof req.query.idempotency_key === "string" ? req.query.idempotency_key : "";
  const providerId = typeof req.query.provider_id === "string" ? req.query.provider_id : "";
  const ownerWallet = typeof req.query.owner_wallet === "string" ? req.query.owner_wallet.trim().toLowerCase() : "";
  // PS-R02: provider_id optional — owner+key journal recovery.
  if (!idempotencyKey || !/^0x[0-9a-f]{40}$/.test(ownerWallet)) {
    res.status(400).json({ error: "idempotency_key and owner_wallet are required" });
    return;
  }
  const proofOk = await requireFinancialActionProof(req, res, ownerWallet, {
    action: "provider-swap.status", idempotencyKey, providerId,
  });
  if (!proofOk) return;
  try {
    const result = await providerSwapIntentStatus({
      store: providerSwapJournalStore,
      adapters: providerSwapAdapters,
      idempotencyKey,
      providerId,
      ownerWallet,
      // H3: EVM payout/refund terminal close requires on-chain proof.
      verifyEvmTransfer: verifyProviderEvmTransfer,
    });
    if (!result.ok || !result.intent) {
      res.status(result.status).json({ code: result.code, error: result.error });
      return;
    }
    res.set("Cache-Control", "no-store");
    // FE-R07: deposit instructions leave the server only on a fresh
    // fundable provider status before the provider-confirmed expiry,
    // for the proof-bound owner. Otherwise they are withheld entirely.
    const funding = result.funding ?? { allowed: false, reason: "fresh_provider_status_required", expiresAt: null };
    res.json({
      transaction_id: result.intent.providerId,
      intent_state: result.intent.state,
      status: result.providerStatus ?? "unknown",
      recovery: result.recovery ?? false,
      terminal: result.terminal ?? false,
      // R30 T2a: unverified terminal word = exposure open + retryable.
      exposure_open: result.exposureOpen ?? !(result.terminal ?? false),
      retryable: result.retryable ?? !(result.terminal ?? false),
      owner_wallet: result.intent.ownerWallet,
      idempotency_key: idempotencyKey,
      checked_at: Date.now(),
      funding_allowed: funding.allowed === true,
      funding_reason: funding.reason ?? null,
      funding_expires_at: funding.expiresAt ?? null,
      quote_expires_at: result.intent.quoteExpiresAt ?? null,
      best_venue: result.intent.venue,
      coin_from: result.intent.coinFrom, coin_to: result.intent.coinTo,
      coin_from_network: result.intent.networkFrom, coin_to_network: result.intent.networkTo,
      asset_from: result.intent.assetFrom ?? null,
      asset_to: result.intent.assetTo ?? null,
      deposit_amount: String(result.intent.amount),
      deposit: funding.allowed ? result.intent.depositAddress : null,
      deposit_extra_id: funding.allowed ? result.intent.depositExtraId : null,
      withdrawal: result.intent.recipient, refund_address: result.intent.refundAddress,
      // H3: settlement evidence is labelled, never implied verified.
      // evidence_source is provider_reported unless onchain_verified.
      evidence_source: result.evidenceSource ?? "provider_reported",
      onchain_verified: result.onchainVerified === true,
      payout_provider_reported: result.payoutProviderReported === true,
      refund_provider_reported: result.refundProviderReported === true,
      payout_verified_onchain: result.payoutVerified === true,
      refund_verified_onchain: result.refundVerified === true,
      settlement_reason: result.payoutReason ?? null,
      settlement_evidence: result.settlementEvidence ?? null,
      min_received: result.intent.minReceived == null ? null : String(result.intent.minReceived),
      accepted_output: result.intent.acceptedOutput == null ? null : String(result.intent.acceptedOutput),
      estimated_output: result.intent.estimatedOutput == null ? null : String(result.intent.estimatedOutput),
    });
  } catch (err: any) {
    logger.error({ err }, "provider-swap /intent-status failed");
    res.status(502).json({ error: "Failed to reach exchange provider" });
  }
});

// UI classification: quotable (verified tokens) vs executable (batch-1
// pair allowlist, still gated OFF) vs orderbook (A8/ETH).
router.get("/provider-swap/pairs", async (_req, res) => {
  const decision = await providerSwapExecutionDecisionWithSchema(process.env);
  res.set("Cache-Control", "no-store");
  res.json({ ...providerSwapPairClassification(),
    executionEnabled: decision.allowed, executionCode: decision.code,
    // PS-05: provider-supported route != execution authorisation;
    // executablePairs membership alone never authorises creation.
    executionAuthorised: decision.allowed,
    executionMessage: decision.allowed
      ? "Exchange creation requires allowlisted wallet + route, caps and a signed fixed-rate quote."
      : "Exchange creation is currently unavailable. Provider-supported routes are quote-only; executablePairs membership is not execution authorisation.",
  });
});

// Legacy LetsExchange paths: venue closed 2026-10-01, never executable.
router.post("/letsexchange/exchange", (_req, res) => {
  res.status(410).json({ code: "PROVIDER_VENUE_CLOSED",
    error: "LetsExchange is closed. Use /api/provider-swap/exchange.",
    orderCreated: false, retrySafe: true });
});
router.get("/letsexchange/intent-status", (_req, res) => {
  res.status(410).json({ code: "PROVIDER_VENUE_CLOSED",
    error: "LetsExchange is closed. Use /api/provider-swap/intent-status." });
});

// ── GET /api/letsexchange/status/:id ─────────────────────────────────────────
// Query exactly one named venue and return a small status projection. A status
// read must not probe other providers, update local orders, or book revenue.
router.get("/letsexchange/status/:id", (_req, res) => {
  // F8: legacy unbound status deleted; use owner-bound intent-status.
  res.status(410).json({ code: "PROVIDER_SWAP_LEGACY_STATUS_DISABLED",
    error: "Legacy provider status is disabled; use intent-status." });
});

// ── GET /api/letsexchange/config ─────────────────────────────────────────────
// Returns the affiliate ID derived from the JWT so the frontend can construct
// the widget iframe URL without exposing the raw API key.
router.get("/letsexchange/config", (_req, res) => {
  res.status(410).json({ code: "PROVIDER_VENUE_CLOSED", error: "LetsExchange is closed.", affiliateId: null });
});

export default router;
