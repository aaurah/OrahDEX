const GITHUB_PAGES_ORIGIN = "https://aaurah.github.io";
const PAGES_PREVIEW_SUFFIX = ".orahdex-preview.pages.dev";
const KRAKEN_API = "https://api.kraken.com";
const CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 24;
const cache = new Map();

const PUBLIC_STATIC_PATHS = new Set(["/api/health", "/api/healthz", "/api/ping"]);
const MARKET_COLLECTION_PATH = "/api/markets";
const MARKET_CATALOG_PATH = /^\/api\/markets\/(?:count|search|catalog)$/;
const MARKET_DETAIL_PATH = /^\/api\/markets\/(?!(?:count|search|catalog)$)[^/]+$/;
const MARKET_DATA_PATH = /^\/api\/markets\/[^/]+\/(ticker|candles|history|trades)$/;
const BLOCKED_BOOK_PATH = /^\/api\/markets\/[^/]+\/orderbook$/;

function getAllowedOrigin(origin) {
  if (!origin) return null;
  if (origin === GITHUB_PAGES_ORIGIN) return origin;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "https:" && parsed.hostname.endsWith(PAGES_PREVIEW_SUFFIX)) return origin;
  } catch { /* Reject malformed origins. */ }
  return null;
}

function isPreviewRoute(path) {
  return PUBLIC_STATIC_PATHS.has(path) ||
    path === MARKET_COLLECTION_PATH ||
    MARKET_CATALOG_PATH.test(path) ||
    MARKET_DETAIL_PATH.test(path) ||
    MARKET_DATA_PATH.test(path) ||
    BLOCKED_BOOK_PATH.test(path);
}

function headers(origin) {
  const result = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=5, stale-while-revalidate=0",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "X-Candle-Source, X-Market-Source, X-Data-As-Of",
    Vary: "Origin",
  });
  if (origin) result.set("Access-Control-Allow-Origin", origin);
  return result;
}

function json(body, status, origin, extraHeaders = {}) {
  const responseHeaders = headers(origin);
  for (const [key, value] of Object.entries(extraHeaders)) responseHeaders.set(key, value);
  return Response.json(body, { status, headers: responseHeaders });
}

function fail(message, status, origin) {
  return json({ error: message, previewMode: true, readOnly: true }, status, origin, {
    "Cache-Control": "no-store",
  });
}

function boundedInteger(raw, fallback, min, max) {
  if (raw == null || raw === "") return fallback;
  if (!/^(0|[1-9]\d*)$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function isDecimalString(raw, allowNegative = false) {
  if (typeof raw !== "string") return false;
  return (allowNegative
    ? /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/
    : /^(?:0|[1-9]\d*)(?:\.\d+)?$/).test(raw);
}

function parsePair(raw) {
  let symbol;
  try { symbol = decodeURIComponent(raw).toUpperCase(); }
  catch { return null; }
  const suffix = symbol.endsWith("-PERP") ? "-PERP" : "";
  const pair = (suffix ? symbol.slice(0, -suffix.length) : symbol).replace("-", "/");
  const parts = pair.split("/");
  if (parts.length !== 2 || !parts.every(part => /^[A-Z0-9]{1,20}$/.test(part))) return null;
  return { base: parts[0], quote: parts[1], type: suffix ? "futures" : "spot" };
}

async function fetchJson(url, fetchUpstream = fetch, now = Date.now()) {
  const key = url.toString();
  const saved = cache.get(key);
  if (saved && now - saved.time < CACHE_TTL_MS) return saved.value;
  if (saved) cache.delete(key);
  const response = await fetchUpstream(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("Market provider unavailable");
  const value = await response.json();
  if (Array.isArray(value?.error) && value.error.length > 0) {
    throw new Error("Market provider returned an error");
  }
  if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(key, { time: now, value });
  return value;
}

function normalizeBaseAsset(asset) {
  if (asset === "XBT") return "BTC";
  if (asset === "XDG") return "DOGE";
  return asset;
}

function positiveDecimal(value) {
  return isDecimalString(value) && Number(value) > 0;
}

function formatScaledInteger(value, scale) {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
  if (!scale) return `${negative ? "-" : ""}${digits}`;
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function decimalOperation(left, right, operation) {
  if (!isDecimalString(left, true) || !isDecimalString(right, true)) return null;
  const leftParts = left.replace(/^-/, "").split(".");
  const rightParts = right.replace(/^-/, "").split(".");
  const scale = Math.max(leftParts[1]?.length ?? 0, rightParts[1]?.length ?? 0);
  const toInteger = parts => BigInt(parts[0] + (parts[1] ?? "").padEnd(scale, "0"));
  let a = toInteger(leftParts);
  let b = toInteger(rightParts);
  if (left.startsWith("-")) a = -a;
  if (right.startsWith("-")) b = -b;
  if (operation === "multiply") return formatScaledInteger(a * b, scale * 2);
  return formatScaledInteger(a - b, scale);
}

async function getMarketData(type, fetchUpstream, now) {
  if (type !== "spot") throw new Error("No verified perpetual-market source is configured");
  const [exchange, tickers] = await Promise.all([
    fetchJson(new URL("/0/public/AssetPairs", KRAKEN_API), fetchUpstream, now),
    fetchJson(new URL("/0/public/Ticker", KRAKEN_API), fetchUpstream, now),
  ]);
  if (!exchange?.result || typeof exchange.result !== "object" ||
      !tickers?.result || typeof tickers.result !== "object") {
    throw new Error("Invalid market provider response");
  }
  const tickerByPair = new Map(Object.entries(tickers.result));
  const rows = [];
  for (const [pairId, listing] of Object.entries(exchange.result)) {
    if (listing.status !== "online" || typeof listing.wsname !== "string") continue;
    const [rawBase, quoteAsset] = listing.wsname.split("/");
    if (!rawBase || !quoteAsset) continue;
    const baseAsset = normalizeBaseAsset(rawBase);
    const ticker = tickerByPair.get(pairId);
    const lastPrice = ticker?.c?.[0];
    const openPrice = ticker?.o;
    const high24h = ticker?.h?.[1];
    const low24h = ticker?.l?.[1];
    const baseVolume = ticker?.v?.[1];
    const volumeWeightedPrice = ticker?.p?.[1];
    if (!positiveDecimal(lastPrice) || !positiveDecimal(openPrice) ||
        !positiveDecimal(high24h) || !positiveDecimal(low24h) ||
        !isDecimalString(baseVolume) || !isDecimalString(volumeWeightedPrice)) continue;
    const priceChange24h = decimalOperation(lastPrice, openPrice, "subtract");
    const volume24h = decimalOperation(baseVolume, volumeWeightedPrice, "multiply");
    const priceChangePercent24h = ((Number(lastPrice) - Number(openPrice)) / Number(openPrice) * 100).toFixed(6);
    if (priceChange24h === null || volume24h === null || !Number.isFinite(Number(priceChangePercent24h))) continue;
    rows.push({
      symbol: `${baseAsset}/${quoteAsset}`,
      baseAsset,
      quoteAsset,
      lastPrice,
      priceChange24h,
      priceChangePercent24h: Number(priceChangePercent24h),
      volume24h,
      volumeSource: "24h base volume × 24h volume-weighted average price",
      high24h,
      low24h,
      status: "active",
      type: "spot",
      enabled: true,
      source: "kraken-spot-24h",
      updatedAt: new Date(now).toISOString(),
    });
  }
  return rows;
}

async function getKrakenPair(parsedPair, fetchUpstream, now) {
  const response = await fetchJson(new URL("/0/public/AssetPairs", KRAKEN_API), fetchUpstream, now);
  const match = Object.entries(response?.result ?? {}).find(([, pair]) => {
    if (typeof pair.wsname !== "string") return false;
    const [base, quote] = pair.wsname.split("/");
    return normalizeBaseAsset(base) === parsedPair.base && quote === parsedPair.quote && pair.status === "online";
  });
  return match ? { id: match[0], altname: match[1].altname || match[0] } : null;
}

function decimalInterval(interval) {
  const configurations = {
    "1m": [1, 1], "3m": [1, 3], "5m": [5, 5], "15m": [15, 15],
    "30m": [30, 30], "1h": [60, 60], "2h": [60, 120],
    "4h": [240, 240], "6h": [60, 360], "8h": [240, 480],
    "12h": [240, 720], "1d": [1440, 1440], "3d": [1440, 4320],
    "1w": [10080, 10080],
  };
  const [sourceMinutes, targetMinutes] = configurations[interval] ?? [];
  if (!sourceMinutes) return null;
  return { sourceMinutes, targetMinutes, aggregate: sourceMinutes !== targetMinutes };
}

function aggregateCandles(candles, targetMinutes) {
  const periodSeconds = targetMinutes * 60;
  const groups = new Map();
  for (const candle of candles) {
    const bucket = Math.floor(candle.time / periodSeconds) * periodSeconds;
    const current = groups.get(bucket);
    if (!current) groups.set(bucket, { ...candle, time: bucket });
    else {
      current.high = Math.max(current.high, candle.high);
      current.low = Math.min(current.low, candle.low);
      current.close = candle.close;
      current.volume += candle.volume;
    }
  }
  return [...groups.values()].sort((a, b) => a.time - b.time);
}

function normalizeCandle(row) {
  if (!Array.isArray(row) || row.length < 8) return null;
  const [openTime, open, high, low, close, , volume] = row;
  const values = [Number(open), Number(high), Number(low), Number(close), Number(volume)];
  if (!Number.isSafeInteger(Number(openTime)) || values.some(value => !Number.isFinite(value)) ||
      values.slice(0, 4).some(value => value <= 0) || values[4] < 0) return null;
  return {
    time: Math.floor(Number(openTime)),
    open: values[0], high: values[1], low: values[2], close: values[3], volume: values[4],
  };
}

export async function handleRequest(request, fetchUpstream = fetch, now = Date.now()) {
  const incoming = new URL(request.url);
  const originHeader = request.headers.get("Origin");
  const allowedOrigin = getAllowedOrigin(originHeader);
  if (originHeader && !allowedOrigin) return fail("Origin not allowed", 403, null);
  if (["Authorization", "X-API-Key", "X-Admin-Token", "X-Wallet-Auth-Signature"].some(name => request.headers.has(name))) {
    return fail("Credentials are not accepted by the public market preview", 403, allowedOrigin);
  }
  if (!isPreviewRoute(incoming.pathname)) return fail("Preview exposes public market reads only", 403, allowedOrigin);

  if (request.method === "OPTIONS") {
    const method = request.headers.get("Access-Control-Request-Method");
    if (method !== "GET") return fail("Method not allowed", 405, allowedOrigin);
    return new Response(null, { status: 204, headers: headers(allowedOrigin) });
  }
  if (request.method !== "GET") return fail("Method not allowed", 405, allowedOrigin);
  if (BLOCKED_BOOK_PATH.test(incoming.pathname)) {
    return fail("This preview does not provide an order book or tradeable liquidity", 501, allowedOrigin);
  }
  if (PUBLIC_STATIC_PATHS.has(incoming.pathname)) {
    if (incoming.pathname === "/api/ping") return new Response(null, { status: 204, headers: headers(allowedOrigin) });
    try {
      const probe = await fetchUpstream(new URL("/0/public/Time", KRAKEN_API), {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(8_000),
      });
      if (!probe.ok) {
        return fail(`Public market provider health check returned HTTP ${probe.status}`, 503, allowedOrigin);
      }
      const providerHealth = await probe.json();
      if (!providerHealth?.result?.unixtime || providerHealth.error?.length) {
        return fail("Public market provider returned an invalid health response", 503, allowedOrigin);
      }
      return json({
        status: "ok", service: "orahdex-public-market-preview", readOnly: true,
        database: "not used for static market preview",
        sources: { spot: "Kraken public spot market data", futures: "not provided by this preview" },
        timestamp: new Date(now).toISOString(),
      }, 200, allowedOrigin);
    } catch (error) {
      const detail = String(error?.message ?? "unknown").replace(/https?:\/\/\S+/g, "[provider]").slice(0, 100);
      return fail(`Public market-data provider check failed (${error?.name ?? "Error"}: ${detail})`, 503, allowedOrigin);
    }
  }

  const route = incoming.pathname.match(MARKET_DATA_PATH);
  const detail = incoming.pathname.match(MARKET_DETAIL_PATH);
  const routeSymbol = route ? incoming.pathname.split("/").at(-2) : detail?.[0].split("/").at(-1) ?? null;
  const parsedPair = routeSymbol ? parsePair(routeSymbol) : null;
  if (routeSymbol && !parsedPair) return fail("Unsupported market symbol", 400, allowedOrigin);
  const requestedType = incoming.searchParams.get("type");
  const type = parsedPair?.type ?? requestedType ?? "spot";
  if (type !== "spot" && type !== "futures") return fail("Unsupported market type", 400, allowedOrigin);
  if (type === "futures") {
    return fail("This preview provides Kraken spot markets only; no perpetual-market provider is configured.", 501, allowedOrigin);
  }

  try {
    if (incoming.pathname === MARKET_COLLECTION_PATH || MARKET_CATALOG_PATH.test(incoming.pathname)) {
      const isCatalog = incoming.pathname === "/api/markets/catalog";
      const isSearch = incoming.pathname === "/api/markets/search";
      const isCount = incoming.pathname === "/api/markets/count";
      const maxLimit = isCatalog || isSearch ? 500 : 1000;
      const defaultLimit = isCatalog || isSearch ? 100 : 1000;
      const limit = boundedInteger(incoming.searchParams.get("limit"), defaultLimit, 1, maxLimit);
      const offset = boundedInteger(incoming.searchParams.get("offset"), 0, 0, 100_000);
      if (limit === null || offset === null) return fail("Invalid market pagination", 400, allowedOrigin);
      if (requestedType && requestedType !== "spot") {
        return fail("This preview supports verified Kraken spot market data only", 501, allowedOrigin);
      }
      const searchTerm = (incoming.searchParams.get("q") ?? "").trim().toUpperCase();
      if (isSearch && searchTerm.length < 2) return fail("Enter at least two characters to search verified preview markets", 400, allowedOrigin);
      let rows = await getMarketData("spot", fetchUpstream, now);
      const quotes = (incoming.searchParams.get("quoteAssets") ?? "").split(",").filter(Boolean).map(value => value.toUpperCase());
      const quote = (incoming.searchParams.get("quote") ?? "").trim().toUpperCase();
      if (quotes.length) rows = rows.filter(row => quotes.includes(row.quoteAsset));
      if (quote) rows = rows.filter(row => row.quoteAsset === quote);
      if (searchTerm) rows = rows.filter(row =>
        row.baseAsset.includes(searchTerm) || row.quoteAsset.includes(searchTerm) || row.symbol.includes(searchTerm));
      const sourceFilters = (incoming.searchParams.get("sources") ?? "").split(",").filter(Boolean).map(value => value.toLowerCase());
      if (sourceFilters.length) {
        const supportedSources = new Set(["spot", "kraken-spot-24h"]);
        if (sourceFilters.some(source => !supportedSources.has(source))) {
          return fail("This preview has no verified data for the requested venue; only Kraken spot market data is available.", 501, allowedOrigin);
        }
        rows = rows.filter(row => sourceFilters.includes(row.type) || sourceFilters.includes(row.source));
      }
      if (incoming.searchParams.get("pricedOnly") === "true") rows = rows.filter(row => row.lastPrice > 0);
      rows.sort((a, b) => a.symbol.localeCompare(b.symbol));
      if (isCount) {
        return json({
          count: rows.length,
          activeExchangePairs: rows.length,
          totalExchangePairs: rows.length,
          source: "kraken-public-spot-listings",
          readOnly: true,
        }, 200, allowedOrigin);
      }
      if (isCatalog || isSearch) {
        const page = rows.slice(offset, offset + limit);
        return json({
          items: page,
          total: rows.length,
          limit,
          offset,
          hasMore: offset + page.length < rows.length,
          source: "kraken-public-spot-listings",
          readOnly: true,
        }, 200, allowedOrigin, { "X-Market-Source": "kraken-public-spot-24h" });
      }
      return json(rows.slice(offset, offset + limit), 200, allowedOrigin, { "X-Market-Source": "kraken-public-spot-24h" });
    }

    if (route?.[1] === "candles" || route?.[1] === "history") {
      const interval = route[1] === "history" ? "1d" : (incoming.searchParams.get("interval") ?? "1h");
      const intervalConfig = decimalInterval(interval);
      if (!intervalConfig) return fail("This provider does not support the requested chart interval", 501, allowedOrigin);
      const limit = boundedInteger(incoming.searchParams.get("limit"), 200, 1, 1000);
      if (limit === null) return fail("Invalid chart range", 400, allowedOrigin);
      const pair = await getKrakenPair(parsedPair, fetchUpstream, now);
      if (!pair) return fail("This pair is not listed by the preview market provider", 404, allowedOrigin);
      const query = new URLSearchParams({ pair: pair.altname, interval: String(intervalConfig.sourceMinutes) });
      const response = await fetchJson(new URL(`/0/public/OHLC?${query}`, KRAKEN_API), fetchUpstream, now);
      const providerCandles = response?.result?.[pair.altname] ?? response?.result?.[pair.id];
      if (!Array.isArray(providerCandles)) return fail("Chart provider returned invalid data", 502, allowedOrigin);
      const candles = providerCandles.map(normalizeCandle).filter(Boolean);
      const outputCandles = intervalConfig.aggregate
        ? aggregateCandles(candles, intervalConfig.targetMinutes)
        : candles;
      return json(outputCandles.slice(-limit), 200, allowedOrigin, {
        "X-Candle-Source": intervalConfig.aggregate
          ? `kraken-spot-public-ohlc-${intervalConfig.sourceMinutes}m-aggregated-${interval}`
          : `kraken-spot-public-ohlc-${interval}`,
        "X-Data-As-Of": new Date(now).toISOString(),
      });
    }

    if (route?.[1] === "trades") {
      const limit = boundedInteger(incoming.searchParams.get("limit"), 100, 1, 1000);
      if (limit === null) return fail("Invalid trade range", 400, allowedOrigin);
      const pair = await getKrakenPair(parsedPair, fetchUpstream, now);
      if (!pair) return fail("This pair is not listed by the preview market provider", 404, allowedOrigin);
      const query = new URLSearchParams({ pair: pair.altname });
      const response = await fetchJson(new URL(`/0/public/Trades?${query}`, KRAKEN_API), fetchUpstream, now);
      const trades = response?.result?.[pair.altname] ?? response?.result?.[pair.id];
      if (!Array.isArray(trades)) return fail("Trade provider returned invalid data", 502, allowedOrigin);
      return json(trades.slice(-limit).reverse().map(trade => ({
        id: String(trade[6]), price: trade[0], quantity: trade[1], amount: trade[1],
        timestamp: Number(trade[2]) * 1000, side: trade[3] === "b" ? "buy" : "sell",
        source: "kraken-spot-public-trades",
      })), 200, allowedOrigin, { "X-Market-Source": "kraken-spot-public-trades" });
    }

    if (route?.[1] === "ticker" || detail) {
      const pair = await getKrakenPair(parsedPair, fetchUpstream, now);
      if (!pair) return fail("This pair is not listed by the preview market provider", 404, allowedOrigin);
      const query = new URLSearchParams({ pair: pair.altname });
      const response = await fetchJson(new URL(`/0/public/Ticker?${query}`, KRAKEN_API), fetchUpstream, now);
      const raw = response?.result?.[pair.altname] ?? response?.result?.[pair.id];
      if (!raw || !positiveDecimal(raw.c?.[0]) || !positiveDecimal(raw.o) ||
          !positiveDecimal(raw.h?.[1]) || !positiveDecimal(raw.l?.[1]) ||
          !isDecimalString(raw.v?.[1]) || !isDecimalString(raw.p?.[1])) {
        return fail("This market is unavailable on the selected public data provider", 404, allowedOrigin);
      }
      const priceChange24h = decimalOperation(raw.c[0], raw.o, "subtract");
      const volume24h = decimalOperation(raw.v[1], raw.p[1], "multiply");
      const priceChangePercent24h = ((Number(raw.c[0]) - Number(raw.o)) / Number(raw.o) * 100).toFixed(6);
      return json({
        symbol: `${parsedPair.base}/${parsedPair.quote}`,
        lastPrice: raw.c[0], priceChange24h,
        priceChangePercent: priceChangePercent24h,
        priceChangePercent24h,
        volume24h, volumeSource: "24h base volume × 24h volume-weighted average price",
        openPrice: raw.o, highPrice: raw.h[1], lowPrice: raw.l[1], volume: volume24h,
        high24h: raw.h[1], low24h: raw.l[1],
        priceSource: "kraken-spot-public-24h",
        updatedAt: new Date(now).toISOString(),
      }, 200, allowedOrigin, { "X-Market-Source": "kraken-spot-public-24h" });
    }
  } catch (error) {
    const detail = String(error?.message ?? "unknown").replace(/https?:\/\/\S+/g, "[provider]").slice(0, 100);
    return fail(`The public market-data provider is unavailable (${error?.name ?? "Error"}: ${detail}); no cached or estimated price was substituted`, 503, allowedOrigin);
  }

  return fail("Unsupported public preview route", 404, allowedOrigin);
}

export function isPublicRead(path) {
  return isPreviewRoute(path);
}

export function resetPreviewCache() {
  cache.clear();
}

export default { fetch(request) { return handleRequest(request); } };
