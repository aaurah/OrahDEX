/**
 * candleFetcher.ts — Sovereign candle engine
 *
 * Priority order:
 *   1. Own executed trades → OHLCV candles (most authoritative)
 *   2. OrahDEX escrow-backed order-book snapshots → quote candles with zero volume
 *   3. Public market OHLC feeds → reference history where local data is absent
 *   4. No history → unsupported pairs remain empty rather than inventing movement
 */

import { pool } from "@workspace/db";
import { candleBucket, fetchExecutedCandleRanges } from "./executedCandleRanges.js";
import { logger } from "./logger.js";
import { getCoinGeckoApiKey, resolveCoinGeckoId } from "./priceUpdater.js";
import { BoundedMap } from "./boundedMap.js";

const INTERVAL_SECONDS: Record<string, number> = {
  "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "12h": 43200,
  "1d": 86400, "3d": 259200, "1w": 604800, "1M": 2592000,
};

/* ── OKX interval map ─────────────────────────────────────────────────────── */
const OKX_INTERVAL_MAP: Record<string, string> = {
  "1m":  "1m",  "3m":  "3m",  "5m":  "5m",
  "15m": "15m", "30m": "30m",
  "1h":  "1H",  "2h":  "2H",  "4h":  "4H",
  "6h":  "6H",  "12h": "12H",
  "1d":  "1D",  "3d":  "3D",  "1w":  "1W",  "1M":  "1M",
};

/* ── Binance interval map ─────────────────────────────────────────────────── */
const BINANCE_INTERVAL_MAP: Record<string, string> = {
  "1m":"1m","3m":"3m","5m":"5m","15m":"15m","30m":"30m",
  "1h":"1h","2h":"2h","4h":"4h","6h":"6h","12h":"12h",
  "1d":"1d","3d":"3d","1w":"1w","1M":"1M",
};

/* ── Binance USDT pair list — try Binance for these, fall to OKX if blocked ─ */
const BINANCE_USDT_PAIRS = new Set([
  "BTC","ETH","SOL","XRP","BNB","ADA","DOGE","DOT","AVAX","MATIC",
  "LINK","UNI","ATOM","LTC","BCH","TRX","ETC","NEAR","ICP","VET",
  "FIL","SAND","MANA","APT","ARB","OP","SUI","INJ","PEPE","SHIB",
  "MKR","AAVE","CRV","ENS","LDO","SUSHI","COMP","GRT","SNX","YFI",
  "RUNE","FTM","ALGO","XLM","HBAR","THETA","ZEC","DASH","CRO",
  "BONK","WIF","JUP","PYTH","JTO","ORCA","RAY","W",
  "FET","RNDR","TAO","WLD","GLM","STORJ","LPT",
  "APE","AXS","ENJ","GALA","RON","CAKE","GMX","DYDX","PENDLE",
  "TON","KAS","SEI","TIA","KAVA","NEO","ZIL","WAVES","ICX",
  "OSMO","LUNA","LUNC","BAND","ONDO","OKB","KCS","ORDI",
  "KSM","TRUMP","STX","FLOKI","TURBO","EIGEN","ZRO","MNT",
  "STRK","IMX","METIS","AERO","BEAM","PRIME","PIXEL",
]);

// FTM moved to Sonic's S ticker. Public OHLC providers have retired the old
// FTM markets, while OrahDEX symbols and local execution history remain FTM.
const CANDLE_PROVIDER_ASSET_ALIASES: Record<string, string> = {
  FTM: "S",
};

/* ── Tokens not listed on OKX — skip straight to Binance/Gate.io ───────────
   OKX returns "Instrument ID doesn't exist" for these, generating noisy warn
   logs and an unnecessary extra RTT on every candle request.               ── */
const OKX_SKIP_PAIRS = new Set(["BSV", "BB", "BGB"]);

/* ── Poloniex symbol overrides (BSV → BCHSV etc.) ─────────────────────────── */
const POLONIEX_SYMBOL_MAP: Record<string, string> = {
  "BSV": "BCHSV",
};

const POLONIEX_INTERVAL_MAP: Record<string, string> = {
  "1m":"MINUTE_1","3m":"MINUTE_5","5m":"MINUTE_5","15m":"MINUTE_15",
  "30m":"MINUTE_30","1h":"HOUR_1","2h":"HOUR_2","4h":"HOUR_4",
  "6h":"HOUR_6","12h":"HOUR_12","1d":"DAY_1","3d":"DAY_3",
  "1w":"WEEK_1","1M":"MONTH_1",
};

/* ── Gate.io interval map ─────────────────────────────────────────────────── */
const GATE_INTERVAL_MAP: Record<string, string> = {
  "1m":"1m","3m":"1m","5m":"5m","15m":"15m","30m":"30m",
  "1h":"1h","2h":"1h","4h":"4h","6h":"1h","12h":"4h",
  "1d":"1d","3d":"1d","1w":"1d","1M":"1d",
};

/* ── Public fallback interval maps ─────────────────────────────────────────── */
const KRAKEN_INTERVAL_MAP: Record<string, { minutes: number; source: string }> = {
  "1m": { minutes: 1, source: "1m" },
  "3m": { minutes: 1, source: "1m" },
  "5m": { minutes: 5, source: "5m" },
  "15m": { minutes: 15, source: "15m" },
  "30m": { minutes: 30, source: "30m" },
  "1h": { minutes: 60, source: "1h" },
  "2h": { minutes: 60, source: "1h" },
  "4h": { minutes: 240, source: "4h" },
  "6h": { minutes: 60, source: "1h" },
  "12h": { minutes: 240, source: "4h" },
  "1d": { minutes: 1440, source: "1d" },
  "3d": { minutes: 1440, source: "1d" },
  "1w": { minutes: 1440, source: "1d" },
  "1M": { minutes: 1440, source: "1d" },
};
const COINBASE_INTERVAL_MAP: Record<string, { seconds: number; source: string }> = {
  "1m": { seconds: 60, source: "1m" },
  "3m": { seconds: 60, source: "1m" },
  "5m": { seconds: 300, source: "5m" },
  "15m": { seconds: 900, source: "15m" },
  "30m": { seconds: 900, source: "15m" },
  "1h": { seconds: 3600, source: "1h" },
  "2h": { seconds: 3600, source: "1h" },
  "4h": { seconds: 3600, source: "1h" },
  "6h": { seconds: 21600, source: "6h" },
  "12h": { seconds: 21600, source: "6h" },
  "1d": { seconds: 86400, source: "1d" },
  "3d": { seconds: 86400, source: "1d" },
  "1w": { seconds: 86400, source: "1d" },
  "1M": { seconds: 86400, source: "1d" },
};

interface Candle {
  time:   number;
  open:   number;
  high:   number;
  low:    number;
  close:  number;
  volume: number;
}

/* ── In-memory candle cache — 1 min TTL ─────────────────────────────────────── */
interface CacheEntry { data: Candle[]; ts: number }
const candleCache = new BoundedMap<string, CacheEntry>(200);
const CACHE_TTL_MS = 60 * 1000;
const EMPTY_CANDLE_RETRY_MS = 5 * 1000;
const STALE_CANDLE_TTL_MS = 24 * 60 * 60 * 1000;
const COINGECKO_OHLC_TTL_MS = 5 * 60 * 1000;
const coingeckoOhlcCache = new BoundedMap<string, { data: Candle[]; ts: number }>(200);
const coingeckoOhlcPending = new BoundedMap<string, Promise<Candle[]>>(100);
let coingeckoBackoffUntil = 0;
const candleSourceCache = new BoundedMap<string, string>(200);
const candleRefreshBackoff = new BoundedMap<string, number>(200);
const emptyCandleRetryCache = new BoundedMap<string, number>(200);
const fallbackCandleCache = new BoundedMap<string, CacheEntry>(500);
const fallbackCandlePending = new BoundedMap<string, Promise<Candle[]>>(200);
let krakenPairCache: { pairs: Map<string, string>; ts: number } | null = null;
let krakenPairPending: Promise<Map<string, string>> | null = null;
let coinbasePairCache: { pairs: Set<string>; ts: number } | null = null;
let coinbasePairPending: Promise<Set<string>> | null = null;
const FALLBACK_CANDLE_TTL_MS = 30 * 1000;
const PROVIDER_PAIR_LIST_TTL_MS = 15 * 60 * 1000;

const COINGECKO_VS_CURRENCY: Record<string, string> = {
  USD: "usd", USDT: "usd", USDC: "usd",
  BUSD: "usd", DAI: "usd", FDUSD: "usd",
  ETH: "eth", WETH: "eth",
  BTC: "btc", WBTC: "btc",
  BNB: "bnb",
  SOL: "sol",
};

async function fetchCoinGeckoOhlc(
  coinId: string,
  vsCurrency: string,
  days: "1" | "30" | "365",
): Promise<Candle[]> {
  const cacheKey = `${coinId}:${vsCurrency}:${days}`;
  const cached = coingeckoOhlcCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < COINGECKO_OHLC_TTL_MS) return cached.data;
  if (Date.now() < coingeckoBackoffUntil) return [];

  const pending = coingeckoOhlcPending.get(cacheKey);
  if (pending) return pending;

  const request = (async () => {
    const apiKey = await getCoinGeckoApiKey();
    const usePro = Boolean(apiKey && !apiKey.startsWith("CG-"));
    const apiBase = usePro
      ? "https://pro-api.coingecko.com/api/v3"
      : "https://api.coingecko.com/api/v3";
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) {
      headers[apiKey.startsWith("CG-") ? "x-cg-demo-api-key" : "x-cg-pro-api-key"] = apiKey;
    }

    const url = `${apiBase}/coins/${encodeURIComponent(coinId)}/ohlc?vs_currency=${encodeURIComponent(vsCurrency)}&days=${days}`;
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status === 429) {
      const retryAfterSeconds = Number(response.headers.get("Retry-After"));
      coingeckoBackoffUntil = Date.now() + Math.max(60_000, Math.min(300_000, retryAfterSeconds * 1000 || 60_000));
      throw new Error("CoinGecko OHLC rate limit reached");
    }
    if (!response.ok) throw new Error(`CoinGecko OHLC HTTP ${response.status}`);
    const raw = await response.json() as number[][];
    if (!Array.isArray(raw)) throw new Error("CoinGecko OHLC response was not an array");

    const candles = raw
      .filter((row) => Array.isArray(row) && row.length >= 5)
      .map(([timeMs, open, high, low, close]) => ({
        time: Math.floor(Number(timeMs) / 1000),
        open: Number(open),
        high: Number(high),
        low: Number(low),
        close: Number(close),
        volume: 0,
      }))
      .filter((c) =>
        Number.isFinite(c.time) &&
        Number.isFinite(c.open) &&
        Number.isFinite(c.high) &&
        Number.isFinite(c.low) &&
        Number.isFinite(c.close) &&
        c.time > 0 &&
        Math.min(c.open, c.high, c.low, c.close) > 0 &&
        c.high >= Math.max(c.open, c.close) &&
        c.low <= Math.min(c.open, c.close),
      )
      .sort((a, b) => a.time - b.time)
      .filter((c, i, all) => i === 0 || c.time !== all[i - 1]!.time);

    if (candles.length) {
      if (coingeckoOhlcCache.size >= 200) {
        const oldest = [...coingeckoOhlcCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
        if (oldest) coingeckoOhlcCache.delete(oldest[0]);
      }
      coingeckoOhlcCache.set(cacheKey, { data: candles, ts: Date.now() });
    }
    return candles;
  })();
  coingeckoOhlcPending.set(cacheKey, request);
  try {
    return await request;
  } finally {
    coingeckoOhlcPending.delete(cacheKey);
  }
}

function getCached(key: string): Candle[] | null {
  const e = candleCache.get(key);
  if (!e) return null;
  if (Date.now() - e.ts > CACHE_TTL_MS) return null;
  return e.data;
}
function getStaleCached(key: string): { data: Candle[]; source: string } | null {
  const entry = candleCache.get(key);
  const source = candleSourceCache.get(key);
  if (!entry || !source || source === "none" || !entry.data.length) return null;
  if (Date.now() - entry.ts > STALE_CANDLE_TTL_MS) return null;
  return { data: entry.data, source };
}

function setCached(key: string, data: Candle[], source: string) {
  if (candleCache.size >= 200) {
    const oldest = [...candleCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) {
      candleCache.delete(oldest[0]);
      candleSourceCache.delete(oldest[0]);
    }
  }
  candleCache.set(key, { data, ts: Date.now() });
  candleSourceCache.set(key, source);
  if (data.length) {
    candleRefreshBackoff.delete(key);
    emptyCandleRetryCache.delete(key);
  }
}

function cacheEmptyCandleRetry(key: string) {
  if (emptyCandleRetryCache.size >= 200) {
    const oldestKey = emptyCandleRetryCache.keys().next().value;
    if (oldestKey) emptyCandleRetryCache.delete(oldestKey);
  }
  emptyCandleRetryCache.set(key, Date.now() + EMPTY_CANDLE_RETRY_MS);
}

export function invalidateCandlesForOrderbookUpdate(symbol: string) {
  const prefix = `${symbol.toUpperCase()}:`;
  for (const [key, source] of candleSourceCache) {
    if (!key.startsWith(prefix) || source === "orahdex-trades") continue;
    candleCache.delete(key);
    candleSourceCache.delete(key);
    candleRefreshBackoff.delete(key);
  }
  for (const key of emptyCandleRetryCache.keys()) {
    if (key.startsWith(prefix)) emptyCandleRetryCache.delete(key);
  }
  historyCache.delete(`history:${symbol.toUpperCase()}`);
}

async function buildCandlesFromOrderbookSnapshots(
  symbol: string,
  intervalSec: number,
  limit: number,
): Promise<Candle[]> {
  const nowSec = Math.floor(Date.now() / 1000);
  const lookbackSec = Math.max(intervalSec * limit, intervalSec);
  const retentionStartSec = nowSec - 30 * 24 * 60 * 60;
  const requestedStartSec = nowSec - lookbackSec;
  const startSec = Math.floor(Math.max(retentionStartSec, requestedStartSec) / 60) * 60;
  const { rows } = await pool.query<{
    bucket_sec: number;
    open: string;
    high: string;
    low: string;
    close: string;
  }>(
    `SELECT bucket_sec, open, high, low, close
       FROM orderbook_quote_candles
      WHERE symbol = $1 AND bucket_sec >= $2
      ORDER BY bucket_sec ASC`,
    [symbol.toUpperCase(), startSec],
  );
  if (!rows.length) return [];

  const buckets = new Map<number, Candle>();
  const bucketInterval = Object.keys(INTERVAL_SECONDS).find(key => INTERVAL_SECONDS[key] === intervalSec) ?? "1h";
  for (const row of rows) {
    const time = candleBucket(Number(row.bucket_sec), bucketInterval);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    if (![time, open, high, low, close].every(Number.isFinite) || Math.min(open, high, low, close) <= 0) continue;
    const existing = buckets.get(time);
    if (!existing) {
      buckets.set(time, { time, open, high, low, close, volume: 0 });
      continue;
    }
    existing.high = Math.max(existing.high, high);
    existing.low = Math.min(existing.low, low);
    existing.close = close;
  }

  return [...buckets.values()].sort((a, b) => a.time - b.time).slice(-limit);
}

function buildCandlesFromCrossReference(
  baseCandles: Candle[],
  quoteCandles: Candle[],
  limit: number,
): Candle[] {
  const quoteByTime = new Map(quoteCandles.map((candle) => [Number(candle.time), candle]));
  const derived: Candle[] = [];
  for (const base of baseCandles) {
    const quote = quoteByTime.get(Number(base.time));
    if (!quote || quote.open <= 0 || quote.high <= 0 || quote.low <= 0 || quote.close <= 0) continue;
    const open = base.open / quote.open;
    const close = base.close / quote.close;
    const high = Math.max(open, close, base.high / quote.low);
    const low = Math.min(open, close, base.low / quote.high);
    if (![open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    derived.push({ time: Number(base.time), open, high, low, close, volume: 0 });
  }
  return derived.slice(-limit);
}

/* ── 1. Own trades → OHLCV candles ──────────────────────────────────────────── */
async function buildCandlesFromOwnTrades(
  symbol: string,
  intervalSec: number,
  limit: number,
): Promise<Candle[]> {
  const interval = Object.keys(INTERVAL_SECONDS).find(key => INTERVAL_SECONDS[key] === intervalSec) ?? "1h";
  return fetchExecutedCandleRanges(symbol, interval, limit);
}

/* ── 2. OKX public candles (primary real-data source — not geo-blocked) ─────── */
async function fetchOkxCandles(
  base:     string,
  interval: string,
  limit:    number,
): Promise<Candle[]> {
  const bar = OKX_INTERVAL_MAP[interval] || "1H";
  // OKX max 300 per call; for larger limits make up to 5 paginated calls
  const perPage = 300;
  const pages   = Math.min(5, Math.ceil(limit / perPage));
  const all: Candle[] = [];

  // OKX returns newest-first; to paginate backwards we pass `after` (older timestamp)
  let after = "";
  for (let p = 0; p < pages; p++) {
    const qs = `instId=${base}-USDT&bar=${bar}&limit=${Math.min(perPage, limit - all.length)}${after ? `&after=${after}` : ""}`;
    const res = await fetch(`https://www.okx.com/api/v5/market/candles?${qs}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`OKX candles HTTP ${res.status}`);
    const json = await res.json() as { code: string; msg: string; data: string[][] };
    if (json.code !== "0") throw new Error(`OKX: ${json.msg}`);
    if (!json.data?.length) break;

    const batch = json.data
      .filter(k => k.length >= 6 && Number(k[0]) > 0)
      .map(k => ({
        time:   Math.floor(Number(k[0]) / 1000),
        open:   parseFloat(k[1]),
        high:   parseFloat(k[2]),
        low:    parseFloat(k[3]),
        close:  parseFloat(k[4]),
        volume: parseFloat(k[5]),
      }));

    all.push(...batch);
    if (all.length >= limit || batch.length < perPage) break;
    // next page: `after` = oldest ts in current batch (already newest-first)
    after = json.data[json.data.length - 1]![0];
  }

  // OKX returns newest first — reverse to chronological order and deduplicate
  return all
    .sort((a, b) => a.time - b.time)
    .filter((c, i, arr) => i === 0 || c.time !== arr[i - 1]!.time)
    .slice(-limit);
}

/* ── 3. Binance public klines ─────────────────────────────────────────────────── */
async function fetchBinanceCandles(
  binanceSym: string,
  interval:   string,
  limit:      number,
): Promise<Candle[]> {
  const bInterval = BINANCE_INTERVAL_MAP[interval] || "1h";
  const url = `https://api.binance.com/api/v3/klines?symbol=${binanceSym}&interval=${bInterval}&limit=${limit}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`Binance klines HTTP ${res.status}`);
  const data = await res.json() as number[][];
  return data.map(k => ({
    time:   Math.floor(k[0] / 1000),
    open:   parseFloat(k[1] as unknown as string),
    high:   parseFloat(k[2] as unknown as string),
    low:    parseFloat(k[3] as unknown as string),
    close:  parseFloat(k[4] as unknown as string),
    volume: parseFloat(k[5] as unknown as string),
  }));
}

/* ── 4. Gate.io public candles ─────────────────────────────────────────────────── */
async function fetchGateCandles(
  pair:     string,
  interval: string,
  limit:    number,
): Promise<Candle[]> {
  const gInterval = GATE_INTERVAL_MAP[interval] || "1h";
  const resampling = gInterval !== interval;
  const factor = interval === "1M" ? 31 : Math.ceil((INTERVAL_SECONDS[interval] || 3600) / (INTERVAL_SECONDS[gInterval] || 3600));
  const sourceLimit = resampling ? (limit + 1) * factor : limit;
  const url = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${pair}&interval=${gInterval}&limit=${Math.min(sourceLimit, 1000)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Gate.io candles HTTP ${res.status}`);
  const data = await res.json() as string[][];
  // Format: [ts_sec, quote_vol, close, high, low, open, base_vol, closed]
  const candles = data
    .filter(k => k.length >= 6)
    .map(k => ({
      time:   Number(k[0]),
      open:   parseFloat(k[5]),
      high:   parseFloat(k[3]),
      low:    parseFloat(k[4]),
      close:  parseFloat(k[2]),
      volume: parseFloat(k[6]),
    }))
    .sort((a, b) => a.time - b.time);
  if (!resampling || !candles.length) return candles.slice(-limit);
  // Aggregate genuine smaller bars instead of silently changing the selected
  // candle duration. UTC calendar buckets also align both cross-rate legs.
  const buckets = new Map<number, Candle>();
  for (const candle of candles) {
    const time = candleBucket(candle.time, interval);
    const previous = buckets.get(time);
    if (!previous) buckets.set(time, { ...candle, time });
    else {
      previous.high = Math.max(previous.high, candle.high);
      previous.low = Math.min(previous.low, candle.low);
      previous.close = candle.close;
      previous.volume += candle.volume;
    }
  }
  // The oldest source page can start partway through a completed bucket.
  // Do not represent that truncated observation as a complete historical bar.
  const currentBucket = candleBucket(Math.floor(Date.now() / 1000), interval);
  return [...buckets.values()]
    .filter(candle => candle.time >= candles[0]!.time || candle.time === currentBucket)
    .slice(-limit);
}

async function fetchGateCrossReference(
  base: string, quote: string, interval: string, limit: number,
): Promise<Candle[]> {
  const referenceLeg = async (asset: string) => {
    // Live MATIC pricing already follows polygon-ecosystem-token (POL) in
    // priceUpdater. Use the same migrated reference, not a delisted ticker.
    // This changes reference history only, never order assets or contracts.
    const referenceAsset = asset === "MATIC"
      ? "POL"
      : asset === "1000SATS"
        ? "SATS"
        : CANDLE_PROVIDER_ASSET_ALIASES[asset] ?? asset;
    const priceScale = asset === "1000SATS" ? 1000 : 1;
    // Unit-qualified keys keep a 1000SATS price from contaminating SATS.
    // Numeric prefixes are not stripped generally: 0G is a distinct ticker.
    const key = `gate-reference:${referenceAsset}:unit-${priceScale}/USDT:${interval}:${limit}`;
    const cached = getCached(key);
    if (cached !== null) return cached;
    const raw = await fetchGateCandles(`${referenceAsset}_USDT`, interval, limit);
    const candles = priceScale === 1 ? raw : raw.map(candle => ({
      ...candle, open: candle.open * priceScale, high: candle.high * priceScale,
      low: candle.low * priceScale, close: candle.close * priceScale,
      volume: candle.volume / priceScale,
    }));
    if (isValidCandleSet(candles, Math.min(3, limit))) setCached(key, candles, "gateio-reference");
    return candles;
  };
  // Both legs use the same venue, numeraire and candle boundaries. Neither
  // local executions nor a presumed one-dollar stablecoin peg enter this rate.
  const [baseCandles, quoteCandles] = await Promise.all([
    base === "USDT" ? Promise.resolve(null) : referenceLeg(base),
    referenceLeg(quote),
  ]);
  if (!isValidCandleSet(quoteCandles, Math.min(3, limit))) return [];
  if (baseCandles === null) {
    return quoteCandles.map(candle => ({
      time: candle.time, open: 1 / candle.open, high: 1 / candle.low,
      low: 1 / candle.high, close: 1 / candle.close, volume: 0,
    })).slice(-limit);
  }
  if (!isValidCandleSet(baseCandles, Math.min(3, limit))) return [];
  return buildCandlesFromCrossReference(baseCandles, quoteCandles, limit);
}

/* ── 5. Poloniex public candles ─────────────────────────────────────────────────── */
async function fetchPoloniexCandles(
  poloniexSym: string,
  interval:    string,
  limit:       number,
): Promise<Candle[]> {
  const pInterval = POLONIEX_INTERVAL_MAP[interval] || "HOUR_1";
  const clampedLimit = Math.min(limit, 500);
  const url = `https://api.poloniex.com/markets/${poloniexSym}_USDT/candles?interval=${pInterval}&limit=${clampedLimit}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Poloniex candles HTTP ${res.status}`);
  const data = await res.json() as string[][];
  // Format: [low, high, open, close, amount, qty, buyTakerAmt, buyTakerQty, tradeCount, ts_ms, ...]
  return data
    .filter(k => k.length >= 10 && Number(k[9]) > 0)
    .map(k => ({
      time:   Math.floor(Number(k[9]) / 1000),
      open:   parseFloat(k[2]),
      high:   parseFloat(k[1]),
      low:    parseFloat(k[0]),
      close:  parseFloat(k[3]),
      volume: parseFloat(k[5]),
    }))
    .sort((a, b) => a.time - b.time);
}

function normalizeKrakenAsset(asset: string): string {
  const normalized = asset.toUpperCase();
  if (normalized === "XBT") return "BTC";
  if (normalized === "XDG") return "DOGE";
  return normalized;
}

async function getKrakenPairMap(): Promise<Map<string, string>> {
  if (krakenPairCache && Date.now() - krakenPairCache.ts < PROVIDER_PAIR_LIST_TTL_MS) {
    return krakenPairCache.pairs;
  }
  if (krakenPairPending) return krakenPairPending;

  const pending = (async () => {
    const response = await fetch("https://api.kraken.com/0/public/AssetPairs", {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`Kraken pair-list HTTP ${response.status}`);
    const payload = await response.json() as {
      error?: string[];
      result?: Record<string, { altname?: string; wsname?: string; status?: string }>;
    };
    if (payload.error?.length || !payload.result) {
      throw new Error(`Kraken pair-list failed: ${payload.error?.join(", ") || "invalid response"}`);
    }

    const pairs = new Map<string, string>();
    for (const pair of Object.values(payload.result)) {
      if (pair.status !== "online" || !pair.wsname || !pair.altname) continue;
      const [base, quote] = pair.wsname.split("/");
      if (base && quote) {
        pairs.set(`${normalizeKrakenAsset(base)}/${normalizeKrakenAsset(quote)}`, pair.altname);
      }
    }
    krakenPairCache = { pairs, ts: Date.now() };
    return pairs;
  })();
  krakenPairPending = pending;
  try {
    return await pending;
  } finally {
    if (krakenPairPending === pending) krakenPairPending = null;
  }
}

async function getCoinbasePairSet(): Promise<Set<string>> {
  if (coinbasePairCache && Date.now() - coinbasePairCache.ts < PROVIDER_PAIR_LIST_TTL_MS) {
    return coinbasePairCache.pairs;
  }
  if (coinbasePairPending) return coinbasePairPending;

  const pending = (async () => {
    const response = await fetch("https://api.exchange.coinbase.com/products", {
      headers: { Accept: "application/json", "User-Agent": "OrahDEX-candle-fallback" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`Coinbase product-list HTTP ${response.status}`);
    const products = await response.json() as Array<{
      base_currency?: string; quote_currency?: string; status?: string;
    }>;
    if (!Array.isArray(products)) throw new Error("Coinbase product-list was not an array");

    const pairs = new Set<string>();
    for (const product of products) {
      if (product.status === "online" && product.base_currency && product.quote_currency) {
        pairs.add(`${product.base_currency.toUpperCase()}/${product.quote_currency.toUpperCase()}`);
      }
    }
    coinbasePairCache = { pairs, ts: Date.now() };
    return pairs;
  })();
  coinbasePairPending = pending;
  try {
    return await pending;
  } finally {
    if (coinbasePairPending === pending) coinbasePairPending = null;
  }
}

function resampleProviderCandles(candles: Candle[], targetInterval: string, limit: number): Candle[] {
  const ordered = [...candles].sort((a, b) => a.time - b.time);
  if (!ordered.length) return [];
  const buckets = new Map<number, Candle>();
  for (const candle of ordered) {
    const time = candleBucket(candle.time, targetInterval);
    const previous = buckets.get(time);
    if (!previous) buckets.set(time, { ...candle, time });
    else {
      previous.high = Math.max(previous.high, candle.high);
      previous.low = Math.min(previous.low, candle.low);
      previous.close = candle.close;
      previous.volume += candle.volume;
    }
  }

  const firstTime = ordered[0]!.time;
  const firstBucket = candleBucket(firstTime, targetInterval);
  const currentBucket = candleBucket(Math.floor(Date.now() / 1000), targetInterval);
  return [...buckets.values()]
    .filter(candle =>
      candle.time > firstBucket ||
      (candle.time === firstBucket && firstTime === firstBucket) ||
      candle.time === currentBucket,
    )
    .slice(-limit);
}

async function fetchKrakenMarketCandles(
  base: string, quote: string, interval: string, limit: number,
): Promise<Candle[]> {
  const providerBase = CANDLE_PROVIDER_ASSET_ALIASES[base] ?? base;
  const normalizedBase = normalizeKrakenAsset(providerBase);
  const normalizedQuote = normalizeKrakenAsset(quote);
  const cacheKey = `kraken:${normalizedBase}/${normalizedQuote}:${interval}:${limit}`;
  const cached = fallbackCandleCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < FALLBACK_CANDLE_TTL_MS) return cached.data;
  const pending = fallbackCandlePending.get(cacheKey);
  if (pending) return pending;

  const request = (async () => {
    const pair = (await getKrakenPairMap()).get(`${normalizedBase}/${normalizedQuote}`);
    if (!pair) return [];
    const granularity = KRAKEN_INTERVAL_MAP[interval] ?? KRAKEN_INTERVAL_MAP["1h"]!;
    const url = `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(pair)}&interval=${granularity.minutes}`;
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`Kraken OHLC HTTP ${response.status}`);
    const payload = await response.json() as {
      error?: string[];
      result?: Record<string, unknown>;
    };
    if (payload.error?.length || !payload.result) {
      throw new Error(`Kraken OHLC failed: ${payload.error?.join(", ") || "invalid response"}`);
    }
    const rows = Object.entries(payload.result)
      .find(([key, value]) => key !== "last" && Array.isArray(value))?.[1] as unknown[] | undefined;
    const sourceCandles = (rows ?? [])
      .filter((row): row is unknown[] => Array.isArray(row) && row.length >= 7)
      .map(row => ({
        time: Number(row[0]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[6]),
      }))
      .filter(candle =>
        Number.isFinite(candle.time) &&
        Number.isFinite(candle.volume) && candle.volume >= 0 &&
        [candle.open, candle.high, candle.low, candle.close].every(value => Number.isFinite(value) && value > 0),
      )
      .sort((a, b) => a.time - b.time);
    const candles = granularity.source === interval
      ? sourceCandles.slice(-limit)
      : resampleProviderCandles(sourceCandles, interval, limit);
    if (candles.length) fallbackCandleCache.set(cacheKey, { data: candles, ts: Date.now() });
    return candles;
  })();

  fallbackCandlePending.set(cacheKey, request);
  try {
    return await request;
  } finally {
    fallbackCandlePending.delete(cacheKey);
  }
}

async function fetchCoinbaseMarketCandles(
  base: string, quote: string, interval: string, limit: number,
): Promise<Candle[]> {
  const normalizedBase = base.toUpperCase();
  const normalizedQuote = quote.toUpperCase();
  const cacheKey = `coinbase:${normalizedBase}/${normalizedQuote}:${interval}:${limit}`;
  const cached = fallbackCandleCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < FALLBACK_CANDLE_TTL_MS) return cached.data;
  const pending = fallbackCandlePending.get(cacheKey);
  if (pending) return pending;

  const request = (async () => {
    const pairs = await getCoinbasePairSet();
    const pair = `${normalizedBase}/${normalizedQuote}`;
    if (!pairs.has(pair)) return [];
    const product = `${normalizedBase}-${normalizedQuote}`;
    const granularity = COINBASE_INTERVAL_MAP[interval] ?? COINBASE_INTERVAL_MAP["1h"]!;
    const url = `https://api.exchange.coinbase.com/products/${encodeURIComponent(product)}/candles?granularity=${granularity.seconds}`;
    const response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "OrahDEX-candle-fallback" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`Coinbase candles HTTP ${response.status}`);
    const rows = await response.json() as number[][];
    if (!Array.isArray(rows)) throw new Error("Coinbase candles response was not an array");
    const sourceCandles = rows
      .filter(row => Array.isArray(row) && row.length >= 6)
      .map(([time, low, high, open, close, volume]) => ({
        time: Number(time),
        open: Number(open),
        high: Number(high),
        low: Number(low),
        close: Number(close),
        volume: Number(volume),
      }))
      .filter(candle =>
        Number.isFinite(candle.time) &&
        Number.isFinite(candle.volume) && candle.volume >= 0 &&
        [candle.open, candle.high, candle.low, candle.close].every(value => Number.isFinite(value) && value > 0),
      )
      .sort((a, b) => a.time - b.time);
    const candles = granularity.source === interval
      ? sourceCandles.slice(-limit)
      : resampleProviderCandles(sourceCandles, interval, limit);
    if (candles.length) fallbackCandleCache.set(cacheKey, { data: candles, ts: Date.now() });
    return candles;
  })();

  fallbackCandlePending.set(cacheKey, request);
  try {
    return await request;
  } finally {
    fallbackCandlePending.delete(cacheKey);
  }
}

async function fetchVerifiedFallbackCandles(
  base: string, quote: string, interval: string, limit: number,
): Promise<{ candles: Candle[]; source: string } | null> {
  const providers = [
    { name: "kraken", fetch: fetchKrakenMarketCandles },
    { name: "coinbase", fetch: fetchCoinbaseMarketCandles },
  ];
  const minRequired = Math.min(3, limit);
  for (const provider of providers) {
    try {
      const direct = await provider.fetch(base, quote, interval, limit);
      if (isValidCandleSet(direct, minRequired)) {
        return { candles: direct, source: provider.name };
      }

      const inverse = await provider.fetch(quote, base, interval, limit);
      if (isValidCandleSet(inverse, minRequired)) {
        return {
          candles: inverse.map(candle => ({
            time: candle.time,
            open: 1 / candle.open,
            high: 1 / candle.low,
            low: 1 / candle.high,
            close: 1 / candle.close,
            volume: 0,
          })),
          source: `${provider.name}-inverse`,
        };
      }

      const [baseUsd, quoteUsd] = await Promise.all([
        provider.fetch(base, "USD", interval, limit),
        provider.fetch(quote, "USD", interval, limit),
      ]);
      if (isValidCandleSet(baseUsd, minRequired) && isValidCandleSet(quoteUsd, minRequired)) {
        const candles = buildCandlesFromCrossReference(baseUsd, quoteUsd, limit);
        if (isValidCandleSet(candles, minRequired)) {
          return { candles, source: `${provider.name}-cross-reference` };
        }
      }
    } catch (err) {
      logger.debug({ err, base, quote, provider: provider.name }, "Alternative candle source unavailable");
    }
  }
  return null;
}

/* ── Bitfinex symbol map (our base → Bitfinex pair suffix, no t-prefix) ─────── */
const BITFINEX_SYM: Record<string, string> = {
  BTC:"BTCUSD", ETH:"ETHUSD", XRP:"XRPUSD", LTC:"LTCUSD",
  BCH:"BCHUSD", EOS:"EOSUSD", XLM:"XLMUSD", DASH:"DSHUSD",
  ZEC:"ZECUSD", XMR:"XMRUSD", DOGE:"DOGEUSD", NEO:"NEOUSD",
  LINK:"LINKUSD", ADA:"ADAUSD", DOT:"DOTUSD", SOL:"SOLUSD",
  ATOM:"ATOMUSD", AVAX:"AVAXUSD", MATIC:"MATICUSD", UNI:"UNIUSD",
  AAVE:"AAVEUSD", MKR:"MKRUSD", SNX:"SNXUSD", COMP:"COMPUSD",
  CRV:"CRVUSD", GRT:"GRTUSD", ENJ:"ENJUSD", SAND:"SANDUSD",
  MANA:"MANAUSD", THETA:"THETAUSD", FTM:"FTMUSD", NEAR:"NEARUSD",
  ALGO:"ALGOUSD", VET:"VETUSD", HBAR:"HBARUSD", AXS:"AXSUSD",
  GALA:"GALAUSD", APE:"APEUSD", IMX:"IMXUSD", OP:"OPUSD",
  ARB:"ARBUSD", APT:"APTUSD", SUI:"SUIUSD", TIA:"TIAUSD",
  INJ:"INJUSD", RUNE:"RUNEUSD", ZIL:"ZILUSD", FIL:"FILUSD",
  SUSHI:"SUSHIUSD", CHZ:"CHZUSD", FLOW:"FLOWUSD", KSM:"KSMUSD",
  OCEAN:"OCEANUSD", STORJ:"STORJUSD", XTZ:"XTZUSD", WAVES:"WAVESUSD",
  KAVA:"KAVAUSD", TON:"TONUSD", PENDLE:"PENDLEUSD",
};

/* ── Bitfinex public candles — free, up to 10 000 daily candles per call ─────── */
async function fetchBitfinexHistory(base: string): Promise<Candle[]> {
  const pair = BITFINEX_SYM[base];
  if (!pair) return [];
  const url = `https://api-pub.bitfinex.com/v2/candles/trade:1D:t${pair}/hist?limit=10000&sort=1`;
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(18_000),
  });
  if (!res.ok) throw new Error(`Bitfinex history HTTP ${res.status}`);
  const data = await res.json() as number[][];
  if (!Array.isArray(data) || data.length < 3) throw new Error("Bitfinex returned empty history");
  // Format: [MTS_ms, OPEN, CLOSE, HIGH, LOW, VOLUME]
  return data
    .filter(k => Array.isArray(k) && k.length >= 6 && k[0] > 0 && k[1] > 0)
    .map(k => ({
      time:   Math.floor(k[0] / 1000),
      open:   k[1],
      close:  k[2],
      high:   k[3],
      low:    k[4],
      volume: Math.abs(k[5] ?? 0), // volume can be negative on Bitfinex (sell side)
    }))
    .sort((a, b) => a.time - b.time);
}

/* ── 6-hour cache for full history (static data changes very slowly) ─────────── */
interface HistoryCacheEntry { data: Candle[]; ts: number; includesOrderbook: boolean }
const historyCache = new Map<string, HistoryCacheEntry>();
const HISTORY_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const HISTORY_CACHE_MAX_ENTRIES = 24;

function setHistoryCache(key: string, entry: HistoryCacheEntry): void {
  historyCache.delete(key);
  historyCache.set(key, entry);
  while (historyCache.size > HISTORY_CACHE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [candidate, value] of historyCache) {
      if (value.ts < oldestTs) {
        oldestTs = value.ts;
        oldestKey = candidate;
      }
    }
    if (oldestKey === undefined) break;
    historyCache.delete(oldestKey);
  }
}

/**
 * fetchFullHistoryCandles — returns A-to-Z OHLCV for a symbol:
 *   1. Bitfinex daily candles from 2013+ (up to 10 000 candles, free, no key)
 *   2. OKX daily candles paginated (up to 1500 = ~4 years) — for coins not on Bitfinex
 *   3. Gate.io daily (fallback for obscure pairs)
 *   4. Synthetic random walk anchored to lastPrice
 *
 * Results are cached for 6 hours — historical data barely changes.
 */
export async function fetchFullHistoryCandles(
  symbol:    string,
  lastPrice: number,
): Promise<Candle[]> {
  const cacheKey = `history:${symbol}`;
  const cached = historyCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < HISTORY_TTL_MS) {
    return cached.includesOrderbook
      ? cached.data.map((candle) => ({ ...candle }))
      : pinLastCandle([...cached.data], lastPrice);
  }

  const parts = symbol.split("/");
  const base  = parts[0]?.toUpperCase() ?? "";

  /* 1. Bitfinex — full daily history from inception (2013+ for major coins) */
  let merged: Candle[] = [];
  try {
    const bfx = await fetchBitfinexHistory(base);
    if (bfx.length >= 10) {
      merged = bfx;
      logger.info({ symbol, count: merged.length, first: merged[0]?.time }, "Bitfinex full history loaded");
    }
  } catch (err) {
    logger.warn({ err, symbol }, "Bitfinex history failed");
  }

  /* 2. OKX extended daily pagination — for coins not on Bitfinex or to supplement */
  if (merged.length < 10 && !OKX_SKIP_PAIRS.has(base)) {
    try {
      const okx = await fetchOkxCandles(base, "1d", 1500);
      if (okx.length >= 5) {
        if (merged.length >= 10) {
          // Stitch: Bitfinex historical + OKX recent (OKX is more precise for recent data)
          const cutoff = okx[0]!.time;
          const pre = merged.filter(c => c.time < cutoff);
          merged = [...pre, ...okx]
            .sort((a, b) => a.time - b.time)
            .filter((c, i, arr) => i === 0 || c.time !== arr[i - 1]!.time);
        } else {
          merged = okx;
        }
        logger.info({ symbol, count: merged.length, source: "okx+bfx" }, "OKX extended history");
      }
    } catch (_) {}
  }

  /* 3. Gate.io — fallback for obscure pairs not on Bitfinex/OKX */
  if (merged.length < 5) {
    try {
      const gate = await fetchGateCandles(`${base}_USDT`, "1d", 1000);
      if (gate.length >= 5) merged = gate;
    } catch (_) {}
  }

  let includesOrderbook = false;
  try {
    const quoteCandles = await buildCandlesFromOrderbookSnapshots(symbol, 86_400, 30);
    if (quoteCandles.length) {
      const quoteDays = new Set(quoteCandles.map((candle) => candle.time));
      merged = [
        ...merged.filter((candle) => !quoteDays.has(candle.time)),
        ...quoteCandles,
      ].sort((a, b) => a.time - b.time);
      includesOrderbook = true;
    }
  } catch (err) {
    logger.warn({ err, symbol }, "Order-book daily candle history unavailable");
  }

  // Keep sparse real history rather than inventing price movements.
  if (merged.length === 0) {
    logger.warn({ symbol }, "Historical candle sources unavailable");
    return [];
  }

  setHistoryCache(cacheKey, { data: merged, ts: Date.now(), includesOrderbook });
  logger.info({ symbol, total: merged.length }, "Full history assembled");
  return includesOrderbook
    ? merged.map((candle) => ({ ...candle }))
    : pinLastCandle([...merged], lastPrice);
}

/* ── Resample daily candles into weekly or monthly OHLCV bars ────────────────── */
export function resampleCandles(candles: Candle[], targetInterval: '1w' | '1M'): Candle[] {
  if (!candles.length) return candles;

  const bucketKey = (ts: number): string => {
    const d = new Date(ts * 1000);
    if (targetInterval === '1M') {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    }
    /* Weekly: Monday-aligned */
    const dow  = d.getUTCDay(); // 0=Sun
    const diff = dow === 0 ? -6 : 1 - dow;
    const mon  = new Date(d.getTime() + diff * 86_400_000);
    return `${mon.getUTCFullYear()}-${String(mon.getUTCMonth() + 1).padStart(2, '0')}-${String(mon.getUTCDate()).padStart(2, '0')}`;
  };

  const startTs = (ts: number): number => {
    const d = new Date(ts * 1000);
    if (targetInterval === '1M') {
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
    }
    const dow  = d.getUTCDay();
    const diff = dow === 0 ? -6 : 1 - dow;
    return Math.floor((d.getTime() + diff * 86_400_000) / 1000 / 86_400) * 86_400;
  };

  type Bar = { time: number; open: number; high: number; low: number; close: number; volume: number };
  const buckets = new Map<string, Bar>();

  for (const c of candles) {
    const key = bucketKey(c.time);
    const b   = buckets.get(key);
    if (!b) {
      buckets.set(key, { time: startTs(c.time), open: c.open, high: c.high, low: c.low, close: c.close, volume: (c as any).volume ?? 0 });
    } else {
      if (c.high > b.high) b.high = c.high;
      if (c.low  < b.low)  b.low  = c.low;
      b.close   = c.close;
      b.volume += (c as any).volume ?? 0;
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.time - b.time) as unknown as Candle[];
}

/* ── Pin the last candle's close to the live price ──────────────────────────── */
function pinLastCandle(candles: Candle[], lastPrice: number, interval = "1h"): Candle[] {
  if (!candles.length || !(lastPrice > 0)) return candles;
  const last = candles[candles.length - 1]!;
  // Do not apply today's quote to a candle from an earlier time bucket.
  if (candleBucket(last.time, interval) !== candleBucket(Math.floor(Date.now() / 1000), interval)) return candles;
  candles[candles.length - 1] = {
    ...last,
    close: lastPrice,
    high:  Math.max(last.high, lastPrice),
    low:   Math.min(last.low,  lastPrice),
  };
  return candles;
}

/* ── Validate that a candle array looks like real price data ─────────────────── */
function isValidCandleSet(candles: Candle[], minCount: number): boolean {
  if (candles.length < minCount) return false;
  // Genuine stablecoin feeds can be flat. Validate the actual OHLC structure,
  // rather than requiring market movement that may never have happened.
  return candles.every(candle =>
    Number.isFinite(candle.time) && candle.time > 0 &&
    [candle.open, candle.high, candle.low, candle.close].every(value => Number.isFinite(value) && value > 0) &&
    candle.high >= Math.max(candle.open, candle.close) &&
    candle.low <= Math.min(candle.open, candle.close) &&
    candle.low <= candle.high
  );
}

/* ── Main export ───────────────────────────────────────────────────────────────── */
export async function fetchRealCandles(
  symbol:    string,
  lastPrice: number,
  interval:  string,
  limit:     number,
  onSource?: (source: string) => void,
  ownCandlesOverride?: Candle[],
  referenceOnly = false,
): Promise<Candle[]> {
  const cacheKey = `${symbol}:${interval}:${limit}${referenceOnly ? ":reference" : ""}`;
  const cached   = getCached(cacheKey);
  if (cached !== null) {
    const source = candleSourceCache.get(cacheKey) ?? "unknown";
    if (cached.length > 0) {
      onSource?.(source);
      if (source === "coingecko" || source === "orderbook-snapshots" || source === "cross-reference") {
        return cached.map((candle) => ({ ...candle }));
      }
      return pinLastCandle([...cached.slice(0, -1), { ...cached[cached.length - 1]! }], lastPrice, interval);
    }
    // Older server instances cached empty results for the full positive-cache
    // TTL. Drop those entries so a transient provider outage can recover now.
    candleCache.delete(cacheKey);
    candleSourceCache.delete(cacheKey);
  }

  const stale = getStaleCached(cacheKey);
  if (stale && Date.now() < (candleRefreshBackoff.get(cacheKey) ?? 0)) {
    onSource?.(stale.source);
    return stale.data.slice(-limit).map((candle) => ({ ...candle }));
  }
  const retryAt = emptyCandleRetryCache.get(cacheKey);
  if (retryAt !== undefined) {
    if (Date.now() < retryAt) {
      onSource?.("none");
      return [];
    }
    emptyCandleRetryCache.delete(cacheKey);
  }

  const parts     = symbol.split("/");
  const base      = parts[0]?.toUpperCase() ?? "";
  const quote     = parts[1]?.toUpperCase() ?? "";
  const providerBase = CANDLE_PROVIDER_ASSET_ALIASES[base] ?? base;
  const isUsdtPair = quote === "USDT" && base.length > 0;
  const minRequired = Math.min(3, limit);

  // ── 1. Own trades (sovereign source of truth) ──────────────────────────────
  try {
    const intervalSec = INTERVAL_SECONDS[interval] || 3600;
    const ownCandles  = referenceOnly ? [] : ownCandlesOverride ?? await buildCandlesFromOwnTrades(symbol, intervalSec, limit);
    if (isValidCandleSet(ownCandles, minRequired)) {
      setCached(cacheKey, ownCandles, "orahdex-trades");
      onSource?.("orahdex-trades");
      return pinLastCandle(ownCandles, lastPrice, interval);
    }
  } catch (err) {
    logger.warn({ err, symbol }, "Own-trades candle build failed");
  }

  // ── 2. First-party live order-book quotes, never reported as traded volume ──
  try {
    const intervalSec = INTERVAL_SECONDS[interval] || 3600;
    const quoteCandles = referenceOnly ? [] : await buildCandlesFromOrderbookSnapshots(symbol, intervalSec, limit);
    if (isValidCandleSet(quoteCandles, minRequired)) {
      setCached(cacheKey, quoteCandles, "orderbook-snapshots");
      onSource?.("orderbook-snapshots");
      return quoteCandles;
    }
    if (quoteCandles.length > 0) {
      logger.debug(
        { symbol, interval, count: quoteCandles.length, minRequired },
        "Order-book candle observations are too sparse; trying external reference history",
      );
    }
  } catch (err) {
    logger.warn({ err, symbol }, "Order-book candle history unavailable");
  }

  // ── 3. OKX (primary external history source — global, not geo-blocked) ─────
  if (isUsdtPair && !OKX_SKIP_PAIRS.has(providerBase)) {
    try {
      const candles = await fetchOkxCandles(providerBase, interval, limit);
      if (isValidCandleSet(candles, minRequired)) {
        setCached(cacheKey, candles, "okx");
        onSource?.("okx");
        logger.debug({ symbol, count: candles.length, source: "okx" }, "Candles from OKX");
        return pinLastCandle(candles, lastPrice, interval);
      }
    } catch (err) {
      logger.warn({ err, symbol }, "OKX candle fetch failed — trying Binance");
    }
  }

  // ── 3. Binance (works from some regions; try as secondary) ─────────────────
  if (isUsdtPair && BINANCE_USDT_PAIRS.has(base)) {
    try {
      const candles = await fetchBinanceCandles(`${providerBase}USDT`, interval, limit);
      if (isValidCandleSet(candles, minRequired)) {
        setCached(cacheKey, candles, "binance");
        onSource?.("binance");
        logger.debug({ symbol, count: candles.length, source: "binance" }, "Candles from Binance");
        return pinLastCandle(candles, lastPrice, interval);
      }
    } catch (err) {
      logger.warn({ err, symbol }, "Binance candle fetch failed — trying Gate.io");
    }
  }

  // ── 4. Gate.io (broad coverage, USDT pairs, not geo-blocked) ───────────────
  if (isUsdtPair) {
    try {
      const candles = await fetchGateCandles(`${providerBase}_USDT`, interval, limit);
      if (isValidCandleSet(candles, minRequired)) {
        setCached(cacheKey, candles, "gateio");
        onSource?.("gateio");
        logger.debug({ symbol, count: candles.length, source: "gateio" }, "Candles from Gate.io");
        return pinLastCandle(candles, lastPrice, interval);
      }
    } catch (err) {
      logger.warn({ err, symbol }, "Gate.io candle fetch failed — trying Poloniex");
    }
  }

  // ── 5. Poloniex (for coins with different tickers, e.g. BSV → BCHSV) ────────
  if (isUsdtPair && POLONIEX_SYMBOL_MAP[base]) {
    try {
      const candles = await fetchPoloniexCandles(POLONIEX_SYMBOL_MAP[base]!, interval, limit);
      if (isValidCandleSet(candles, minRequired)) {
        setCached(cacheKey, candles, "poloniex");
        onSource?.("poloniex");
        logger.debug({ symbol, count: candles.length, source: "poloniex" }, "Candles from Poloniex");
        return pinLastCandle(candles, lastPrice, interval);
      }
    } catch (err) {
      logger.warn({ err, symbol }, "Poloniex candle fetch failed");
    }
  }

  // Gate.io lists many direct crypto-cross markets (for example AAVE_ETH).
  // Query that exact pair before using CoinGecko as a broader reference feed.
  if (quote && quote !== "USDT") {
    try {
      const candles = await fetchGateCandles(`${base}_${quote}`, interval, limit);
      if (isValidCandleSet(candles, minRequired)) {
        setCached(cacheKey, candles, "gateio");
        onSource?.("gateio");
        logger.debug({ symbol, count: candles.length, source: "gateio-cross" }, "Cross-pair candles from Gate.io");
        return pinLastCandle(candles, lastPrice, interval);
      }
    } catch (err) {
      logger.debug({ symbol, err }, "Gate.io cross-pair candles unavailable");
    }
  }

  // A shared venue keeps both reference legs on the same UTC boundaries.
  // Mixing independent feeds can leave daily/monthly crosses with no aligned
  // bars, even though each asset has genuine, available history.
  const stableQuotes = new Set(["USD", "USDT", "USDC", "BUSD", "TUSD", "USDD", "DAI", "FDUSD"]);
  const isCryptoCross = Boolean(base && quote && !stableQuotes.has(quote) && !stableQuotes.has(base));
  const bundledReference = base === "1000SATS" || quote === "1000SATS";
  if ((quote === "TUSD" || quote === "USDD" || isCryptoCross) && base && base !== quote) {
    try {
      const candles = await fetchGateCrossReference(base, quote, interval, limit);
      if (isValidCandleSet(candles, minRequired)) {
        setCached(cacheKey, candles, "cross-reference");
        onSource?.("cross-reference");
        return candles;
      }
    } catch (err) {
      logger.debug({ err, symbol }, "Aligned cross-reference history unavailable");
    }
  }

  // Kraken and Coinbase cover exact spot pairs missing from the primary feeds.
  // If only USD legs exist, derive the requested cross from aligned candles
  // instead of assuming USD and USDT have identical prices.
  try {
    const fallback = await fetchVerifiedFallbackCandles(base, quote, interval, limit);
    if (fallback && isValidCandleSet(fallback.candles, minRequired)) {
      const candles = fallback.candles.slice(-limit);
      setCached(cacheKey, candles, fallback.source);
      onSource?.(fallback.source);
      return fallback.source.endsWith("cross-reference")
        ? candles
        : pinLastCandle(candles, lastPrice, interval);
    }
  } catch (err) {
    logger.debug({ err, symbol }, "Verified alternative candle sources unavailable");
  }

  // Known non-USDT markets can use genuine CoinGecko OHLC as a reference
  // source when OrahDEX has no executions. Direct exchange feeds above take
  // precedence; reference candles are labeled separately in the chart.
  const coinId = await resolveCoinGeckoId(base);
  const vsCurrency = COINGECKO_VS_CURRENCY[quote];
  // Bundled units need a verified conversion, not an ambiguous per-token feed.
  if (coinId && vsCurrency && !bundledReference) {
    const days: "1" | "30" | "365" =
      ["1m", "3m", "5m", "15m", "30m", "1h"].includes(interval) ? "1" :
      ["1d", "3d", "1w", "1M"].includes(interval) ? "365" : "30";
    try {
      let candles: Candle[];
      try {
        candles = await fetchCoinGeckoOhlc(coinId, vsCurrency, days);
      } catch (err) {
        if (days !== "365") throw err;
        logger.warn({ err, symbol }, "Long-range CoinGecko candles unavailable; trying shorter reference history");
        candles = await fetchCoinGeckoOhlc(coinId, vsCurrency, "30");
      }
      if (isValidCandleSet(candles, minRequired)) {
        const result = candles.slice(-limit);
        setCached(cacheKey, result, "coingecko");
        onSource?.("coingecko");
        return result;
      }
    } catch (err) {
      logger.warn({ err, symbol, coinId, vsCurrency, days }, "CoinGecko reference candles unavailable");
    }
  }

  // Derive a genuine cross-rate reference series when the exact pair is not
  // listed by a candle provider but both assets have candles against USDT.
  if (isCryptoCross && !bundledReference) {
    try {
      let baseSource = "", quoteSource = "";
      const [baseCandles, quoteCandles] = await Promise.all([
        fetchRealCandles(`${base}/USDT`, 0, interval, limit, source => { baseSource = source; }, undefined, true),
        fetchRealCandles(`${quote}/USDT`, 0, interval, limit, source => { quoteSource = source; }, undefined, true),
      ]);
      // CoinGecko's USDT fallback is USD-denominated; never divide it by
      // an exchange's USDT series as though their numeraires were identical.
      if ((baseSource === "coingecko") !== (quoteSource === "coingecko")) {
        throw new Error("Reference legs use different quote currencies");
      }
      const crossCandles = buildCandlesFromCrossReference(baseCandles, quoteCandles, limit);
      if (isValidCandleSet(crossCandles, minRequired)) {
        setCached(cacheKey, crossCandles, "cross-reference");
        onSource?.("cross-reference");
        return crossCandles;
      }
    } catch (err) {
      logger.debug({ err, symbol }, "Cross-reference candles unavailable");
    }
  }

  const staleFallback = getStaleCached(cacheKey);
  if (staleFallback) {
    candleRefreshBackoff.set(cacheKey, Date.now() + CACHE_TTL_MS);
    onSource?.(staleFallback.source);
    return staleFallback.data.slice(-limit).map((candle) => ({ ...candle }));
  }

  logger.warn({ symbol, interval }, "Real candle sources unavailable — returning no history");
  // Do not put an empty provider failure in the normal 60-second candle cache:
  // the chart polls every 30 seconds and otherwise can remain blank after one
  // transient outage. A short retry dampens duplicate requests only.
  cacheEmptyCandleRetry(cacheKey);
  onSource?.("none");
  return [];
}
