/**
 * catalogUsdSync.mjs — pure helpers for the SimpleSwap catalog and USD
 * reference prices (LetsExchange closed 2026-10-01). No secrets, no I/O
 * except the caller-supplied promise in withTimeout.
 */

export const CATALOG_SOURCE = "simpleswap";
export const CATALOG_STALE_MS = 7 * 60 * 60 * 1000; // 6h sync + 1h grace
export const USD_REFERENCE_STALE_MS = 2 * 60 * 60 * 1000;

export const CATALOG_QUOTE_ASSETS = [
  "BSV", "BTC", "ETH", "USDT", "USDC", "BNB", "SOL", "XRP", "TRX", "DOGE",
  "LTC", "BCH", "AVAX", "MATIC", "ARB", "OP", "FTM", "CRO", "MNT", "ZK",
  "SCR", "LINEA",
];

// SimpleSwap network-specific tickers -> canonical symbol + network label.
const SS_TICKER_MAP = {
  usdterc20: ["USDT", "ERC20"], usdttrc20: ["USDT", "TRC20"],
  usdtbsc: ["USDT", "BSC"], usdtsol: ["USDT", "SOL"],
  usdtmatic: ["USDT", "MATIC"], usdtton: ["USDT", "TON"],
  usdtop: ["USDT", "OP"], usdtarb: ["USDT", "ARB"],
  usdtavax: ["USDT", "AVAX"], usdtalgo: ["USDT", "ALGO"],
  usdtkava: ["USDT", "KAVA"], usdtcelo: ["USDT", "CELO"],
  usdcerc20: ["USDC", "ERC20"], usdcbsc: ["USDC", "BSC"],
  usdcsol: ["USDC", "SOL"], usdcmatic: ["USDC", "MATIC"],
  usdcop: ["USDC", "OP"], usdcarb: ["USDC", "ARB"],
  usdcbase: ["USDC", "BASE"], usdcavax: ["USDC", "AVAX"],
  usdcton: ["USDC", "TON"], usdc: ["USDC", "ERC20"],
  "bnb-bsc": ["BNB", "BSC"], bnbbsc: ["BNB", "BSC"],
  pol: ["MATIC", "POL"], avaxc: ["AVAX", "AVAX"],
  etharb: ["ETH", "ARB"], ethop: ["ETH", "OP"], ethbase: ["ETH", "BASE"],
  ethlinea: ["ETH", "LINEA"], ethscroll: ["ETH", "SCROLL"],
  ethbsc: ["ETH", "BSC"], wbtcerc20: ["WBTC", "ERC20"],
  wbtcbsc: ["WBTC", "BSC"], daierc20: ["DAI", "ERC20"],
  daibsc: ["DAI", "BSC"], daimatic: ["DAI", "MATIC"], daiarb: ["DAI", "ARB"],
  linkbsc: ["LINK", "BSC"], unibsc: ["UNI", "BSC"],
};

const NETWORK_SUFFIXES = [
  "erc20", "trc20", "bep20", "bsc", "matic", "avax", "arb", "base",
  "linea", "scroll", "sol", "ton", "algo", "kava", "celo", "op",
];

/** Normalize one SimpleSwap currency row; null when unusable. */
export function normalizeSimpleSwapCurrency(c) {
  const ticker = String(c?.symbol ?? "").trim().toLowerCase();
  if (!ticker) return null;
  let symbol, network;
  const mapped = SS_TICKER_MAP[ticker];
  if (mapped) {
    [symbol, network] = mapped;
  } else {
    const cleaned = ticker.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleaned || cleaned.length > 12) return null;
    symbol = cleaned;
    network = String(c?.network ?? "").trim().toUpperCase() || symbol;
    // e.g. fooerc20 -> FOO on ERC20 when the provider omits network.
    if (!c?.network) {
      for (const suffix of NETWORK_SUFFIXES) {
        if (ticker.length > suffix.length + 1 && ticker.endsWith(suffix)) {
          symbol = ticker.slice(0, -suffix.length).toUpperCase().replace(/[^A-Z0-9]/g, "");
          network = suffix.toUpperCase();
          break;
        }
      }
    }
  }
  if (c?.network) network = String(c.network).trim().toUpperCase() || network;
  const contractRaw = c?.contractAddress ?? c?.contract_address ?? c?.tokenAddress ?? c?.token_address ?? c?.address;
  const contractAddress = typeof contractRaw === "string" && contractRaw.trim() ? contractRaw.trim() : null;
  // Canonical catalog identity is provider ticker + network (+ contract when
  // supplied), never the display symbol alone: same-symbol contracts and
  // wrapped/bridged variants remain distinct, unverified discovery records.
  const assetId = `${CATALOG_SOURCE}:${network.toLowerCase()}:${ticker}${contractAddress ? `:${contractAddress.toLowerCase()}` : ""}`;
  return {
    assetId,
    providerTicker: ticker,
    contractAddress,
    identityStatus: contractAddress ? "provider_contract_unverified" : "provider_ticker_unverified",
    settlementVerified: false,
    symbol,
    name: String(c?.name ?? symbol) || symbol,
    network,
    network_name: network,
    image: c?.image ? String(c.image) : null,
    has_extra_id: Boolean(c?.hasExtraId ?? c?.has_extra_id),
    min_amount: null,
    max_amount: null,
    raw: JSON.stringify({ source: CATALOG_SOURCE, ticker, network, contractAddress }),
  };
}

/**
 * Deduplicate by canonical assetId. Contradictory records for one provider
 * identity are quarantined (both copies) instead of last-write-wins.
 */
export function dedupeCatalogCoins(coins) {
  const byId = new Map(); const quarantined = [];
  for (const coin of coins ?? []) {
    if (!coin?.assetId) { quarantined.push(coin); continue; }
    const prev = byId.get(coin.assetId);
    if (!prev) { byId.set(coin.assetId, coin); continue; }
    const conflict = prev.symbol !== coin.symbol || prev.network !== coin.network
      || (prev.contractAddress ?? null) !== (coin.contractAddress ?? null);
    if (conflict) { byId.delete(coin.assetId); quarantined.push(prev, coin); }
  }
  return { coins: [...byId.values()], quarantined };
}

/** Generated discovery candidates only — never executable/verified pairs. */
export function catalogPairCandidates(coins, quotes = CATALOG_QUOTE_ASSETS) {
  const out = [];
  for (const coin of coins ?? []) {
    if (!coin?.assetId || !coin?.symbol) continue;
    for (const quoteSymbol of quotes) {
      if (coin.symbol === quoteSymbol) continue;
      out.push({
        baseAssetId: coin.assetId, baseSymbol: coin.symbol, baseNetwork: coin.network,
        quoteAssetId: null, quoteSymbol,
        classification: "generated_candidate", executable: false,
        identityVerified: false, settlementVerified: false,
      });
    }
  }
  return out;
}

/** Quotable catalog pairs: every catalog symbol against major quotes. */
export function catalogPairs(symbols, quotes = CATALOG_QUOTE_ASSETS) {
  const uniq = [...new Set((symbols ?? []).map(s => String(s).toUpperCase()).filter(Boolean))].sort();
  const pairs = [];
  for (const base of uniq) {
    for (const quote of quotes) {
      if (base !== quote) pairs.push([base, quote]);
    }
  }
  return pairs;
}

export function catalogStaleness(lastSyncAt, now = Date.now()) {
  if (!Number.isFinite(Number(lastSyncAt)) || !lastSyncAt) {
    return { stale: true, ageMs: null, reason: "catalog_sync_time_unknown" };
  }
  const ageMs = Math.max(0, now - Number(lastSyncAt));
  const stale = ageMs > CATALOG_STALE_MS;
  return { stale, ageMs, reason: stale ? "catalog_stale" : null };
}

export const STABLE_USD = new Set(["USDT", "USDC", "DAI", "TUSD", "BUSD", "FDUSD", "USDD", "USD"]);

/** USD reference for scoring only; stables are 1 by definition here. */
export function stableUsdPrice(symbol) {
  return STABLE_USD.has(String(symbol ?? "").toUpperCase()) ? 1 : null;
}

/**
 * Pick a positive observed USD price from ordered {source, prices, asOf}
 * maps. A stablecoin peg is nominal reference data, not a fresh market
 * observation: it is returned only after observed sources miss, marked
 * nominal+stale, and can be refused with allowNominal:false.
 */
export function pickUsdPrice(symbol, sources, { now = Date.now(), allowStale = false, allowNominal = true } = {}) {
  const sym = String(symbol ?? "").toUpperCase();
  let staleHit = null;
  for (const s of sources ?? []) {
    const raw = s?.prices?.[sym];
    const price = Number(typeof raw === "object" && raw !== null ? raw.usd : raw);
    if (!Number.isFinite(price) || price <= 0) continue;
    const ageMs = s.asOf ? Math.max(0, now - Number(s.asOf)) : null;
    const stale = ageMs === null || ageMs > USD_REFERENCE_STALE_MS;
    const hit = { price, source: String(s.source ?? "unknown"), stale, ageMs, nominal: false, observed: true };
    if (!stale) return hit;
    staleHit ??= hit;
  }
  if (allowStale && staleHit) return staleHit;
  const stable = stableUsdPrice(sym);
  if (stable && allowNominal) {
    return { price: stable, source: "stablecoin-nominal", stale: true, ageMs: null, nominal: true, observed: false };
  }
  return null;
}

/** Reject after ms so a hung DB/provider cannot hold a quote open. */
export function withTimeout(promise, ms, label = "operation") {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), deadline]).finally(() => clearTimeout(timer));
}
