import { Router, type IRouter } from "express";
import { db, pool, withDbRetry } from "@workspace/db";
import { marketsTable, ordersTable, tradesTable } from "@workspace/db/schema";
import { eq, and, asc, desc, gt, inArray, ne, or, sql } from "drizzle-orm";
import { FALLBACK_PRICES, fetchGatePairPrices, fetchMarketUsdPrices } from "../lib/priceUpdater.js";
import { fetchKeyPrices } from "./dex.js";
import { generateRecentTrades, generateTicker } from "../lib/mockData.js";
import {
  fetchRealCandles,
  fetchFullHistoryCandles,
  resampleCandles,
} from "../lib/candleFetcher.js";
import { midpointFromOrderbook, recordOrderbookQuoteCandle } from "../lib/orderbookCandleRecorder.js";
import { logger } from "../lib/logger.js";
import { getVirtualCatalogPage } from "../lib/universalMarkets.js";
import { getExchangePairCounts } from "../lib/marketPairCounts.js";
import { BOT_ADDRESS } from "../lib/liquidityBot.js";
import { BoundedMap } from "../lib/boundedMap.js";
import { SingleFlight } from "../lib/singleFlight.js";
import { fetchExecutedCandleRanges, mergeExecutedCandleRanges } from "../lib/executedCandleRanges.js";
import { aggregateExactOrderbookLevels } from "../lib/orderMatchingAmounts.js";
import { getOrderbookChartTicker } from "../lib/orderbookChartSource.js";
import { toCompactMarket } from "../lib/compactMarket.mjs";
import {
  parseMarketPagination, paginateWithTotal, marketsETagFor,
  marketPriceProvenance, marketReadiness, isMissingColumnError,
} from "../lib/marketCatalogTruth.mjs";

const router: IRouter = Router();

// ─── Simple in-memory TTL cache ──────────────────────────────────────────────
interface CacheEntry<T> { data: T; ts: number }
class TtlCache<T> {
  private store: BoundedMap<string, CacheEntry<T>>;
  constructor(private ttlMs: number, maxEntries = 100) {
    this.store = new BoundedMap<string, CacheEntry<T>>(maxEntries);
  }
  get(key: string): T | null {
    const e = this.store.get(key);
    if (!e) return null;
    if (Date.now() - e.ts > this.ttlMs) { this.store.delete(key); return null; }
    return e.data;
  }
  set(key: string, data: T) { this.store.set(key, { data, ts: Date.now() }); }
  delete(key: string) { this.store.delete(key); }
}

const marketsCache    = new TtlCache<any[]>(60_000, 20);   // 60 s — matches price-updater interval
const marketLoads = new SingleFlight<any[]>();
const orderbookCache  = new TtlCache<any>(2_000, 200);     //  2 s
const tradesCache     = new TtlCache<any[]>(5_000, 200);   //  5 s
const tickerCache     = new TtlCache<any>(5_000, 20);      //  5 s
const swapReferenceCache = new TtlCache<{
  lastPrice: number; high24h: number; low24h: number;
  priceChange24h: number; priceChangePercent24h: number;
  source: string;
}>(30_000, 100);

/** Clear market views immediately after an order lifecycle change. */
export function invalidateMarketOrderCaches(rawSymbol: string): void {
  const symbol = rawSymbol.includes("/") ? rawSymbol : rawSymbol.replace("-", "/");
  orderbookCache.delete(`${symbol}:20`);
  orderbookCache.delete(`${symbol}:50`);
  tradesCache.delete(symbol);
  tickerCache.delete(symbol);
}

// MKT-03: ETags are strong hashes of the exact displayed slice + total
// (marketCatalogTruth.marketsETagFor) — no spot-check weak ETag that can
// 304 after a displayed field changed.
//
// Schema compatibility: preview/older DBs may not have migration 0010
// price-provenance columns yet. Selecting them unconditionally 500s the
// whole markets list there; fall back to the pre-0010 column set and
// label provenance unknown/reference-only instead.
const MARKET_BASE_COLUMNS = {
  symbol: marketsTable.symbol, baseAsset: marketsTable.baseAsset,
  quoteAsset: marketsTable.quoteAsset, lastPrice: marketsTable.lastPrice,
  priceChange24h: marketsTable.priceChange24h,
  priceChangePercent24h: marketsTable.priceChangePercent24h,
  volume24h: marketsTable.volume24h, high24h: marketsTable.high24h,
  low24h: marketsTable.low24h, marketCap: marketsTable.marketCap,
  status: marketsTable.status, type: marketsTable.type,
  enabled: marketsTable.enabled, pinned: marketsTable.pinned,
  minOrderSize: marketsTable.minOrderSize, maxOrderSize: marketsTable.maxOrderSize,
  tickSize: marketsTable.tickSize, makerFee: marketsTable.makerFee,
  takerFee: marketsTable.takerFee,
};
async function selectMarketsWhere(conditions: any): Promise<any[]> {
  try {
    return await withDbRetry(() => db.select({
      ...MARKET_BASE_COLUMNS,
      priceSource: marketsTable.priceSource,
      priceObserved: marketsTable.priceObserved,
      priceObservedAt: marketsTable.priceObservedAt,
    }).from(marketsTable).where(conditions));
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    const rows = await withDbRetry(() =>
      db.select(MARKET_BASE_COLUMNS).from(marketsTable).where(conditions));
    return rows.map((r: any) => ({ ...r, priceSource: null, priceObserved: false, priceObservedAt: null }));
  }
}
async function selectMarketBySymbol(symbol: string): Promise<any | undefined> {
  const rows = await selectMarketsWhere(eq(marketsTable.symbol, symbol));
  return rows[0];
}
/** Raw-SQL variant: try provenance columns, fall back pre-0010. */
async function queryMarketsRaw<T extends Record<string, any>>(
  withProvenanceSql: string, withoutProvenanceSql: string, params: unknown[],
): Promise<T[]> {
  try {
    const r = await withDbRetry(() => pool.query<T>(withProvenanceSql, params as any[]));
    return r.rows;
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    const r = await withDbRetry(() => pool.query<T>(withoutProvenanceSql, params as any[]));
    return r.rows.map((row) => ({
      ...row, price_source: null, price_observed: false, price_observed_at: null,
    }));
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Normalise URL param → DB symbol (slash-separated: BTC/USDT).
 * Accepts both URL-encoded slash  (BSV%2FETH  → BSV/ETH)
 * and dash-separated params       (BSV-USDT   → BSV/USDT, BSV-USDT-PERP → BSV/USDT-PERP).
 */
const normSymbol = (raw: string): string => {
  const decoded = decodeURIComponent(raw);
  if (decoded.includes("/")) return decoded;
  return decoded.replace("-", "/");
};

/**
 * Build a realistic synthetic order book from a mid price.
 *
 * Uses a seeded LCG PRNG keyed on (symbol + 30-second time bucket) so the
 * book looks stable between requests rather than flickering on every poll.
 * Quantities follow an exponential decay curve with small jitter — mimicking
 * a realistic liquidity ladder without requiring a live order book.
 */
function lcgRng(seed: number) {
  let s = (seed | 0) >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function syntheticOrderBook(price: number, depth = 20, symbol = "") {
  // Reseed every 30 s so the book shifts slowly rather than on every HTTP request.
  const timeBucket = Math.floor(Date.now() / 30_000);
  let symHash = 0;
  for (let i = 0; i < symbol.length; i++) symHash = ((symHash * 31) + symbol.charCodeAt(i)) | 0;
  const rng = lcgRng(symHash ^ timeBucket);

  // 0.03% spread for liquid pairs — looks realistic without being invisible.
  const halfSpread = price * 0.00015;
  const tickStep   = price * 0.0002; // average distance between levels
  const bids: [number, number][] = [];
  const asks: [number, number][] = [];

  for (let i = 0; i < depth; i++) {
    // Add small random jitter to price steps so levels aren't perfectly uniform.
    const pxFmt = (n: number) => {
      if (n >= 1e-8) return parseFloat(n.toFixed(8));
      const mag = -Math.floor(Math.log10(Math.max(n, 1e-18)));
      return parseFloat(n.toFixed(Math.min(mag + 4, 18)));
    };
    const bidPx = pxFmt(price - halfSpread - i * tickStep - rng() * tickStep * 0.3);
    const askPx = pxFmt(price + halfSpread + i * tickStep + rng() * tickStep * 0.3);

    // Exponential size decay: deep levels have less liquidity, with ±20% noise.
    const base = (rng() * 4 + 0.5) * Math.exp(-i * 0.10);
    const jitter = 1 + (rng() - 0.5) * 0.4;
    const qty = parseFloat(Math.max(base * jitter, 0.001).toFixed(4));

    bids.push([bidPx, qty]);
    asks.push([askPx, qty]);
  }
  return { bids, asks };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

/**
 * GET /markets
 *
 * Returns the stable, canonical list of markets.
 * Only rows with enabled=true are returned — disabled markets are hidden from
 * all public API responses. Pair list never fluctuates because:
 *   - Internal (spot/futures) pairs are pinned=true and can never be auto-removed.
 *   - LetsExchange pairs are seeded once and soft-disabled, never deleted.
 *
 * Query params:
 *   ?type=spot,futures,letsexchange  — comma-separated type filter (default: all)
 *   ?category=internal               — shortcut for type=spot,futures
 *   ?category=external               — shortcut for type=letsexchange
 *   ?category=all                    — all enabled markets (default)
 */
router.get("/markets", async (req, res) => {
  // Build a cache key that reflects any filters
  const rawType     = req.query.type     as string | undefined;
  const rawCategory = req.query.category as string | undefined;

  let types: string[] = [];
  if (rawCategory === "internal") {
    types = ["spot", "futures"];
  } else if (rawCategory === "external") {
    types = ["letsexchange"];
  } else if (rawType) {
    // Bound/allowlist the filter: arbitrary type strings otherwise create
    // unbounded cache keys and DB predicates for rows that cannot exist.
    const allowedTypes = new Set(["spot", "futures", "simpleswap", "letsexchange", "catalog"]);
    types = [...new Set(rawType.split(",").map(t => t.trim().toLowerCase()).filter(t => allowedTypes.has(t)))].slice(0, 5);
  }

  // Optional pagination — used by the staged-load on the frontend so the
  // first paint shows the top ~1000 tradeable markets immediately while the
  // remaining ~35 000 stream in afterwards. The full sorted list is built
  // and cached once; ?limit / ?offset just slice it. Order is stable:
  //   pinned DESC, hasPrice DESC, volume24h DESC.
  const rawQuoteAssets = req.query.quoteAssets as string | undefined;
  const pricedOnly = req.query.pricedOnly === "true";
  // compact=1 — list-view fields only. Full rows are ~330 B; compact ~130 B.
  // The markets list never reads fees/tick/min/max/status, and shipping them
  // for 67k rows made the payload 22 MB and hung phones parsing it.
  const compact = req.query.compact === "true" || req.query.compact === "1";
  // MKT-PERF-01: bounded payload always — default 100, hard max 500.
  // Unbounded pricedOnly shipped 21k rows / 22 MB to phones.
  const { limit, offset } = parseMarketPagination(req.query as Record<string, unknown>);
  // Optional quote-asset filter, pushed into the DB predicate and cache
  // key below so filtered requests never load the full market list.
  const quoteFilter: Set<string> | null = rawQuoteAssets
    ? new Set(rawQuoteAssets.split(",").map(q => q.trim().toUpperCase())
        .filter(q => /^[A-Z0-9._-]{1,32}$/.test(q)).slice(0, 16))
    : null;
  const quoteFilterList = quoteFilter ? [...quoteFilter].sort() : [];

  const baseKey  = types.length ? `filtered:${[...types].sort().join(",")}` : "all";
  // MKT-PERF-01B: quote-filtered requests load/cache only that subset
  // (predicate pushed to DB below), never the full 21k-row list first.
  const cacheKey = quoteFilterList.length ? `${baseKey}:quote:${quoteFilterList.join(",")}` : baseKey;

  const applyFilters = (full: any[]) => {
    const priced = pricedOnly ? full.filter(m => Number(m.lastPrice) > 0) : full;
    const filtered = quoteFilter ? priced.filter(m => quoteFilter.has(m.quoteAsset)) : priced;
    // MKT-01: total is counted before slicing, cached and uncached alike.
    const page = paginateWithTotal(filtered, { limit, offset });
    return { ...page, items: compact ? page.items.map(toCompactMarket) : page.items };
  };
  const sendPage = (page: ReturnType<typeof applyFilters>) => {
    const variant = `${offset}:${limit}:${pricedOnly ? "priced" : "all"}:${compact ? "compact" : "full"}:${[...(quoteFilter ?? [])].sort().join(",")}`;
    const etag = marketsETagFor(page.items, { total: page.total, variant });
    res.setHeader("ETag", etag);
    res.setHeader("X-Total-Count", String(page.total));
    res.setHeader("X-Limit", String(limit));
    res.setHeader("X-Offset", String(offset));
    res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
    if (req.headers["if-none-match"] === etag) { res.status(304).end(); return; }
    res.json(page.items);
  };

  const cached = marketsCache.get(cacheKey);
  if (cached) { sendPage(applyFilters(cached)); return; }

  try {
    // A cache miss can coincide with several clients refreshing after a wallet
    // handoff. Build the large market list once, not once per waiting request.
    const result = await marketLoads.run(cacheKey, async () => {
    // Always filter by enabled=true — this is the stability guarantee.
    // Exclude 'letsexchange' (36 K rows, served via /api/letsexchange/pairs) and
    // 'catalog' (1.24 M rows, served via /api/markets/search) to prevent OOM on
    // JSON.stringify of the full table.
    const bigExclude = and(ne(marketsTable.type, "letsexchange"), ne(marketsTable.type, "catalog"));
    // BASE is a network name, not an asset ticker: Base's native asset is ETH.
    // Do not list synthetic spot pairs quoted in BASE as if they were tradeable.
    const invalidBaseQuote = or(ne(marketsTable.type, "spot"), ne(marketsTable.quoteAsset, "BASE"));
    const conditions = and(
      eq(marketsTable.enabled, true), bigExclude, invalidBaseQuote,
      ...(types.length ? [inArray(marketsTable.type, types)] : []),
      ...(quoteFilterList.length ? [inArray(marketsTable.quoteAsset, quoteFilterList)] : []),
    );

    const markets = await selectMarketsWhere(conditions);

    let liveCoinPrices: Record<string, { usd?: number }> = {};
    try {
      liveCoinPrices = await fetchMarketUsdPrices();
    } catch (err) {
      req.log.warn({ err }, "CoinGecko cross-prices unavailable; using stored and fallback prices");
    }
    let directPairPrices: Record<string, number> = {};
    try {
      directPairPrices = await fetchGatePairPrices();
    } catch (err) {
      req.log.warn({ err }, "Direct market prices unavailable; using cross-prices and stored values");
    }

    const result = markets.map((m) => {
      const storedPrice = parseFloat(m.lastPrice);
      const isProviderType = m.type === "simpleswap" || m.type === "letsexchange";
      const reference = isProviderType
        ? resolveCrossPriceWithProvenance(m.symbol, 0, liveCoinPrices, directPairPrices)
        : null;
      const resolved = reference && reference.price > 0
        ? reference
        : resolveCrossPriceWithProvenance(m.symbol, storedPrice, liveCoinPrices, directPairPrices);
      const lastPrice = resolved.price;
      const provenance = marketPriceProvenance({
        lastPrice, storedPrice,
        priceSource: m.priceSource ?? null,
        priceObserved: m.priceObserved === true,
        priceObservedAt: m.priceObservedAt ?? null,
        // Provider-type rows display a symbol-keyed reference even when a
        // stored price exists; never dress it as observed (PRC-01).
        derivedSource: isProviderType && reference && reference.price > 0
          ? (resolved.derivedSource ?? "symbol-cross-reference")
          : resolved.derivedSource,
      });
      return {
        symbol:                m.symbol,
        baseAsset:             m.baseAsset,
        quoteAsset:            m.quoteAsset,
        lastPrice,
        priceChange24h:        parseFloat(m.priceChange24h),
        priceChangePercent24h: parseFloat(m.priceChangePercent24h),
        volume24h:             parseFloat(m.volume24h),
        high24h:               parseFloat(m.high24h),
        low24h:                parseFloat(m.low24h),
        marketCap:             m.marketCap ? parseFloat(m.marketCap) : undefined,
        status:                m.status,
        type:                  m.type,
        enabled:               m.enabled,
        pinned:                m.pinned,
        minOrderSize:          parseFloat(m.minOrderSize),
        maxOrderSize:          parseFloat(m.maxOrderSize),
        tickSize:              parseFloat(m.tickSize),
        makerFee:              parseFloat(m.makerFee),
        takerFee:              parseFloat(m.takerFee),
        ...provenance,
        ...marketReadiness({ type: m.type, pinned: m.pinned, enabled: m.enabled }),
      };
    });

    // Stable priority sort — deterministic across all environments:
    // 1. Major assets by hardcoded rank (BTC > ETH > BNB > SOL > XRP …)
    //    This overrides the `pinned` flag which is inconsistent between dev/prod.
    // 2. Has a real live price (last_price > 0)
    // 3. By quote asset preference (USDT > USDC > BTC > ETH > BSV)
    // 4. Volume descending as tie-breaker
    const ASSET_RANK: Record<string, number> = {
      BTC: 100, WBTC: 99, ETH: 98, WETH: 97,
      BNB: 96, SOL: 95, XRP: 94, ADA: 93,
      AVAX: 92, DOGE: 91, DOT: 90, MATIC: 89,
      LINK: 88, UNI: 87, ATOM: 86, LTC: 85,
      BCH: 84, NEAR: 83, FIL: 82, APT: 81,
      BSV: 80,
    };
    const QUOTE_RANK: Record<string, number> = {
      USDT: 10, USDC: 9, TUSD: 8, USDD: 7,
      BTC: 6, ETH: 5, BSV: 4, BNB: 3,
    };
    result.sort((a, b) => {
      const ra = ASSET_RANK[a.baseAsset] ?? 0, rb = ASSET_RANK[b.baseAsset] ?? 0;
      if (ra !== rb) return rb - ra;
      const ha = a.lastPrice > 0 ? 1 : 0, hb = b.lastPrice > 0 ? 1 : 0;
      if (ha !== hb) return hb - ha;
      const qa = QUOTE_RANK[a.quoteAsset] ?? 0, qb = QUOTE_RANK[b.quoteAsset] ?? 0;
      if (qa !== qb) return qb - qa;
      const byVolume = (b.volume24h || 0) - (a.volume24h || 0);
      if (byVolume !== 0) return byVolume;
      // Total order: symbol (unique PK) tie-breaker so equal-ranked rows
      // cannot duplicate/vanish across paginated loads.
      return a.symbol.localeCompare(b.symbol);
    });

    // Never cache an empty startup response. Market seeders run asynchronously
    // after boot, so caching [] here hides newly inserted markets for 60 seconds.
    if (result.length > 0) marketsCache.set(cacheKey, result);
    return result;
    });
    sendPage(applyFilters(result));
  } catch (err) {
    req.log.error({ err }, "Failed to get markets");
    res.status(500).json({ error: "Internal server error" });
  }
});

/** GET /markets/count — canonical native exchange-pair count shared with admin and status. */
router.get("/markets/count", async (_req, res) => {
  try {
    const counts = await getExchangePairCounts();
    res.set("Cache-Control", "public, max-age=30");
    res.json({
      count: counts.active,
      activeExchangePairs: counts.active,
      totalExchangePairs: counts.total,
    });
  } catch (err) {
    logger.warn({ err }, "market pair count unavailable");
    res.status(503).json({ error: "Exchange market counts are temporarily unavailable" });
  }
});

/**
 * GET /markets/search — Server-side full-catalog market search.
 *
 * Searches all types (spot, futures, simpleswap, catalog) by exact then prefix
 * match on base_asset and quote_asset. Spot/futures results appear first,
 * followed by simpleswap, then catalog. Uses DB indexes for fast lookup.
 *
 * ?q=BTC      required — token symbol (matched case-insensitively)
 * ?limit=100  max rows returned (default 100, max 500)
 * ?offset=0   pagination offset
 */
router.get("/markets/search", async (req, res) => {
  const rawQ   = ((req.query.q  as string) ?? "").trim().toUpperCase().slice(0, 64);
  const { limit, offset } = parseMarketPagination(req.query as Record<string, unknown>);

  if (!rawQ) {
    res.status(400).json({ error: "q parameter is required" });
    return;
  }

  try {
    const searchWhere = and(
        eq(marketsTable.enabled, true),
        or(ne(marketsTable.type, "spot"), ne(marketsTable.quoteAsset, "BASE")),
        sql`(${marketsTable.baseAsset} = ${rawQ} OR ${marketsTable.quoteAsset} = ${rawQ}
             OR ${marketsTable.baseAsset} ILIKE ${rawQ + "%"}
             OR ${marketsTable.quoteAsset} ILIKE ${rawQ + "%"})`,
      );
    // MKT-01: filtered total before LIMIT/OFFSET.
    const [countRow] = await withDbRetry(() =>
      db.select({ total: sql<number>`count(*)::int` }).from(marketsTable).where(searchWhere));
    const total = Number(countRow?.total ?? 0);
    const searchColumns = (withProvenance: boolean) => ({
        symbol:                marketsTable.symbol,
        baseAsset:             marketsTable.baseAsset,
        quoteAsset:            marketsTable.quoteAsset,
        lastPrice:             marketsTable.lastPrice,
        priceChangePercent24h: marketsTable.priceChangePercent24h,
        volume24h:             marketsTable.volume24h,
        type:                  marketsTable.type,
        pinned:                marketsTable.pinned,
        enabled:               marketsTable.enabled,
        ...(withProvenance ? {
          priceSource: marketsTable.priceSource,
          priceObserved: marketsTable.priceObserved,
          priceObservedAt: marketsTable.priceObservedAt,
        } : {}),
      });
    const runSearch = (withProvenance: boolean) => withDbRetry(() =>
      db.select(searchColumns(withProvenance) as any)
      .from(marketsTable)
      .where(searchWhere)
      .orderBy(
        // Exact-base match first, then exact-quote, then prefix
        sql`CASE
          WHEN ${marketsTable.baseAsset}  = ${rawQ} THEN 0
          WHEN ${marketsTable.quoteAsset} = ${rawQ} THEN 1
          ELSE 2
        END`,
        // Spot/futures before letsexchange/simpleswap/catalog
        sql`CASE
          WHEN ${marketsTable.type} IN ('spot','futures') THEN 0
          WHEN ${marketsTable.type} = 'simpleswap'        THEN 1
          WHEN ${marketsTable.type} = 'letsexchange'      THEN 2
          ELSE 3
        END`,
        desc(marketsTable.pinned),
        desc(sql`${marketsTable.lastPrice}::numeric`),
        asc(marketsTable.symbol),
      )
      .limit(limit)
      .offset(offset)
    );
    let rows: any[];
    try { rows = await runSearch(true); }
    catch (err) {
      if (!isMissingColumnError(err)) throw err;
      rows = (await runSearch(false)).map((r: any) => ({
        ...r, priceSource: null, priceObserved: false, priceObservedAt: null,
      }));
    }

    let liveCoinPrices: Record<string, { usd?: number }> = {};
    try {
      liveCoinPrices = await fetchMarketUsdPrices();
    } catch (err) {
      logger.warn({ err }, "CoinGecko cross-prices unavailable for market search");
    }
    let directPairPrices: Record<string, number> = {};
    try {
      directPairPrices = await fetchGatePairPrices();
    } catch (err) {
      logger.warn({ err }, "Direct market prices unavailable for market search");
    }

    const result = rows.map(m => {
      const storedPrice = parseFloat(m.lastPrice);
      const resolved = resolveCrossPriceWithProvenance(m.symbol, storedPrice, liveCoinPrices, directPairPrices);
      return {
        symbol:                m.symbol,
        baseAsset:             m.baseAsset,
        quoteAsset:            m.quoteAsset,
        lastPrice:             resolved.price,
        priceChangePercent24h: parseFloat(m.priceChangePercent24h),
        volume24h:             parseFloat(m.volume24h),
        type:                  m.type,
        ...marketPriceProvenance({
          lastPrice: resolved.price, storedPrice,
          priceSource: m.priceSource ?? null,
          priceObserved: m.priceObserved === true,
          priceObservedAt: m.priceObservedAt ?? null,
          derivedSource: resolved.derivedSource,
        }),
        ...marketReadiness({ type: m.type, pinned: m.pinned, enabled: m.enabled }),
      };
    });

    res.setHeader("X-Total-Count", String(total));
    res.setHeader("X-Limit", String(limit));
    res.setHeader("X-Offset", String(offset));
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "markets/search failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /markets/catalog — bounded, paginated catalog for the "All venues" UI.
 *
 * Unlike /markets this endpoint may include the large LetsExchange, SimpleSwap,
 * and universal catalog datasets. It never serializes the complete table.
 *
 * ?scope=default|all  default: all
 * ?q=BTC              optional symbol/base/quote search
 * ?quote=USDT         optional exact quote filter
 * ?sources=spot,letsexchange  optional comma-separated type filter
 * ?limit=100          default 100, max 200
 * ?offset=0
 */
router.get("/markets/catalog", async (req, res) => {
  const scope  = req.query.scope === "default" ? "default" : "all";
  const rawQ   = ((req.query.q as string) ?? "").trim().toUpperCase().slice(0, 64);
  const quote  = ((req.query.quote as string) ?? "").trim().toUpperCase().slice(0, 32);
  const { limit, offset } = parseMarketPagination(
    req.query as Record<string, unknown>, { defaultLimit: 100, maxLimit: 200 });

  const allowedTypes = new Set(["spot", "futures", "letsexchange", "simpleswap", "catalog"]);
  const requestedTypes = ((req.query.sources as string) ?? "")
    .split(",")
    .map(v => v.trim().toLowerCase())
    .filter(v => allowedTypes.has(v));
  const types = scope === "default"
    ? ["spot", "futures"]
    : requestedTypes.length > 0 ? requestedTypes : [...allowedTypes];
  const includeVirtualCatalog = scope === "all" && types.includes("catalog");

  // Fixed parameterized SQL only: user input travels as bind values,
  // never as SQL text (Semgrep SQL-construction). NULL = filter absent.
  const params: unknown[] = [types, rawQ ? `${rawQ}%` : null, quote || null];
  const whereSql = `enabled = true
              AND type = ANY($1::text[])
              AND NOT (type = 'spot' AND quote_asset = 'BASE')
              AND ($2::text IS NULL OR symbol ILIKE $2 OR base_asset ILIKE $2 OR quote_asset ILIKE $2)
              AND ($3::text IS NULL OR quote_asset = $3)`;

  try {
    if (includeVirtualCatalog) {
      const virtual = await getVirtualCatalogPage({ q: rawQ, quote, limit, offset });
      const symbols = virtual.items.map(item => item.symbol);
      const overlayTypes = types.filter(type => type !== "catalog");
      const overlays = new Map<string, any>();
      if (symbols.length > 0 && overlayTypes.length > 0) {
        const rows = await queryMarketsRaw<any>(
          `SELECT symbol, base_asset, quote_asset, last_price,
                  price_change_percent_24h, volume_24h, high_24h, low_24h,
                  market_cap, type, pinned, enabled,
                  price_source, price_observed, price_observed_at
             FROM markets
            WHERE enabled = true
              AND symbol = ANY($1::text[])
              AND type = ANY($2::text[])`,
          `SELECT symbol, base_asset, quote_asset, last_price,
                  price_change_percent_24h, volume_24h, high_24h, low_24h,
                  market_cap, type, pinned, enabled
             FROM markets
            WHERE enabled = true
              AND symbol = ANY($1::text[])
              AND type = ANY($2::text[])`,
          [symbols, overlayTypes],
        );
        for (const row of rows) overlays.set(row.symbol, row);
      }

      const liveCoinPrices = await fetchMarketUsdPrices().catch(() => ({}));
      const items = virtual.items.map(pair => {
        const real = overlays.get(pair.symbol);
        const type = real?.type ?? "catalog";
        const storedPrice = real ? parseFloat(real.last_price) : 0;
        // CAT-01/02: virtual pair identity is symbol-only; its price is a
        // symbol-keyed reference and the route is not verified, even when
        // a real overlay row shares the symbol.
        const resolved = resolveCrossPriceWithProvenance(pair.symbol, 0, liveCoinPrices);
        const lastPrice = resolved.price;
        return {
          symbol: pair.symbol,
          baseAsset: pair.baseAsset,
          quoteAsset: pair.quoteAsset,
          lastPrice,
          priceChangePercent24h: real ? parseFloat(real.price_change_percent_24h) || 0 : 0,
          volume24h: real ? parseFloat(real.volume_24h) || 0 : 0,
          high24h: real ? parseFloat(real.high_24h) || 0 : 0,
          low24h: real ? parseFloat(real.low_24h) || 0 : 0,
          marketCap: real?.market_cap ? parseFloat(real.market_cap) : undefined,
          type,
          sources: real ? [real.type, "catalog"] : ["catalog"],
          ...marketPriceProvenance({
            lastPrice, storedPrice: 0,
            derivedSource: lastPrice > 0 ? (resolved.derivedSource ?? "symbol-cross-reference") : null,
          }),
          // High-7 + CAT-03: overlay never implies native trading or a
          // verified provider route; only pinned spot is nativeTrading.
          ...marketReadiness({ type, pinned: real?.pinned === true, enabled: real?.enabled ?? true, virtual: true }),
          nativeTrading: type === "spot" && real?.pinned === true,
        };
      });

      res.setHeader("Cache-Control", "public, max-age=15");
      res.json({
        items,
        total: virtual.total,
        limit,
        offset,
        hasMore: offset + items.length < virtual.total,
        assets: virtual.assets,
        virtual: true,
      });
      return;
    }

    const [countResult, rowsResult] = await Promise.all([
      withDbRetry(() => pool.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM markets WHERE ${whereSql}`,
        params,
      )),
      queryMarketsRaw<any>(
        `SELECT symbol, base_asset, quote_asset, last_price,
                price_change_percent_24h, volume_24h, high_24h, low_24h,
                market_cap, type, pinned, enabled,
                price_source, price_observed, price_observed_at
           FROM markets
          WHERE ${whereSql}
          ORDER BY
            CASE WHEN $2::text IS NOT NULL AND base_asset || '%' = $2 THEN 0
                 WHEN $2::text IS NOT NULL AND quote_asset || '%' = $2 THEN 1
                 ELSE 2 END,
            CASE
              WHEN type IN ('spot','futures') THEN 0
              WHEN type = 'simpleswap' THEN 1
              WHEN type = 'letsexchange' THEN 2
              ELSE 3
            END,
            pinned DESC,
            (last_price::numeric > 0) DESC,
            volume_24h::numeric DESC,
            symbol ASC
          LIMIT $4 OFFSET $5`,
        `SELECT symbol, base_asset, quote_asset, last_price,
                price_change_percent_24h, volume_24h, high_24h, low_24h,
                market_cap, type, pinned, enabled
           FROM markets
          WHERE ${whereSql}
          ORDER BY
            CASE WHEN $2::text IS NOT NULL AND base_asset || '%' = $2 THEN 0
                 WHEN $2::text IS NOT NULL AND quote_asset || '%' = $2 THEN 1
                 ELSE 2 END,
            CASE
              WHEN type IN ('spot','futures') THEN 0
              WHEN type = 'simpleswap' THEN 1
              WHEN type = 'letsexchange' THEN 2
              ELSE 3
            END,
            pinned DESC,
            (last_price::numeric > 0) DESC,
            volume_24h::numeric DESC,
            symbol ASC
          LIMIT $4 OFFSET $5`,
        [...params, limit, offset],
      ),
    ]);

    const total = Number(countResult.rows[0]?.total ?? 0);
    const liveCoinPrices = await fetchMarketUsdPrices().catch(() => ({}));
    const items = rowsResult.map(m => {
      const storedPrice = parseFloat(m.last_price);
      const resolved = resolveCrossPriceWithProvenance(m.symbol, storedPrice, liveCoinPrices);
      return {
        symbol: m.symbol,
        baseAsset: m.base_asset,
        quoteAsset: m.quote_asset,
        lastPrice: resolved.price,
        priceChangePercent24h: parseFloat(m.price_change_percent_24h) || 0,
        volume24h: parseFloat(m.volume_24h) || 0,
        high24h: parseFloat(m.high_24h) || 0,
        low24h: parseFloat(m.low_24h) || 0,
        marketCap: m.market_cap ? parseFloat(m.market_cap) : undefined,
        type: m.type,
        sources: [m.type],
        ...marketPriceProvenance({
          lastPrice: resolved.price, storedPrice,
          priceSource: m.price_source ?? null,
          priceObserved: m.price_observed === true,
          priceObservedAt: m.price_observed_at ?? null,
          derivedSource: resolved.derivedSource,
        }),
        ...marketReadiness({ type: m.type, pinned: m.pinned, enabled: m.enabled }),
        nativeTrading: m.type === "spot" && m.pinned === true,
      };
    });

    res.setHeader("Cache-Control", "public, max-age=15");
    res.json({
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    });
  } catch (err) {
    req.log.error({ err }, "markets/catalog failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/markets/:symbol", async (req, res) => {
  try {
    const symbol = normSymbol(req.params.symbol);
    const market = await selectMarketBySymbol(symbol);
    if (!market) { res.status(404).json({ error: "Market not found" }); return; }
    const storedPrice = parseFloat(market.lastPrice);
    let lastPrice = await resolveLiveCrossPrice(market.symbol, storedPrice);
    let derivedSource: string | null =
      lastPrice > 0 && lastPrice !== storedPrice ? "symbol-cross-reference" : null;
    const orderbookPrice = await resolveOrderbookPrice(market.symbol);
    if (orderbookPrice > 0) {
      lastPrice = orderbookPrice;
      derivedSource = "orahdex-orderbook-midpoint";
    } else if (market.type === "simpleswap" || market.type === "letsexchange") {
      const reference = await resolveSimpleSwapReference(market.symbol).catch(() => null);
      if (reference) { lastPrice = reference.lastPrice; derivedSource = reference.source; }
    }
    res.json({
      symbol:               market.symbol,
      baseAsset:            market.baseAsset,
      quoteAsset:           market.quoteAsset,
      lastPrice,
      priceChange24h:       parseFloat(market.priceChange24h),
      priceChangePercent24h:parseFloat(market.priceChangePercent24h),
      volume24h:            parseFloat(market.volume24h),
      high24h:              parseFloat(market.high24h),
      low24h:               parseFloat(market.low24h),
      marketCap:            market.marketCap ? parseFloat(market.marketCap) : undefined,
      status:               market.status,
      type:                 market.type,
      minOrderSize:         parseFloat(market.minOrderSize),
      maxOrderSize:         parseFloat(market.maxOrderSize),
      tickSize:             parseFloat(market.tickSize),
      makerFee:             parseFloat(market.makerFee),
      takerFee:             parseFloat(market.takerFee),
      ...marketPriceProvenance({
        lastPrice, storedPrice,
        priceSource: market.priceSource ?? null,
        priceObserved: market.priceObserved === true,
        priceObservedAt: market.priceObservedAt ?? null,
        derivedSource,
      }),
      ...marketReadiness({ type: market.type, pinned: market.pinned, enabled: market.enabled }),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get market");
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ─── Cross-pair price helper ─────────────────────────────────────────────
 * For pairs like ATOM/ETH, SOL/BTC etc. that have no direct USD price,
 * compute the cross rate from our FALLBACK_PRICES (USD per asset).
 */
function usdStable(q: string) {
  return ["USDT","USDC","USD","BUSD","TUSD","USDD","DAI","FDUSD"].includes(q.toUpperCase());
}

/**
 * Cross-price with provenance (PRC-01). Stored price passes through
 * (caller decides observed from DB provenance); every derived value is
 * labelled reference-only: direct-pair and live-USD crosses are
 * symbol-keyed, FALLBACK_PRICES are static, stable-quote $1 is nominal.
 * A derived price never becomes "observed" by being displayed.
 */
function resolveCrossPriceWithProvenance(
  symbol: string,
  dbPrice: number,
  liveCoinPrices: Record<string, { usd?: number }> = {},
  directPairPrices: Record<string, number> = {},
): { price: number; derivedSource: string | null } {
  if (dbPrice > 0) return { price: dbPrice, derivedSource: null };
  const directPrice = directPairPrices[symbol.toUpperCase()];
  if (directPrice && directPrice > 0) {
    return { price: directPrice, derivedSource: "direct-pair-reference" };
  }
  const [base, quote] = symbol.split("/");
  if (!base || !quote) return { price: 0, derivedSource: null };
  const baseLive = liveCoinPrices[base]?.usd;
  const quoteLive = liveCoinPrices[quote]?.usd;
  const baseUsd  = baseLive ?? FALLBACK_PRICES[base] ?? 0;
  const quoteUsd = usdStable(quote) ? 1 : (quoteLive ?? FALLBACK_PRICES[quote] ?? 0);
  if (baseUsd > 0 && quoteUsd > 0) {
    const usedFallback = baseLive == null || (!usdStable(quote) && quoteLive == null);
    return {
      price: baseUsd / quoteUsd,
      derivedSource: usedFallback ? "static-fallback-seed" : "symbol-cross-reference",
    };
  }
  return { price: 0, derivedSource: null };
}

function resolveCrossPrice(
  symbol: string,
  dbPrice: number,
  liveCoinPrices: Record<string, { usd?: number }> = {},
  directPairPrices: Record<string, number> = {},
): number {
  return resolveCrossPriceWithProvenance(symbol, dbPrice, liveCoinPrices, directPairPrices).price;
}

async function resolveLiveCrossPrice(symbol: string, dbPrice: number): Promise<number> {
  if (dbPrice > 0) return dbPrice;
  const [coinPricesResult, directPricesResult] = await Promise.allSettled([
    fetchMarketUsdPrices(),
    fetchGatePairPrices(),
  ]);
  const coinPrices = coinPricesResult.status === "fulfilled" ? coinPricesResult.value : {};
  const directPrices = directPricesResult.status === "fulfilled" ? directPricesResult.value : {};
  return resolveCrossPrice(symbol, dbPrice, coinPrices, directPrices);
}

async function resolveSimpleSwapReference(symbol: string) {
  const cached = swapReferenceCache.get(symbol);
  if (cached) return cached;

  let candleSource = "unknown";
  const referenceCandles = await fetchRealCandles(symbol, 0, "1h", 48, (source) => {
    candleSource = source;
  }, undefined, true);
  const nowSec = Math.floor(Date.now() / 1000);
  const latest = referenceCandles.at(-1);
  if (
    !latest ||
    candleSource === "none" ||
    candleSource === "orderbook-snapshots" ||
    nowSec - latest.time > 24 * 60 * 60
  ) {
    return null;
  }

  const recent = referenceCandles.filter((candle) => candle.time >= nowSec - 24 * 60 * 60);
  const lastPrice = latest.close;
  const high24h = recent.length ? Math.max(...recent.map((candle) => candle.high)) : latest.high;
  const low24h = recent.length ? Math.min(...recent.map((candle) => candle.low)) : latest.low;
  const priceChange24h = lastPrice - (recent[0]?.open ?? latest.open);
  const priceChangePercent24h = recent[0]?.open
    ? ((lastPrice - recent[0].open) / recent[0].open) * 100
    : 0;
  const result = { lastPrice, high24h, low24h, priceChange24h, priceChangePercent24h, source: candleSource };
  swapReferenceCache.set(symbol, result);
  return result;
}

type OrderbookLevel = [number, number];

async function fetchVerifiedEscrowOrderbook(symbol: string, depth = 20): Promise<{
  bids: OrderbookLevel[];
  asks: OrderbookLevel[];
  bidsExact: Array<[string, string]>;
  asksExact: Array<[string, string]>;
}> {
  const ordersPromise = db
    .select({
      side: ordersTable.side,
      price: ordersTable.price,
      remainingQuantity: ordersTable.remainingQuantity,
    })
    .from(ordersTable)
    .where(and(
      eq(ordersTable.symbol, symbol),
      eq(ordersTable.status, "open"),
      eq(ordersTable.type, "limit"),
      gt(ordersTable.expiry, String(Math.floor(Date.now() / 1000))),
      or(
        sql`${ordersTable.fundingRef} LIKE 'ledger:%'`,
        sql`${ordersTable.fundingRef} LIKE 'evm-order:1:%'`,
      ),
      ne(ordersTable.walletAddress, BOT_ADDRESS),
    ));
  const rows = await Promise.race([
    ordersPromise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("orderbook db timeout")), 3000)
    ),
  ]) as Awaited<typeof ordersPromise>;

  const exactLevels = aggregateExactOrderbookLevels(rows, depth);
  const bidsExact = exactLevels.bids.map(({ price, quantity }) => [price, quantity] as [string, string]);
  const asksExact = exactLevels.asks.map(({ price, quantity }) => [price, quantity] as [string, string]);

  return {
    bids: exactLevels.bids.map(({ price, quantity }) => [Number(price), Number(quantity)]),
    asks: exactLevels.asks.map(({ price, quantity }) => [Number(price), Number(quantity)]),
    bidsExact,
    asksExact,
  };
}

async function resolveOrderbookPrice(symbol: string): Promise<number> {
  const cachedBook = orderbookCache.get(`${symbol}:20`);
  if (cachedBook) {
    const cachedPrice = midpointFromOrderbook(cachedBook.bids ?? [], cachedBook.asks ?? []);
    if (cachedPrice > 0) return cachedPrice;
  }
  try {
    const { bids, asks } = await fetchVerifiedEscrowOrderbook(symbol, 1);
    return midpointFromOrderbook(bids, asks);
  } catch (error) {
    logger.warn({ err: error, symbol }, "Ticker order-book price unavailable");
    return 0;
  }
}

router.get("/markets/:symbol/ticker", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const symbol = normSymbol(req.params.symbol);
    const cached = tickerCache.get(symbol);
    if (cached) { res.json(cached); return; }

    // Wrap DB lookup so a transient DB failure falls through to FALLBACK_PRICES
    let market: (typeof marketsTable.$inferSelect) | undefined;
    try {
      market = await selectMarketBySymbol(symbol);
    } catch (dbErr) {
      logger.warn({ err: dbErr, symbol }, "markets: DB lookup failed, using FALLBACK_PRICES");
      market = undefined;
    }

    const confirmedTicker = market ? await getOrderbookChartTicker(symbol) : null;
    if (confirmedTicker) {
      const isProviderMarket = market?.type === "simpleswap" || market?.type === "letsexchange";
      const reference = isProviderMarket
        ? await resolveSimpleSwapReference(symbol).catch(() => null)
        : null;
      const ticker = {
        ...confirmedTicker,
        ...(reference ? {
          referenceTicker: {
            lastPrice: reference.lastPrice,
            priceChangePercent24h: reference.priceChangePercent24h,
            source: reference.source,
          },
        } : {}),
        type: market?.type ?? "spot",
        isBridgePair: false,
      };
      tickerCache.set(symbol, ticker);
      res.json(ticker);
      return;
    }

    let lastPrice: number;
    let high24h: number;
    let low24h: number;
    let volume24h: number;
    let priceChange24h: number;
    let pctChange: number;
    let sym: string;
    let priceChangeSource: string | null = null;

    if (!market) {
      // Unknown pair — derive price from cross-rate fallback prices (same as candles)
      lastPrice = await resolveLiveCrossPrice(symbol, 0);
      high24h       = 0;
      low24h        = 0;
      volume24h     = 0;
      priceChange24h = 0;
      pctChange     = 0;
      sym           = symbol;
    } else {
      lastPrice = parseFloat(market.lastPrice);
      // For cross-pairs with a zero DB price, resolve from live markets too.
      if (!(lastPrice > 0)) lastPrice = await resolveLiveCrossPrice(market.symbol, 0);

      pctChange = parseFloat(market.priceChangePercent24h);
      if (!Number.isFinite(pctChange)) pctChange = 0;
      else if (pctChange !== 0) priceChangeSource = "market";

      high24h       = parseFloat(market.high24h) || 0;
      low24h        = parseFloat(market.low24h)  || 0;
      volume24h     = parseFloat(market.volume24h);
      priceChange24h = parseFloat(market.priceChange24h);
      sym           = market.symbol;
    }

    const isBridgePair = market?.type === "simpleswap" || market?.type === "letsexchange";
    if (isBridgePair) {
      // Conversion-only pairs must use the same verified reference series as
      // their charts. Never estimate the daily open from a high/low midpoint.
      try {
        const reference = await resolveSimpleSwapReference(sym);
        if (reference) {
          priceChange24h = reference.priceChange24h;
          pctChange = reference.priceChangePercent24h;
          priceChangeSource = reference.source;
          lastPrice = reference.lastPrice;
          high24h = reference.high24h;
          low24h = reference.low24h;
          volume24h = 0;
        }
      } catch (error) {
        logger.debug({ err: error, symbol: sym }, "Reference candle price unavailable for ticker");
      }
    }
    if (!(lastPrice > 0)) { res.status(404).json({ error: "Market not found" }); return; }

    const ticker = {
      ...generateTicker({
        symbol:               sym,
        lastPrice,
        high24h,
        low24h,
        volume24h,
        priceChange24h,
        priceChangePercent24h: pctChange,
      }),
      priceChangeSource,
      priceSource: market?.priceSource ?? "online-reference",
      priceObserved: market?.priceObserved === true,
      priceObservedAt: market?.priceObservedAt ?? null,
      type:         market?.type ?? "spot",
      isBridgePair,
    };
    tickerCache.set(symbol, ticker);
    res.json(ticker);
  } catch (err) {
    req.log.error({ err }, "Failed to get ticker");
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /markets/:symbol/candles/history
 *
 * Full A-to-Z OHLCV history from coin inception to today.
 * Data source: CoinGecko OHLC weekly candles (inception → 90 days ago)
 * stitched with recent OKX/Binance daily candles (last 90 days).
 * Cached server-side for 6 hours — history data is stable.
 */
router.get("/markets/:symbol/history", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const symbol   = normSymbol(req.params.symbol!);
    const resample = (req.query.interval as string) || "";
    if (await getOrderbookChartTicker(symbol)) {
      const executions = await fetchExecutedCandleRanges(symbol, "1d", 1500);
      let referenceSource = "";
      let reference: Awaited<ReturnType<typeof fetchRealCandles>> = [];
      try {
        reference = await fetchRealCandles(
          symbol, 0, "1d", 1500, source => { referenceSource = source; }, undefined, true,
        );
      } catch (err) {
        logger.warn({ err, symbol }, "Orderbook reference history unavailable; keeping confirmed fills");
      }
      if (!reference.length) {
        res.setHeader("X-Candle-Source", "orahdex-confirmed-fills");
        res.json(resample === "1w" || resample === "1M"
          ? resampleCandles(executions, resample) : executions);
        return;
      }
      const candles = mergeExecutedCandleRanges(reference, executions, "1d", 0, 1500);
      res.setHeader(
        "X-Candle-Source",
        `online-reference:${referenceSource}${executions.length ? "+orahdex-confirmed-fills" : ""}`,
      );
      res.json(resample === "1w" || resample === "1M"
        ? resampleCandles(candles, resample) : candles);
      return;
    }
    res.setHeader("X-Candle-Source", "online-reference");

    let price = 0;
    try {
      const market = await selectMarketBySymbol(symbol);
      price = market?.lastPrice ? parseFloat(market.lastPrice) : 0;
      price = await resolveLiveCrossPrice(symbol, price);
    } catch (_) {
      price = await resolveLiveCrossPrice(symbol, 0);
    }
    const reference = await resolveSimpleSwapReference(symbol);
    if (reference) price = reference.lastPrice;
    let candles = await fetchFullHistoryCandles(symbol, price);
    const executions = await fetchExecutedCandleRanges(symbol, "1d", 1500);
    candles = mergeExecutedCandleRanges(candles, executions, "1d", price, Math.max(candles.length, 1500));

    /* Resample daily candles into weekly/monthly for long-range chart views */
    if (resample === "1w" || resample === "1M") {
      candles = resampleCandles(candles, resample);
    }

    res.json(candles);
  } catch (err) {
    logger.error({ err }, "Failed to fetch full history candles");
    res.status(500).json({ error: "History fetch failed" });
  }
});

router.get("/markets/:symbol/candles", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const symbol   = normSymbol(req.params.symbol);
    const interval = (req.query.interval as string) || "1h";
    const limit    = Math.max(1, Math.min(parseInt(req.query.limit as string) || 200, 1500));
    if (await getOrderbookChartTicker(symbol)) {
      const executions = await fetchExecutedCandleRanges(symbol, interval, limit);
      let referenceSource = "";
      let reference: Awaited<ReturnType<typeof fetchRealCandles>> = [];
      try {
        reference = await fetchRealCandles(
          symbol, 0, interval, limit, source => { referenceSource = source; }, undefined, true,
        );
      } catch (err) {
        logger.warn({ err, symbol, interval }, "Orderbook reference candles unavailable; keeping confirmed fills");
      }
      if (!reference.length) {
        res.setHeader("X-Candle-Source", "orahdex-confirmed-fills");
        res.json(executions);
        return;
      }
      const candles = mergeExecutedCandleRanges(reference, executions, interval, 0, limit);
      res.setHeader(
        "X-Candle-Source",
        `online-reference:${referenceSource}${executions.length ? "+orahdex-confirmed-fills" : ""}`,
      );
      res.json(candles);
      return;
    }

    // Wrap DB lookup so a transient DB failure falls through to FALLBACK_PRICES
    let market: (typeof marketsTable.$inferSelect) | undefined;
    try {
      market = await selectMarketBySymbol(symbol);
    } catch (dbErr) {
      logger.warn({ err: dbErr, symbol }, "markets: DB lookup failed, using FALLBACK_PRICES");
      market = undefined;
    }

    let price: number;
    let sym: string;
    if (!market) {
      // Unknown pair or DB unavailable — derive from fallback prices
      price = await resolveLiveCrossPrice(symbol, 0);
      sym   = symbol;
    } else {
      // Prefer stored price; resolve an empty cross-pair from live feeds if needed.
      price = await resolveLiveCrossPrice(market.symbol, parseFloat(market.lastPrice));
      sym   = market.symbol;
    }

    // Execution extremes and the live close are separate data. An old fill
    // must remain in its candle, not hold the current quote at its price.
    let chartPrice = price;
    if (market?.type === "simpleswap" || market?.type === "letsexchange") {
      // Same reference as the ticker: never introduce a separate stored
      // cross-rate into its OHLC range as though it were a real price spike.
      const reference = await resolveSimpleSwapReference(sym);
      if (reference) chartPrice = reference.lastPrice;
    }
    const executions = await fetchExecutedCandleRanges(sym, interval, limit);
    let candleSource = "unknown";
    const candles = await fetchRealCandles(sym, chartPrice, interval, limit, (source) => {
      candleSource = source;
    }, executions);
    res.setHeader(
      "X-Candle-Source",
      executions.length
        ? (candles.length && candleSource !== "orahdex-trades" ? `${candleSource}+orahdex-trades` : "orahdex-trades")
        : `online-reference:${candleSource}`,
    );
    res.json(mergeExecutedCandleRanges(candles, executions, interval, chartPrice, limit));
  } catch (err) {
    req.log.error({ err }, "Failed to get candles");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/markets/:symbol/orderbook", async (req, res) => {
  try {
    const symbol = normSymbol(req.params.symbol);
    const depth  = Math.min(parseInt(req.query.depth as string) || 20, 50);

    // Serve from cache if fresh
    const cacheKey = `${symbol}:${depth}`;
    const cached = orderbookCache.get(cacheKey);
    if (cached) { res.json(cached); return; }

    // Fetch market price (fast single-row lookup — fall through on DB failure)
    let market: (typeof marketsTable.$inferSelect) | undefined;
    try {
      market = await selectMarketBySymbol(symbol);
    } catch (dbErr) {
      logger.warn({ err: dbErr, symbol }, "markets: DB lookup failed, using FALLBACK_PRICES");
      market = undefined;
    }

    // Bridge pairs have no synthetic liquidity, but wallet-funded limit orders
    // are real escrow-backed orders and must still appear in the order book.
    const bridgePairInfo = market && (market.type === "letsexchange" || market.type === "simpleswap")
      ? {
          isBridgePair: true,
          provider: market.type,
          minOrderSize: market.minOrderSize ?? null,
          maxOrderSize: market.maxOrderSize ?? null,
        }
      : {};

    // Only verified, escrow-backed open orders are considered chartable liquidity.
    let bids: OrderbookLevel[] = [];
    let asks: OrderbookLevel[] = [];
    let bidsExact: Array<[string, string]> = [];
    let asksExact: Array<[string, string]> = [];
    try {
      ({ bids, asks, bidsExact, asksExact } = await fetchVerifiedEscrowOrderbook(symbol, depth));
    } catch (error) {
      req.log.warn({ error, symbol }, "Order book unavailable");
      res.status(503).json({ error: "Order book temporarily unavailable" });
      return;
    }

    const bookPrice = midpointFromOrderbook(bids, asks);
    let lastPrice = bookPrice > 0
      ? bookPrice
      : market
        ? await resolveLiveCrossPrice(market.symbol, parseFloat(market.lastPrice))
        : await resolveLiveCrossPrice(symbol, 0);
    if (bookPrice <= 0 && (market?.type === "simpleswap" || market?.type === "letsexchange")) {
      try {
        const reference = await resolveSimpleSwapReference(market.symbol);
        if (reference) lastPrice = reference.lastPrice;
      } catch (error) {
        req.log.debug({ err: error, symbol }, "Reference candle price unavailable for swap-only order book");
      }
    }
    const result = { bids, asks, bidsExact, asksExact, lastPrice, ...bridgePairInfo };
    if (bids.length || asks.length) {
      void recordOrderbookQuoteCandle(symbol, bids, asks)
        .catch((error) => req.log.warn({ err: error, symbol }, "Could not persist order-book candle sample"));
    }
    orderbookCache.set(cacheKey, result);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Failed to get order book");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/markets/:symbol/trades", async (req, res) => {
  try {
    const symbol = normSymbol(req.params.symbol);
    const limit  = Math.min(parseInt(req.query.limit as string) || 50, 200);

    const cached = tradesCache.get(symbol);
    if (cached) { res.json(cached); return; }

    // A failed market lookup must not be replaced with invented trade history.
    let market: (typeof marketsTable.$inferSelect) | undefined;
    try {
      market = await selectMarketBySymbol(symbol);
    } catch (dbErr) {
      logger.warn({ err: dbErr, symbol }, "markets: DB lookup failed, using FALLBACK_PRICES");
      market = undefined;
    }

    // Missing market data yields an empty history; never fabricate trades.
    if (!market) {
      res.json([]);
      return;
    }

    const lastPrice = parseFloat(market.lastPrice);

    // Orderbook matching writes one canonical row per completed fill. Read that
    // source first so partial fills and buyer/seller sides are not duplicated.
    let trades: any[];
    try {
      const recordedTradesQuery = db
        .select()
        .from(tradesTable)
        .where(eq(tradesTable.symbol, symbol))
        .orderBy(desc(tradesTable.timestamp))
        .limit(limit);

      const recordedTrades = await Promise.race([
        recordedTradesQuery,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("trades db timeout")), 3000)
        ),
      ]) as Awaited<typeof recordedTradesQuery>;

      if (recordedTrades.length > 0) {
        trades = recordedTrades.map((trade) => ({
          id:        trade.id,
          symbol:    trade.symbol,
          side:      trade.side,
          price:     parseFloat(trade.price),
          quantity:  parseFloat(trade.quantity),
          total:     parseFloat(trade.total),
          txid:      trade.txid,
          timestamp: trade.timestamp?.getTime() ?? Date.now(),
          isBuyer:   trade.side === "buy",
        }));
      } else {
        // Legacy compatibility for fills recorded before canonical trade rows
        // existed. Include partial fills, but never expose an HTLC placeholder
        // as a completed market trade.
        const legacyFillsQuery = db
          .select()
          .from(ordersTable)
          .where(and(
            eq(ordersTable.symbol, symbol),
            inArray(ordersTable.status, ["open", "filled"]),
            sql`${ordersTable.filledQuantity} > 0`,
            sql`(${ordersTable.txid} IS NULL OR ${ordersTable.txid} NOT LIKE 'htlc-pending-%')`,
            ne(ordersTable.walletAddress, BOT_ADDRESS),
          ))
          .orderBy(desc(ordersTable.updatedAt))
          .limit(limit);
        const legacyFills = await Promise.race([
          legacyFillsQuery,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("legacy trades db timeout")), 3000)
          ),
        ]) as Awaited<typeof legacyFillsQuery>;
        trades = legacyFills.map((order) => ({
          id:        order.id,
          symbol:    order.symbol,
          side:      order.side,
          price:     parseFloat(order.price ?? market.lastPrice),
          quantity:  parseFloat(order.filledQuantity ?? "0"),
          total:     parseFloat(order.total ?? "0"),
          txid:      order.txid,
          timestamp: order.updatedAt?.getTime() ?? Date.now(),
          isBuyer:   order.side === "buy",
        }));
      }
    } catch {
      res.status(503).json({ error: "Trade history temporarily unavailable" });
      return;
    }

    tradesCache.set(symbol, trades);
    res.json(trades);
  } catch (err) {
    req.log.error({ err }, "Failed to get trades");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── /api/prices — live USD spot prices ──────────────────────────────────────
// BTC/ETH/BSV come from Coinbase (with Binance batch fallback) via fetchKeyPrices();
// every other tracked symbol falls back to FALLBACK_PRICES so the response stays
// fully populated for callers that iterate the full coin list.
const pricesCache     = new TtlCache<Record<string, number>>(60_000); // 60 s
const pricesFullCache = new TtlCache<Record<string, { usd: number; change24h: number }>>(60_000);

router.get("/prices", async (_req, res) => {
  const cached = pricesCache.get("all");
  if (cached) { res.json(cached); return; }
  const out: Record<string, number> = {};
  for (const [sym, usd] of Object.entries(FALLBACK_PRICES)) {
    if (usd > 0) out[sym] = usd;
  }
  try {
    const live = await fetchKeyPrices();
    for (const [sym, v] of Object.entries(live)) {
      if (v && typeof v.usd === "number" && v.usd > 0) out[sym] = v.usd;
    }
  } catch { /* fall through to FALLBACK_PRICES already populated */ }
  pricesCache.set("all", out);
  res.json(out);
});

// ─── /api/prices-full — live USD prices + 24h change ─────────────────────────
// Returns { [symbol]: { usd: number; change24h: number } } sourced from
// Binance batch feed (data-api.binance.vision) with Coinbase + FALLBACK_PRICES
// fallbacks.  Cache TTL: 60 s.
router.get("/prices-full", async (_req, res) => {
  const cached = pricesFullCache.get("all");
  if (cached) { res.json(cached); return; }
  const out: Record<string, { usd: number; change24h: number }> = {};
  for (const [sym, usd] of Object.entries(FALLBACK_PRICES)) {
    if (usd > 0) out[sym] = { usd, change24h: 0 };
  }
  try {
    const live = await fetchKeyPrices();
    for (const [sym, v] of Object.entries(live)) {
      if (v && typeof v.usd === "number" && v.usd > 0) out[sym] = v;
    }
  } catch { /* fall through to FALLBACK_PRICES already populated */ }
  pricesFullCache.set("all", out);
  res.json(out);
});

export default router;
