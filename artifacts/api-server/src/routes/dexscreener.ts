import { Router } from "express";
import { logger } from "../lib/logger.js";
import { BoundedMap } from "../lib/boundedMap.js";

const router = Router();

interface DexPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; name: string; symbol: string };
  priceNative: string;
  priceUsd: string;
  txns?: { h24?: { buys: number; sells: number } };
  volume?: { h24?: number; h6?: number; h1?: number };
  priceChange?: { h24?: number; h6?: number; h1?: number };
  liquidity?: { usd?: number; base?: number; quote?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: {
    imageUrl?: string;
    websites?: Array<{ url: string }>;
    socials?: Array<{ type: string; url: string }>;
  };
  boosts?: { active?: number };
}

/* ── Simple in-memory cache ───────────────────────────────────────────────── */
const cache = new BoundedMap<string, { data: DexPair[]; ts: number }>(100);
const CACHE_TTL = 30_000; // 30 s

type DexScreenerMarketData = {
  priceUsd: number;
  change24h: number | null;
  volume24h: number | null;
  marketCap: number | null;
  priceSource: "dexscreener";
  changeSource: "dexscreener" | null;
};
const marketDataCache = new BoundedMap<string, { data: DexScreenerMarketData | null; ts: number }>(500);
const MARKET_DATA_CACHE_TTL = 5 * 60 * 1000;
const MAX_MARKET_SEARCH_BYTES = 512 * 1024;

function normalizeTokenName(value: string): string {
  return value.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]/g, "");
}

function selectMarketPair(pairs: DexPair[], symbol: string, name: string): DexPair | null {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const normalizedName = normalizeTokenName(name);
  const symbolMatches = pairs.filter((pair) =>
    String(pair.baseToken?.symbol ?? "").trim().toUpperCase() === normalizedSymbol &&
    Number(pair.priceUsd) > 0
  );
  const exactMatches = symbolMatches.filter((pair) =>
    normalizeTokenName(String(pair.baseToken?.name ?? "")) === normalizedName
  );
  const groups = new Map<string, DexPair[]>();
  for (const pair of exactMatches) {
    const key = `${pair.chainId}:${String(pair.baseToken.address).toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), pair]);
  }

  // A ticker alone can resolve to unrelated contracts. Require one exact
  // token identity, or one active contract when identical names exist on
  // multiple chains.
  let candidates = [...groups.values()];
  if (candidates.length > 1) {
    candidates = candidates.filter((group) =>
      group.some((pair) => (pair.liquidity?.usd ?? 0) > 0 && (pair.volume?.h24 ?? 0) > 0)
    );
  }
  if (candidates.length === 0 && normalizedName === normalizeTokenName(normalizedSymbol)) {
    const symbolGroups = new Map<string, DexPair[]>();
    for (const pair of symbolMatches) {
      const key = `${pair.chainId}:${String(pair.baseToken.address).toLowerCase()}`;
      symbolGroups.set(key, [...(symbolGroups.get(key) ?? []), pair]);
    }
    if (symbolGroups.size === 1) candidates = [...symbolGroups.values()];
  }
  if (candidates.length !== 1) return null;

  return candidates[0].sort((a, b) =>
    (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0) ||
    (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0)
  )[0] ?? null;
}

async function fetchMarketSearch(query: string): Promise<DexPair[]> {
  const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8_000),
    headers: { "User-Agent": "OrahDEX/1.0", Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`DexScreener returned HTTP ${response.status}`);
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_MARKET_SEARCH_BYTES) {
    await response.body?.cancel();
    throw new Error("DexScreener search response exceeded the size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("DexScreener search response had no body");
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_MARKET_SEARCH_BYTES) {
      await reader.cancel();
      throw new Error("DexScreener search response exceeded the size limit");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const payload = JSON.parse(new TextDecoder().decode(bytes)) as { pairs?: DexPair[] };
  return Array.isArray(payload.pairs) ? payload.pairs : [];
}

async function fetchDexScreener(query: string): Promise<DexPair[]> {
  const cacheKey = query.toLowerCase();
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return hit.data;
  if (hit) cache.delete(cacheKey);

  const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "OrahDEX/1.0", Accept: "application/json" },
    });
    clearTimeout(timer);
    if (!r.ok) return [];
    const json = await r.json() as { pairs?: DexPair[] };
    const pairs = (json.pairs ?? []).filter(p => p.chainId === "base");
    cache.set(cacheKey, { data: pairs, ts: Date.now() });
    return pairs;
  } catch {
    clearTimeout(timer);
    return [];
  }
}

/* ──────────────────────────────────────────────────────────────────────────
   GET /api/coins/:symbol/dexscreener?name=Coin%20Name
   Live price fallback for Market Hub; the credential-free public endpoint
   returns the pair price and 24h percentage change.
─────────────────────────────────────────────────────────────────────────── */
router.get("/coins/:symbol/dexscreener", async (req, res) => {
  const symbol = String(req.params.symbol ?? "").trim().toUpperCase();
  const name = typeof req.query.name === "string" ? req.query.name.trim() : "";
  if (!/^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(symbol) || !name || name.length > 100) {
    return res.status(400).json({ error: "Invalid coin identity" });
  }

  const cacheKey = `${symbol}:${normalizeTokenName(name)}`;
  const cached = marketDataCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < MARKET_DATA_CACHE_TTL) {
    return res.json(cached.data);
  }

  try {
    const searchTerms = normalizeTokenName(name) === normalizeTokenName(symbol)
      ? [symbol]
      : [name];
    let pair: DexPair | null = null;
    for (const query of searchTerms) {
      const pairs = await fetchMarketSearch(query);
      pair = selectMarketPair(pairs, symbol, name);
      if (pair) break;
    }

    const price = Number(pair?.priceUsd);
    const rawChange = pair?.priceChange?.h24;
    const change = rawChange === null || rawChange === undefined ? NaN : Number(rawChange);
    const volume24h = Number(pair?.volume?.h24);
    const marketCap = Number(pair?.marketCap);
    const data: DexScreenerMarketData | null = pair && Number.isFinite(price) && price > 0
      ? {
          priceUsd: price,
          change24h: Number.isFinite(change) ? change : null,
          volume24h: Number.isFinite(volume24h) && volume24h > 0 ? volume24h : null,
          marketCap: Number.isFinite(marketCap) && marketCap > 0 ? marketCap : null,
          priceSource: "dexscreener",
          changeSource: Number.isFinite(change) ? "dexscreener" : null,
        }
      : null;

    marketDataCache.set(cacheKey, { data, ts: Date.now() });
    return res.json(data);
  } catch (err: any) {
    if (String(err?.message ?? "").includes("exceeded the size limit")) {
      marketDataCache.set(cacheKey, { data: null, ts: Date.now() });
      return res.json(null);
    }
    req.log.warn({ status: err?.message?.match(/HTTP (\d+)/)?.[1] ?? null }, "DexScreener Market Hub lookup failed");
    return res.status(502).json({ error: "Market data provider unavailable" });
  }
});

async function fetchDexScreenerByAddresses(addresses: string): Promise<DexPair[]> {
  const cacheKey = `addr:${addresses}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return hit.data;
  if (hit) cache.delete(cacheKey);

  const url = `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(addresses)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "OrahDEX/1.0", Accept: "application/json" },
    });
    clearTimeout(timer);
    if (!r.ok) return [];
    const json = await r.json() as { pairs?: DexPair[] };
    const pairs = (json.pairs ?? []).filter(p => p.chainId === "base");
    cache.set(cacheKey, { data: pairs, ts: Date.now() });
    return pairs;
  } catch {
    clearTimeout(timer);
    return [];
  }
}

function dedup(pairs: DexPair[]): DexPair[] {
  const seen = new Set<string>();
  return pairs.filter(p => {
    if (seen.has(p.pairAddress)) return false;
    seen.add(p.pairAddress);
    return true;
  });
}

/* ──────────────────────────────────────────────────────────────────────────
   GET /api/dexscreener/base/top
   Returns the top Base chain pairs by 24h volume.
   Queries several popular tokens in parallel to get broad coverage.
─────────────────────────────────────────────────────────────────────────── */
router.get("/dexscreener/base/top", async (_req, res) => {
  try {
    const queries = ["USDC", "WETH", "BRETT", "DEGEN", "CBBTC"];
    const results = await Promise.all(queries.map(q => fetchDexScreener(q)));
    const all = dedup(results.flat());
    const sorted = all
      .filter(p => (p.volume?.h24 ?? 0) > 100 && parseFloat(p.priceUsd ?? "0") > 0)
      .sort((a, b) => (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0))
      .slice(0, 100);
    res.json({ pairs: sorted, source: "dexscreener", chain: "base" });
  } catch (err: any) {
    logger.warn({ err: err?.message }, "DexScreener Base/top failed");
    res.json({ pairs: [], source: "dexscreener", chain: "base" });
  }
});

/* ──────────────────────────────────────────────────────────────────────────
   GET /api/dexscreener/base/search?q=SYMBOL_OR_ADDRESS
   Full-text pair search on Base chain.
─────────────────────────────────────────────────────────────────────────── */
router.get("/dexscreener/base/search", async (req, res) => {
  const q = (req.query.q as string ?? "").trim();
  if (!q) { res.json({ pairs: [] }); return; }
  try {
    const pairs = q.startsWith("0x")
      ? await fetchDexScreenerByAddresses(q)
      : await fetchDexScreener(q);
    const sorted = pairs
      .filter(p => parseFloat(p.priceUsd ?? "0") > 0)
      .sort((a, b) => (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0))
      .slice(0, 80);
    res.json({ pairs: sorted, source: "dexscreener", chain: "base" });
  } catch (err: any) {
    logger.warn({ err: err?.message, q }, "DexScreener Base/search failed");
    res.json({ pairs: [] });
  }
});

/* ──────────────────────────────────────────────────────────────────────────
   GET /api/dexscreener/base/new
   Newest pairs on Base by creation time, min liquidity $1k.
─────────────────────────────────────────────────────────────────────────── */
router.get("/dexscreener/base/new", async (_req, res) => {
  try {
    const queries = ["USDC", "WETH", "DEGEN"];
    const results = await Promise.all(queries.map(q => fetchDexScreener(q)));
    const all = dedup(results.flat());
    const sorted = all
      .filter(p => (p.liquidity?.usd ?? 0) > 1_000 && parseFloat(p.priceUsd ?? "0") > 0)
      .sort((a, b) => (b.pairCreatedAt ?? 0) - (a.pairCreatedAt ?? 0))
      .slice(0, 50);
    res.json({ pairs: sorted, source: "dexscreener", chain: "base" });
  } catch (err: any) {
    logger.warn({ err: err?.message }, "DexScreener Base/new failed");
    res.json({ pairs: [] });
  }
});

export default router;
