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

/** PostgreSQL extended-protocol bind-parameter ceiling (uint16). */
export const PG_MAX_BIND_PARAMS = 65535;
/** Rows per bulk statement; array/UNNEST binds use one param per column. */
export const CATALOG_INSERT_CHUNK_ROWS = 5000;

/**
 * Chunk size that can never exceed the bind-parameter ceiling.
 * CT-08: 25,000 rows x 4 params = 100,000 > 65,535 broke pair inserts.
 * Array bulk (UNNEST) passes paramsPerRow = column count, not row width
 * multiplied by rows, so chunking there bounds statement size only.
 */
export function catalogInsertChunkSize(paramsPerRow, maxRows = CATALOG_INSERT_CHUNK_ROWS) {
  const per = Math.max(1, Math.floor(Number(paramsPerRow) || 1));
  const cap = Math.max(1, Math.floor(Number(maxRows) || 1));
  return Math.max(1, Math.min(cap, Math.floor(PG_MAX_BIND_PARAMS / per)));
}

/** Deterministic VALUES-list insert plan (see planValuesInsertChunks). */
export function planCatalogInsertChunks(totalRows, paramsPerRow, maxRows = CATALOG_INSERT_CHUNK_ROWS) {
  return planValuesInsertChunks(totalRows, paramsPerRow, maxRows);
}

/** VALUES-list plan: params = rows * paramsPerRow, always <= 65,535. */
export function planValuesInsertChunks(totalRows, paramsPerRow, maxRows = CATALOG_INSERT_CHUNK_ROWS) {
  const total = Math.max(0, Math.floor(Number(totalRows) || 0));
  const per = Math.max(1, Math.floor(Number(paramsPerRow) || 1));
  const size = catalogInsertChunkSize(per, maxRows);
  const chunks = [];
  for (let start = 0; start < total; start += size) {
    const rows = Math.min(size, total - start);
    chunks.push({ start, end: start + rows, rows, params: rows * per });
  }
  return chunks;
}

/** UNNEST/array plan: one bind param per column regardless of row count. */
export function planArrayInsertChunks(totalRows, columnCount, maxRows = CATALOG_INSERT_CHUNK_ROWS) {
  const total = Math.max(0, Math.floor(Number(totalRows) || 0));
  const cols = Math.max(1, Math.floor(Number(columnCount) || 1));
  const size = Math.max(1, Math.floor(Number(maxRows) || 1));
  const chunks = [];
  for (let start = 0; start < total; start += size) {
    const rows = Math.min(size, total - start);
    chunks.push({ start, end: start + rows, rows, params: cols });
  }
  return chunks;
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Chain-specific address canonicalization (CT-09).
 * EVM 0x addresses are case-insensitive (EIP-55 checksum is display only),
 * so lowercase is canonical. Solana/base58 (and other non-EVM) addresses
 * are case-sensitive: preserve byte-for-byte, never lowercase.
 */
export function canonicalContractAddress(network, address) {
  if (typeof address !== "string" || !address.trim()) return null;
  const addr = address.trim();
  if (EVM_ADDRESS_RE.test(addr)) return addr.toLowerCase();
  return addr;
}

export function isEvmAddress(address) {
  return typeof address === "string" && EVM_ADDRESS_RE.test(address.trim());
}

/** Canonical catalog assetId: source + chain/network + ticker + contract. */
export function canonicalCatalogAssetId({ source = CATALOG_SOURCE, network, providerTicker, contractAddress } = {}) {
  const net = String(network ?? "").trim().toLowerCase() || "unknown";
  const ticker = String(providerTicker ?? "").trim().toLowerCase();
  const contract = canonicalContractAddress(network, contractAddress);
  return `${source}:${net}:${ticker}${contract ? `:${contract}` : ""}`;
}

/** Canonical token assetId from chainId + contract (tokens.ts, CT-10). */
export function tokenAssetId(chainId, address) {
  const contract = canonicalContractAddress(null, address);
  if (!contract) return null;
  return `${isEvmAddress(contract) ? "evm" : "chain"}:${chainId}:${contract}`;
}

/**
 * Identity key for a catalog coin/pair leg. Same symbol on distinct
 * chains/contracts/provider tickers must never collapse (CT-10).
 */
export function catalogCoinIdentityKey(coin) {
  if (coin?.assetId) return String(coin.assetId);
  if (coin?.baseAssetId) return String(coin.baseAssetId);
  const contract = canonicalContractAddress(coin?.network, coin?.contractAddress ?? coin?.address);
  const chain = coin?.chainId ?? coin?.network ?? "";
  const ticker = coin?.providerTicker ?? coin?.symbol ?? coin?.baseAsset ?? "";
  return `legacy:${String(chain).toLowerCase()}:${String(ticker).toLowerCase()}${contract ? `:${contract}` : ""}`;
}

export function catalogPairIdentityKey(pair) {
  const base = catalogCoinIdentityKey(pair);
  // Exact quote identity is case-sensitive (a Solana/base58 contract in
  // the assetId differs by case); never lowercase it into a collision.
  // Only the symbol-only fallback is case-normalised, and it is namespaced
  // so it can never equal an exact-identity key.
  if (pair?.quoteAssetId) return `${base}->id:${String(pair.quoteAssetId)}`;
  const quote = pair?.quoteAsset ?? pair?.quote ?? "";
  return `${base}->sym:${String(quote).toUpperCase()}`;
}

/** Keep first of each identity; distinct identities sharing a symbol stay. */
export function dedupeByCatalogIdentity(items, keyFn = catalogCoinIdentityKey) {
  const seen = new Set(); const out = [];
  for (const item of items ?? []) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key); out.push(item);
  }
  return out;
}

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
  // CT-09: EVM checksum/lowercase are one identity; Solana case is identity.
  const contractAddress = canonicalContractAddress(network, typeof contractRaw === "string" ? contractRaw : null);
  // Canonical catalog identity is provider ticker + network (+ contract when
  // supplied), never the display symbol alone: same-symbol contracts and
  // wrapped/bridged variants remain distinct, unverified discovery records.
  const assetId = canonicalCatalogAssetId({ network, providerTicker: ticker, contractAddress });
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
  // CT-09: once an assetId has conflicting records it is rejected for the
  // whole run. A/B/A must not re-admit A after B quarantined the first A.
  const rejected = new Set();
  for (const coin of coins ?? []) {
    if (!coin?.assetId) { quarantined.push(coin); continue; }
    if (rejected.has(coin.assetId)) { quarantined.push(coin); continue; }
    const prev = byId.get(coin.assetId);
    if (!prev) { byId.set(coin.assetId, coin); continue; }
    const conflict = prev.symbol !== coin.symbol || prev.network !== coin.network
      || (prev.providerTicker ?? null) !== (coin.providerTicker ?? null)
      || canonicalContractAddress(prev.network, prev.contractAddress)
        !== canonicalContractAddress(coin.network, coin.contractAddress);
    if (conflict) {
      byId.delete(coin.assetId);
      rejected.add(coin.assetId);
      quarantined.push(prev, coin);
    }
    // Exact duplicates (incl. EVM checksum-case variants) collapse to one.
  }
  return { coins: [...byId.values()], quarantined, rejectedAssetIds: [...rejected] };
}

/** Generated discovery candidates only — never executable/verified pairs. */
export function catalogPairCandidates(coins, quotes = CATALOG_QUOTE_ASSETS) {
  const out = [];
  const bySymbol = new Map();
  for (const coin of coins ?? []) {
    if (!coin?.assetId || !coin?.symbol) continue;
    const key = String(coin.symbol).toUpperCase();
    bySymbol.set(key, [...(bySymbol.get(key) ?? []), coin]);
  }
  for (const coin of coins ?? []) {
    if (!coin?.assetId || !coin?.symbol) continue;
    for (const quoteSymbol of quotes) {
      if (coin.symbol === quoteSymbol) continue;
      // High-7: bind the quote leg to an exact asset identity when it
      // is unambiguous — same network as base first, then the quote's
      // native network. Ambiguous same-symbol quotes stay null and
      // unverified, never collapsed by symbol.
      const candidates = bySymbol.get(String(quoteSymbol).toUpperCase()) ?? [];
      const sameNetwork = candidates.filter(c =>
        String(c.network ?? "").toUpperCase() === String(coin.network ?? "").toUpperCase());
      const native = candidates.filter(c =>
        String(c.network ?? "").toUpperCase() === String(quoteSymbol).toUpperCase());
      const pool = sameNetwork.length ? sameNetwork : native;
      const quoteCoin = pool.length === 1 ? pool[0] : null;
      out.push({
        baseAssetId: coin.assetId, baseSymbol: coin.symbol, baseNetwork: coin.network,
        quoteAssetId: quoteCoin?.assetId ?? null, quoteSymbol,
        quoteNetwork: quoteCoin?.network ?? null,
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
  let staleHit = null; let nominalHit = null;
  for (const s of sources ?? []) {
    const raw = s?.prices?.[sym];
    const isObj = typeof raw === "object" && raw !== null;
    const price = Number(isObj ? raw.usd : raw);
    if (!Number.isFinite(price) || price <= 0) continue;
    // CT-11: a cached entry keeps its own observation time/source. A fresh
    // caller/source timestamp must never re-date an old cached price.
    const entryObservedAt = isObj ? (raw.observedAt ?? raw.asOf ?? null) : null;
    const observedAt = entryObservedAt != null && Number.isFinite(Number(entryObservedAt))
      ? Number(entryObservedAt)
      : (s.asOf != null && Number.isFinite(Number(s.asOf)) ? Number(s.asOf) : null);
    const nominal = isObj && raw.nominal === true;
    const ageMs = observedAt === null ? null : Math.max(0, now - observedAt);
    const stale = nominal || ageMs === null || ageMs > USD_REFERENCE_STALE_MS;
    const hit = {
      price,
      source: String((isObj && raw.source) || s.source || "unknown"),
      stale, ageMs, nominal, observed: !nominal,
      observedAt: nominal ? null : observedAt,
    };
    if (nominal) { nominalHit ??= hit; continue; }
    if (!stale) return hit;
    staleHit ??= hit;
  }
  if (allowStale && staleHit) return staleHit;
  if (allowNominal && nominalHit) return nominalHit;
  const stable = stableUsdPrice(sym);
  if (stable && allowNominal) {
    return { price: stable, source: "stablecoin-nominal", stale: true, ageMs: null, nominal: true, observed: false, observedAt: null };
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
