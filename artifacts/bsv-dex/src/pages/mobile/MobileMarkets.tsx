import { useRememberedView } from "@/hooks/useRememberedView";
import { useState, useRef, useEffect, useMemo, memo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, X, Star, ChevronUp, ChevronDown, Wallet } from "lucide-react";
import { useLocation } from "wouter";
import { CoinLogo } from "@/components/CoinLogo";
import { useWalletStore } from "@/store/useWalletStore";
import { getWalletMarketTab } from "@/lib/walletMarket";
import { useSettingsStore, convertFromUsd, getCurrencySymbol, FIAT_CURRENCIES } from "@/store/useSettingsStore";
import { useWalletPrices } from "@/hooks/useWalletPrices";
import { useCoinChangeMap } from "@/hooks/useCoinChangeMap";
import { parsePercentChange, resolvePairPercentChange } from "@/lib/marketChange";

import { MobileWalletSheet } from "@/components/mobile/MobileWalletSheet";
import { ContractAddressBadge } from "@/components/ContractAddressBadge";
import { MobileBaseMarket } from "@/components/mobile/MobileBaseMarket";
import { MobileCoinVote } from "@/components/mobile/MobileCoinVote";
import {
  NEW_MARKETS,
  UNISWAP_MARKETS, PANCAKE_MARKETS,
} from "@/lib/mock-data";
import { useLetsExchangePairs } from "@/hooks/useLetsExchangePairs";
import { API_BASE } from "@/lib/api";
import { useMarketSearch } from "@/hooks/useStagedMarkets";
import { useGeckoTerminalPools } from "@/hooks/useGeckoTerminalPools";
import { useZoraCoins } from "@/hooks/useZoraCoins";
import { useBaseTokenList } from "@/hooks/useBaseTokenList";
import { useBaseTokenPrices } from "@/hooks/useBaseTokenPrices";
import { cn } from "@/lib/utils";
import { hasCategory } from "@/lib/market-categories";
import { TopMovers } from "@/components/markets/TopMovers";
import { useVisibleMarketChange } from "@/components/markets/MarketChangeValue";
import { BSV_NETWORK_INFO_TITLE, BSV_NETWORK_INFO_BODY, MARKET_DISCOVERY_NOTICE, MARKET_PAGE_SIZE, nextVisibleCount } from "@/lib/mobileA11y.mjs";


function fmt(p: number): string {
  if (!p && p !== 0) return "—";
  if (p >= 10000)  return p.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (p >= 100)    return p.toFixed(2);
  if (p >= 1)      return p.toFixed(4);
  if (p >= 0.01)   return p.toFixed(4);
  if (p >= 0.0001) return p.toFixed(6);
  if (p >= 1e-8)   return p.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
  const mag = -Math.floor(Math.log10(p));
  return p.toFixed(Math.min(mag + 3, 18)).replace(/\.?0+$/, "");
}

function fmtShort(n: number): string {
  if (!n) return "—";
  if (n >= 1_000_000_000_000) return `$${(n / 1_000_000_000_000).toFixed(2)}T`;
  if (n >= 1_000_000_000)     return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000)         return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000)             return `$${(n / 1_000).toFixed(2)}K`;
  return `$${n.toFixed(2)}`;
}

function normalise(m: any): MktRow {
  const base  = m.baseAsset  ?? m.base  ?? m.symbol?.split(/[-/]/)[0] ?? "";
  const quote = m.quoteAsset ?? m.quote ?? "USDT";
  const price = parseFloat(m.lastPrice ?? m.price) || 0;
  const chg   = parsePercentChange(
    m.priceChangePercent24h,
    m.priceChangePercent,
    m.change24hPercent,
    m.change24h,
    m.change,
  );
  const vol   = parseFloat(m.volume24h ?? m.volume) || 0;
  const cap   = parseFloat(m.marketCap ?? m.market_cap) || 0;
  const type  = m.type ?? (m.symbol?.includes("PERP") ? "futures" : "spot");
  return { symbol: m.symbol ?? `${base}-${quote}`, base, quote, price, chg, vol, cap, type };
}

interface MktRow { symbol: string; base: string; quote: string; price: number; chg: number | null; vol: number; cap: number; type: string; }

type SortKey = "base" | "price" | "chg";
type SortDir = "asc" | "desc";
type UsdSub  = "USDT" | "USDC" | "TUSD" | "USDD";

const USD_SUBS: UsdSub[] = ["USDT", "USDC", "TUSD", "USDD"];

type Cat = "all" | "favorites" | "new" | "usd" | "btc" | "eth" | "bnb" | "matic" | "avax" | "arb" | "op" | "ftm" | "cro" | "linea" | "zk" | "scr" | "mnt" | "bch" | "bsv" | "sol" | "ai" | "meme" | "defi" | "futures" | "vote" | "gaming" | "cosmos" | "rwa" | "exchange" | "depin" | "brc20" | "uniswap" | "pancake" | "base" | "zora";

const CATS: { id: Cat; label: string }[] = [
  { id: "vote",      label: "🗳️ Vote" },
  { id: "favorites", label: "Favs" },
  { id: "all",       label: "All" },
  { id: "new",       label: "NEW" },
  { id: "usd",       label: "USD" },
  { id: "btc",       label: "BTC" },
  { id: "bsv",       label: "BSV" },
  { id: "eth",       label: "ETH" },
  { id: "bnb",       label: "BNB" },
  { id: "matic",     label: "MATIC" },
  { id: "avax",      label: "AVAX" },
  { id: "arb",       label: "ARB" },
  { id: "op",        label: "OP" },
  { id: "ftm",       label: "FTM" },
  { id: "cro",       label: "CRO" },
  { id: "linea",     label: "LINEA" },
  { id: "zk",        label: "ZK" },
  { id: "scr",       label: "SCROLL" },
  { id: "mnt",       label: "MNT" },
  { id: "sol",       label: "SOL" },
  { id: "bch",       label: "BCH" },
  { id: "ai",        label: "AI" },
  { id: "depin",     label: "DePIN" },
  { id: "meme",      label: "MEME" },
  { id: "defi",      label: "DEFI" },
  { id: "gaming",    label: "GAMING" },
  { id: "cosmos",    label: "COSMOS" },
  { id: "rwa",       label: "RWA" },
  { id: "exchange",  label: "EXCHANGE" },
  { id: "brc20",     label: "BRC-20" },
  { id: "uniswap",   label: "UNISWAP" },
  { id: "pancake",   label: "PANCAKE" },
  { id: "futures",   label: "FUTURES" },
];

function getCatRows(
  cat: Cat,
  usdSub: UsdSub,
  favorites: Set<string>,
  leAllPairs: MktRow[],
  lePairs: MktRow[],      // LetsExchange BSV-quoted pairs
  leBtcPairs: MktRow[],   // LetsExchange BTC-quoted pairs
  apiRows: MktRow[],      // All live DB pairs (normalised)
): MktRow[] {
  /** All DB pairs for a given quote, priced > 0 */
  const dbByQuote = (quote: string): MktRow[] =>
    apiRows.filter(m => m.quote === quote && m.type !== "futures" && m.price > 0);

  const dbBySymbols = (catalog: any[]): MktRow[] => {
    const symbols = new Set(catalog.map(m => normalise(m).symbol));
    return apiRows.filter(m => symbols.has(m.symbol) && m.price > 0);
  };

  /** All DB pairs matching a category tag, priced > 0 — same logic as desktop */
  const dbByCat = (tag: string): MktRow[] =>
    apiRows.filter(m => m.type !== "futures" && m.price > 0 && hasCategory(m.base, tag));

  switch (cat) {
    case "all":       return [...apiRows.filter(m => m.type !== "futures" && m.price > 0), ...leAllPairs.filter(m => m.price > 0)];
    case "favorites": return [
      ...apiRows.filter(m => favorites.has(m.symbol) && m.price > 0),
      ...leAllPairs.filter(p => favorites.has(p.symbol) && p.price > 0),
    ];
    case "new": {
      const symbols = new Set(NEW_MARKETS.map(m => normalise(m).symbol));
      return apiRows.filter(m => symbols.has(m.symbol) && m.price > 0);
    }
    case "usd":       return dbByQuote(usdSub);
    case "btc": {
      const dbBtc = dbByQuote("BTC");
      const dbBtcBases = new Set(dbBtc.map(r => r.base));
      const extraBtc = leBtcPairs
        .filter(p => !dbBtcBases.has(p.base) && p.price > 0)
        .sort((a, b) => a.base.localeCompare(b.base));
      return [...dbBtc, ...extraBtc];
    }
    case "eth": {
      const dbEth = dbByQuote("ETH");
      const leEthPairs = leAllPairs.filter(p => p.quote === "ETH" && p.price > 0);
      const seenBases = new Set(dbEth.map(r => r.base));
      const extra = leEthPairs
        .filter(p => !seenBases.has(p.base))
        .sort((a, b) => a.base.localeCompare(b.base));
      return [...dbEth, ...extra];
    }
    case "bnb":   return dbByQuote("BNB");
    case "matic": return dbByQuote("MATIC");
    case "avax":  return dbByQuote("AVAX");
    case "arb":   return dbByQuote("ARB");
    case "op":    return dbByQuote("OP");
    case "ftm":   return dbByQuote("FTM");
    case "cro":   return dbByQuote("CRO");
    case "linea": return dbByQuote("LINEA");
    case "zk":    return dbByQuote("ZK");
    case "scr":   return dbByQuote("SCR");
    case "mnt":   return dbByQuote("MNT");
    case "bch":   return dbByQuote("BCH");
    case "bsv": {
      const dbBsv = dbByQuote("BSV");
      const dbBsvBases  = new Set(dbBsv.map(r => r.base));
      const dbBsvSymbols = new Set(dbBsv.map(r => r.symbol));
      if (dbBsv.length > 0) {
        const leExtra = lePairs.filter(p => !dbBsvBases.has(p.base) && !dbBsvSymbols.has(p.symbol) && p.price > 0);
        return [...dbBsv, ...leExtra];
      }
      const extra = lePairs
        .filter(p => p.price > 0)
        .sort((a, b) => a.base.localeCompare(b.base));
      return extra;
    }
    case "sol": {
      const dbSol = dbByCat("sol_eco");
      const leSolPairs = leAllPairs.filter(p => {
        const net = String((p as any).network ?? "").toLowerCase();
        return net.includes("sol");
      });
      const baseBases = new Set(dbSol.map(r => r.base));
      const extraSol = leSolPairs.filter(p => !baseBases.has(p.base) && p.price > 0);
      return [...dbSol, ...extraSol];
    }
    case "ai":       return dbByCat("ai");
    case "depin":    return dbByCat("depin");
    case "meme":     return dbByCat("meme");
    case "defi":     return dbByCat("defi");
    case "gaming":   return dbByCat("gaming");
    case "cosmos":   return dbByCat("cosmos");
    case "rwa":      return dbByCat("rwa");
    case "exchange": return dbByCat("exchange");
    case "brc20":    return dbByCat("brc20");
    case "uniswap":  return dbBySymbols(UNISWAP_MARKETS);
    case "pancake":  return dbBySymbols(PANCAKE_MARKETS);
    case "futures":  return apiRows.filter(m => m.type === "futures" && m.price > 0);
    default:         return [];
  }
}

export function MobileMarkets({ active = true }: { active?: boolean }) {
  const [, navigate] = useLocation();
  const [search, setSearch]       = useState("");
  const [visibleCount, setVisibleCount] = useState(MARKET_PAGE_SIZE);
  const {
    results: serverSearchResults,
    loading: serverSearchLoading,
    error: serverSearchError,
  } = useMarketSearch(active ? search : "", { debounceMs: 500, limit: 50 });
  const [cat, setCat]             = useRememberedView<Cat>("markets.category", "usd", CATS.map(c => c.id));
  const [usdSub, setUsdSub]       = useRememberedView<UsdSub>("markets.quote", "USDT", ["USDT", "USDC", "TUSD", "USDD"]);
  const [sortKey, setSortKey]     = useRememberedView<SortKey>("markets.sort", "base", ["base", "price", "chg"]);
  const [sortDir, setSortDir]     = useRememberedView<SortDir>("markets.direction", "asc", ["asc", "desc"]);
  const [favorites, setFavorites] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem("market_favorites");
      return raw ? new Set<string>(JSON.parse(raw)) : new Set<string>();
    } catch { return new Set<string>(); }
  });
  const [walletBannerDismissed, setWalletBannerDismissed] = useState(false);
  const [walletSheetOpen, setWalletSheetOpen] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);

  const { address, network, chainId } = useWalletStore();
  const { quoteCurrency } = useSettingsStore();
  const { prices: crossPrices } = useWalletPrices();
  const BTC_USD = crossPrices.BTC?.usd ?? 0;
  const BSV_USD = crossPrices.BSV?.usd ?? 0;
  const coinChanges = useCoinChangeMap(active);
  const CROSS_QUOTE_USD: Record<string, number> = {
    USDT: crossPrices.USDT?.usd ?? 0,
    USDC: crossPrices.USDC?.usd ?? 0,
    TUSD: crossPrices.TUSD?.usd ?? 0,
    USDD: crossPrices.USDD?.usd ?? 0,
    FDUSD: crossPrices.FDUSD?.usd ?? 0,
    BUSD: crossPrices.BUSD?.usd ?? 0,
    BTC: crossPrices.BTC?.usd ?? 0,
    ETH: crossPrices.ETH?.usd ?? 0,
    BSV: crossPrices.BSV?.usd ?? 0,
    BNB: crossPrices.BNB?.usd ?? 0,
    BCH: crossPrices.BCH?.usd ?? 0,
    SOL: crossPrices.SOL?.usd ?? 0,
    MATIC: crossPrices.MATIC?.usd ?? 0,
    AVAX: crossPrices.AVAX?.usd ?? 0,
    ARB: crossPrices.ARB?.usd ?? 0,
    OP: crossPrices.OP?.usd ?? 0,
    FTM: crossPrices.FTM?.usd ?? 0,
    CRO: crossPrices.CRO?.usd ?? 0,
    BASE: crossPrices.BASE?.usd ?? 0,
    LINEA: crossPrices.LINEA?.usd ?? 0,
    ZK: crossPrices.ZK?.usd ?? 0,
    SCR: crossPrices.SCR?.usd ?? 0,
    MNT: crossPrices.MNT?.usd ?? 0,
  };

  const showWalletBanner = false;
  const walletChainLabel = "";

  const { data: apiData, isLoading: marketsLoading } = useQuery({
    queryKey: ["markets"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/markets?pricedOnly=true&compact=1&limit=500`);
      if (!r.ok) throw new Error("Failed");
      return r.json();
    },
    enabled: active,
    refetchInterval: active ? 30_000 : false,
  });

  // Search uses the paginated server catalog; don't fetch every provider pair
  // just because the user is searching.
  const needAllPairs = active && (cat === "eth" || cat === "sol" || cat === "favorites");
  const { pairs: rawLeAllPairs } = useLetsExchangePairs({ all: true, enabled: needAllPairs });
  const leAllPairs = useMemo<MktRow[]>(() =>
    (rawLeAllPairs ?? []).map(p => ({
      symbol:  p.symbol,
      base:    p.baseAsset,
      quote:   p.quoteAsset,
      price:   p.lastPrice ?? 0,
      chg:     p.priceChangePercent24h ?? 0,
      vol:     p.volume ?? 0,
      cap:     0,
      type:    "spot",
      network: (p as any).network ?? null,
    } as MktRow)),
  [rawLeAllPairs]);

  // LE BSV-quoted pairs — only needed for BSV tab
  const { pairs: rawLePairs } = useLetsExchangePairs({ quote: "BSV", enabled: active && cat === "bsv" });
  const lePairs = useMemo<MktRow[]>(() =>
    (rawLePairs ?? []).map(p => ({
      symbol: p.symbol,
      base:   p.baseAsset,
      quote:  p.quoteAsset,
      price:  p.lastPrice ?? 0,
      chg:    p.priceChangePercent24h ?? 0,
      vol:    p.volume ?? 0,
      cap:    0,
      type:   "spot",
    })),
  [rawLePairs]);

  // LE BTC-quoted pairs — only needed for BTC tab
  const { pairs: rawLeBtcPairs } = useLetsExchangePairs({ quote: "BTC", enabled: active && cat === "btc" });
  const leBtcPairs = useMemo<MktRow[]>(() =>
    (rawLeBtcPairs ?? []).map(p => ({
      symbol: p.symbol,
      base:   p.baseAsset,
      quote:  p.quoteAsset,
      price:  p.lastPrice ?? 0,
      chg:    p.priceChangePercent24h ?? 0,
      vol:    p.volume ?? 0,
      cap:    0,
      type:   "spot",
    })),
  [rawLeBtcPairs]);

  const apiRows = useMemo<MktRow[]>(
    () => (Array.isArray(apiData) ? apiData : []).map((market) => {
      const row = normalise(market);
      return {
        ...row,
        chg: resolvePairPercentChange(row.base, row.quote, row.chg, coinChanges),
      };
    }).filter((market) => market.price > 0),
    [apiData, coinChanges]
  );
  // Live on-chain data from GeckoTerminal (chain/category tabs, cached 90s)
  const { data: geckoRows } = useGeckoTerminalPools(active ? cat : "inactive");
  // Live Zora Coins API data (zora tab only)
  const { data: zoraRows } = useZoraCoins(active && cat === "zora");
  // Full Base chain token catalog from CoinGecko (base tab only, cached 1h)
  const { data: baseTokenList } = useBaseTokenList(active && cat === "base");
  // DexScreener prices for catalog tokens not covered by GeckoTerminal (cached 60s)
  const basePrices = useBaseTokenPrices(baseTokenList, active && cat === "base" && baseTokenList.length > 0);

  const globalRows = useMemo(() => Array.from(new Map(
    [
      ...apiRows,
      ...CATS.flatMap(c => getCatRows(c.id, usdSub, favorites, leAllPairs, lePairs, leBtcPairs, apiRows)),
    ].map((m: MktRow) => [m.symbol, m])
  ).values()), [apiRows, usdSub, favorites, leAllPairs, lePairs, leBtcPairs]);

  let rows = search
    ? []
    : getCatRows(cat, usdSub, favorites, leAllPairs, lePairs, leBtcPairs, apiRows);
  let searchHasMore = false;

  const applyLiveMerge = (rows: MktRow[], src: any[]): MktRow[] => {
    const byBase = new Map(src.map((s: any) => [s.base, s]));
    const updated = rows.map(r => { const s = byBase.get(r.base); return s && s.price > 0 ? { ...r, price: s.price, chg: s.chg } : r; });
    const existing = new Set(updated.map(r => r.base));
    const extra: MktRow[] = src.filter((s: any) => !existing.has(s.base) && s.price > 0).map((s: any) => ({ symbol: s.symbol, base: s.base, quote: s.quote, price: s.price, chg: s.chg, vol: s.vol, cap: s.fdv ?? 0, type: "spot" as const }));
    return [...updated, ...extra];
  };

  // Merge live GeckoTerminal data for chain/category tabs
  if (!search && geckoRows.length > 0) rows = applyLiveMerge(rows, geckoRows);
  // Merge Zora Coins API data for zora tab
  if (!search && cat === "zora" && zoraRows.length > 0) rows = applyLiveMerge(rows, zoraRows);
  // Merge Base token list: append all ~2300 Base chain catalog tokens for base tab
  if (!search && cat === "base" && baseTokenList.length > 0) {
    const existingBases = new Set(rows.map(r => r.base));
    const listExtra: MktRow[] = baseTokenList
      .filter(t => !existingBases.has(t.symbol))
      .map(t => { const dp = basePrices.get(t.symbol); return { symbol: `${t.symbol}/USDC`, base: t.symbol, quote: "USDC", price: dp?.price ?? 0, chg: dp?.chg ?? 0, vol: dp?.vol ?? 0, cap: 0, type: "spot" as const }; });
    rows = [...rows, ...listExtra];
  }

  if (search) {
    const q = search.trim().toUpperCase();
    if (q.length >= 2) {
      const localMatches: MktRow[] = [];
      for (const market of globalRows) {
        if (market.base.includes(q) || market.quote.includes(q) || market.symbol.includes(q)) {
          localMatches.push(market);
          if (localMatches.length >= 50) break;
        }
      }
      const localSymbols = new Set(localMatches.map(m => m.symbol));
      const catalogMatches = serverSearchResults
        .filter((m: any) => m.symbol && Number(m.lastPrice ?? m.price) > 0 && !localSymbols.has(m.symbol))
        .map((m: any) => normalise(m));
      const merged = [...new Map(
        [...localMatches, ...catalogMatches].map(m => [m.symbol, m])
      ).values()];
      searchHasMore = merged.length > 50;
      rows = merged.slice(0, 50);
    }
  }

  // Keep the market/chart list limited to pairs with a verified current price.
  // Unpriced conversion routes are still available in the dedicated Swap flow.
  rows = rows.filter((market) => market.price > 0);
  rows = rows.map((market) => ({
    ...market,
    chg: resolvePairPercentChange(market.base, market.quote, market.chg, coinChanges),
  }));

  rows = [...rows].sort((a, b) => {
    if (sortKey === "chg") {
      if (a.chg === null && b.chg !== null) return 1;
      if (b.chg === null && a.chg !== null) return -1;
      const changeDelta = (a.chg ?? 0) - (b.chg ?? 0);
      return sortDir === "asc" ? changeDelta : -changeDelta;
    }
    let v = 0;
    if (sortKey === "base")  v = a.base.localeCompare(b.base);
    if (sortKey === "price") v = a.price - b.price;
    return sortDir === "asc" ? v : -v;
  });

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(d => d === "asc" ? "desc" : "asc");
    else { setSortKey(key); setSortDir("desc"); }
  };

  const toggleFav = (sym: string) =>
    setFavorites(prev => {
      const n = new Set(prev);
      n.has(sym) ? n.delete(sym) : n.add(sym);
      try { localStorage.setItem("market_favorites", JSON.stringify([...n])); } catch {}
      return n;
    });

  // MOB-02: selection is discovery/navigation only. It does not imply the
  // pair is verified or executable; the trade screen re-checks readiness
  // (wallet, network, settlement route, gates) before any order.
  const goTrade = (m: MktRow) => {
    const slug = m.symbol.replace(/\//g, "-");
    if (m.type === "futures") { navigate(`/futures/${slug}`); return; }
    navigate(`/trade/${slug}`);
  };

  function SortIcon({ k }: { k: SortKey }) {
    if (sortKey !== k) return <span className="inline-flex flex-col ml-0.5 opacity-30 text-[8px]"><ChevronUp className="w-2.5 h-2.5" /><ChevronDown className="w-2.5 h-2.5 -mt-1" /></span>;
    return sortDir === "asc"
      ? <ChevronUp className="inline w-3 h-3 ml-0.5 text-primary" />
      : <ChevronDown className="inline w-3 h-3 ml-0.5 text-primary" />;
  }

  // Keep the tab's filters and search state, but don't render thousands of
  // hidden market rows or their logo requests while another tab is active.
  if (!active) return null;

  return (
    <>
    <div className={cn("flex flex-col bg-background", (cat === "base" || cat === "vote") ? "h-full" : "h-full overflow-y-auto pb-24")}>
      {/* ── Sticky header ── */}
      <div className="sticky top-0 z-20 bg-background border-b border-border/30">
        {/* Spot label + Search bar */}
        <div className="flex items-center gap-2 px-4 pt-1 pb-1">
          <span className="text-base font-bold shrink-0">Spot</span>
          <div className="flex-1 flex items-center gap-2 bg-secondary/60 border border-border/60 rounded-xl px-3 h-9">
            <Search size={13} aria-hidden="true" className="text-muted-foreground shrink-0" />
            <label htmlFor="mobile-market-search" className="sr-only">Search coins</label>
            <input
              id="mobile-market-search"
              type="search"
              autoComplete="off"
              className="flex-1 bg-transparent text-base placeholder:text-muted-foreground/60 outline-none"
              placeholder="Search coins…"
              value={search}
              onChange={e => { setSearch(e.target.value); setVisibleCount(MARKET_PAGE_SIZE); }}
              onKeyDown={e => e.key === 'Enter' && e.preventDefault()}
            />
            {search && <button type="button" aria-label="Clear search" onClick={() => setSearch("")} className="flex h-11 w-11 shrink-0 items-center justify-center"><X size={13} aria-hidden="true" className="text-muted-foreground" /></button>}
          </div>
        </div>

        {/* Main category tabs */}
        <div ref={tabsRef} className="flex overflow-x-auto no-scrollbar px-4 pb-0 gap-0">
          {CATS.map(c => {
            const isBsv = c.id === "bsv";
            const isActive = cat === c.id;
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => { setCat(c.id); setSearch(""); setVisibleCount(MARKET_PAGE_SIZE); }}
                className={cn(
                  "shrink-0 px-3.5 py-2.5 text-[13px] font-medium whitespace-nowrap relative transition-colors",
                  isActive && isBsv ? "text-green-400 font-bold"
                  : isActive ? "text-foreground font-bold"
                  : isBsv ? "text-green-500/80 hover:text-green-400"
                  : "text-muted-foreground hover:text-foreground/80"
                )}
              >
                {c.label}
                {isActive && !isBsv && (
                  <span className="absolute bottom-0 left-2 right-2 h-[2px] bg-primary rounded-full" />
                )}
                {isActive && isBsv && (
                  <span className="absolute bottom-0 left-2 right-2 h-[2px] bg-green-500 rounded-full" />
                )}
              </button>
            );
          })}
        </div>

        {/* Wallet-aware market banner */}
        {showWalletBanner && (
          <div className="mx-4 mt-2 mb-0 flex items-center gap-2 px-3 py-2.5 bg-primary/10 border border-primary/25 rounded-xl">
            <Wallet className="w-4 h-4 text-primary shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-bold text-primary leading-tight">Showing {walletChainLabel} Markets</p>
              <p className="text-[10px] text-muted-foreground leading-tight mt-0.5">Auto-filtered for your wallet · tap any tab to browse all</p>
            </div>
            <button
              type="button"
              aria-label="Dismiss wallet market filter notice"
              onClick={() => setWalletBannerDismissed(true)}
              className="flex h-11 w-11 items-center justify-center text-muted-foreground shrink-0"
            >
              <X aria-hidden="true" className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* MOB-01: BSV network information — no unsupported speed/fee claims */}
        {cat === "bsv" && (
          <div className="mx-4 mt-2 mb-0 flex items-center gap-2 px-3 py-2 bg-green-500/10 border border-green-500/25 rounded-xl">
            <div className="min-w-0">
              <p className="text-[11px] font-bold text-green-400 leading-tight">{BSV_NETWORK_INFO_TITLE}</p>
              <p className="text-[10px] text-green-300/60 leading-tight mt-0.5">{BSV_NETWORK_INFO_BODY}</p>
            </div>
          </div>
        )}

        {/* USD sub-tabs — only visible when USD tab is active */}
        {cat === "usd" && (
          <div className="flex items-center gap-2 px-4 py-2 border-t border-border/20 bg-secondary/20">
            {USD_SUBS.map(s => (
              <button
                key={s}
                onClick={() => setUsdSub(s)}
                className={cn(
                  "px-3.5 py-1 rounded-lg text-[12px] font-semibold border transition-all",
                  usdSub === s
                    ? "bg-primary/20 text-primary border-primary/40"
                    : "text-muted-foreground border-border/40 hover:text-foreground"
                )}
              >
                {s}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ── Special full-screen views ── */}
      {cat === "base" ? (
        <MobileBaseMarket />
      ) : cat === "vote" ? (
        <MobileCoinVote />
      ) : (
        <>
          {!search && (
            <TopMovers markets={rows} loading={marketsLoading} limit={3} compact />
          )}

          <p data-testid="text-market-discovery" className="px-4 py-2 text-[10px] leading-relaxed text-muted-foreground">
            {MARKET_DISCOVERY_NOTICE}
          </p>
          {/* ── Column headers ── */}
          <div className="flex items-center px-4 py-2 border-b border-border/30 bg-background/80">
            <div className="w-11 shrink-0" aria-hidden="true" />
            <button
              type="button"
              aria-label={`Sort by pair${sortKey === "base" ? `, currently ${sortDir === "asc" ? "ascending" : "descending"}` : ""}`}
              onClick={() => toggleSort("base")}
              className="flex items-center text-[11px] text-muted-foreground font-semibold flex-1"
            >
              Pair <SortIcon k="base" />
            </button>
            <button
              type="button"
              aria-label={`Sort by price${sortKey === "price" ? `, currently ${sortDir === "asc" ? "ascending" : "descending"}` : ""}`}
              onClick={() => toggleSort("price")}
              className="flex flex-col items-end text-[11px] text-muted-foreground font-semibold w-36 pr-3"
            >
              <span className="flex items-center gap-0.5">
                Price {quoteCurrency !== "USDT" && quoteCurrency !== "USDC" && (
                  <span className="text-primary/70">{getCurrencySymbol(quoteCurrency)}</span>
                )} <SortIcon k="price" />
              </span>
              <span className="flex items-center gap-2 text-[9px] font-normal mt-0.5">
                <span className="text-orange-400/70">₿ BTC</span>
                <span className="text-yellow-400/70">BSV</span>
              </span>
            </button>
            <button
              type="button"
              aria-label={`Sort by 24 hour change${sortKey === "chg" ? `, currently ${sortDir === "asc" ? "ascending" : "descending"}` : ""}`}
              onClick={() => toggleSort("chg")}
              className="flex items-center justify-center text-[11px] text-muted-foreground font-semibold w-[68px]"
            >
              Change <SortIcon k="chg" />
            </button>
          </div>

          {/* ── Market list ── */}
          {rows.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-20 text-muted-foreground text-sm">
              {search.trim().length < 2
                ? "Type at least 2 characters to search"
                : serverSearchLoading
                ? "Searching all markets…"
                : search && serverSearchError
                  ? serverSearchError
                  : cat === "favorites" ? "Star coins to add favorites" : search ? `No results for "${search}"` : "Loading…"}
            </div>
          ) : (
            <div>
              {rows.slice(0, visibleCount).map((m) => (
                <MexcRow
                  key={m.symbol}
                  m={m}
                  quoteCurrency={quoteCurrency}
                  btcUSD={BTC_USD}
                  bsvUSD={BSV_USD}
                  quoteUSD={CROSS_QUOTE_USD[m.quote] ?? 0}
                  isFav={favorites.has(m.symbol)}
                  onFav={() => toggleFav(m.symbol)}
                  onTrade={() => goTrade(m)}
                  onBuy={() => goTrade(m)}
                />
              ))}
              <p role="status" aria-live="polite" className="sr-only">
                Showing {Math.min(visibleCount, rows.length)} of {rows.length.toLocaleString()} pairs
              </p>
              {rows.length > visibleCount && nextVisibleCount(visibleCount, rows.length) > visibleCount && (
                <button
                  type="button"
                  aria-label={`Show more markets, currently showing ${visibleCount} of ${rows.length.toLocaleString()} pairs`}
                  onClick={() => setVisibleCount(v => nextVisibleCount(v, rows.length))}
                  className="min-h-[44px] w-full py-3 text-center text-xs font-bold text-primary"
                >
                  Show more ({visibleCount} of {rows.length.toLocaleString()} pairs)
                </button>
              )}
              {rows.length > visibleCount && nextVisibleCount(visibleCount, rows.length) <= visibleCount && (
                <p className="py-3 text-center text-xs text-muted-foreground">
                  Showing the first {visibleCount} pairs. Search to narrow the list.
                </p>
              )}
              {searchHasMore && (
                <div className="py-3 text-center text-xs text-muted-foreground">
                  Showing 50 matches. Add more letters to narrow your search.
                </div>
              )}
              {search && serverSearchLoading && (
                <div className="py-3 text-center text-xs text-muted-foreground">Searching all markets…</div>
              )}
            </div>
          )}
        </>
      )}
    </div>

    {walletSheetOpen && <MobileWalletSheet onClose={() => setWalletSheetOpen(false)} />}
    </>
  );
}

const STABLE_QUOTE_SET = new Set(["USDT", "USDC", "TUSD", "USDD", "USD", "BUSD"]);

function fmtCross(v: number, decimals: number): string {
  if (!v || v <= 0) return "—";
  if (v >= 1000)  return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (v >= 1)     return v.toFixed(decimals <= 4 ? 4 : decimals);
  if (v >= 0.001) return v.toFixed(6);
  if (v >= 1e-8)  return v.toFixed(8);
  // Sub-satoshi prices: extend decimal places to show 4 significant figures
  const mag = -Math.floor(Math.log10(v));
  return v.toFixed(Math.min(mag + 3, 18)).replace(/\.?0+$/, "");
}

const MexcRow = memo(function MexcRow({
  m, quoteCurrency, btcUSD, bsvUSD, quoteUSD, isFav, onFav, onTrade, onBuy
}: {
  m: MktRow; quoteCurrency: string;
  btcUSD: number; bsvUSD: number; quoteUSD: number;
  isFav: boolean; onFav: () => void; onTrade: () => void; onBuy: () => void;
}) {
  const { ref: rowRef, change } = useVisibleMarketChange<HTMLDivElement>(m.symbol, m.chg);
  const isUp = change !== null && change >= 0;

  // Apply currency conversion only when the pair's quote is a stablecoin (price is in USD)
  const isStableQuote = STABLE_QUOTE_SET.has(m.quote);
  const isFiatTarget  = FIAT_CURRENCIES.some(c => c.code === quoteCurrency);
  const showConverted = isStableQuote && (isFiatTarget || ["BTC","ETH","BNB","SOL","BSV"].includes(quoteCurrency));

  const displayPrice = showConverted ? convertFromUsd(m.price, quoteCurrency) : m.price;
  const currSym      = showConverted ? getCurrencySymbol(quoteCurrency) : "";

  // Cross-rate computation: convert price → USD → BTC / BSV
  const priceUSD = m.price * quoteUSD;
  const isBTCBase = m.base === "BTC";
  const isBSVBase = m.base === "BSV";
  const priceBTC  = isBTCBase ? 1 : (priceUSD > 0 && btcUSD > 0 ? priceUSD / btcUSD : 0);
  const priceBSV  = isBSVBase ? 1 : (priceUSD > 0 && bsvUSD > 0 ? priceUSD / bsvUSD : 0);

  return (
    <div ref={rowRef} className="flex items-center px-4 py-[9px] active:bg-secondary/30 transition-colors">
      <button
        type="button"
        onClick={onFav}
        aria-pressed={isFav}
        aria-label={isFav ? `Remove ${m.base}/${m.quote} from favourites` : `Add ${m.base}/${m.quote} to favourites`}
        className="flex h-11 w-11 shrink-0 items-center justify-center"
      >
        <Star size={13} aria-hidden="true" className={isFav ? "fill-green-400 text-green-400" : "text-muted-foreground/30"} />
      </button>

      <button type="button" onClick={onTrade} aria-label={`View ${m.base}/${m.quote} market`} className="mr-1 flex h-11 w-11 shrink-0 items-center justify-center">
        <CoinLogo symbol={m.base} size={32} />
      </button>

      <div className="flex-1 text-left min-w-0 flex flex-col gap-[2px]">
        <button type="button" onClick={onTrade} aria-label={`View ${m.base}/${m.quote} market. Listing is for discovery; trading readiness is checked on the trade screen`} className="min-h-[44px] text-left">
          <div className="flex items-center gap-1">
            <span className="text-[14px] font-semibold text-foreground leading-tight">{m.base}</span>
            <span className="text-[12px] text-muted-foreground font-normal">/{m.quote}</span>
            {m.type === "futures" && (
              <span className="ml-1 text-[9px] font-bold text-green-400 bg-green-500/15 px-1 py-0.5 rounded border border-green-500/25">PERP</span>
            )}
          </div>
          <div className="flex items-center gap-2 text-[10px] text-muted-foreground/60 font-medium leading-none">
            <span>Vol {fmtShort(m.vol)}</span>
            {m.cap > 0 && (
              <>
                <span className="opacity-30">·</span>
                <span>Cap {fmtShort(m.cap)}</span>
              </>
            )}
          </div>
        </button>
        <ContractAddressBadge baseAsset={m.base} variant="inline" className="mt-[1px]" />
      </div>

      <button type="button" onClick={onTrade} aria-label={`View ${m.base}/${m.quote} market, price ${currSym}${fmt(displayPrice)}`} className="min-h-[44px] text-right pr-3 w-36 shrink-0">
        <span className="text-[14px] font-semibold text-foreground tabular-nums leading-tight block">
          {currSym}{fmt(displayPrice)}
        </span>
        <span className="flex flex-col items-end gap-0 mt-[2px]">
          <span className="text-[9px] text-orange-400 tabular-nums leading-none font-medium">
            {isBTCBase ? "1 BTC" : `₿ ${fmtCross(priceBTC, 8)}`}
          </span>
          <span className="text-[9px] text-yellow-400 tabular-nums leading-none font-medium mt-[1px]">
            {isBSVBase ? "1 BSV" : `⚡ ${fmtCross(priceBSV, 4)}`}
          </span>
        </span>
      </button>

      <button
        type="button"
        onClick={onBuy}
        aria-label={`View ${m.base}/${m.quote} market, 24 hour change ${change === null ? "unavailable" : `${change.toFixed(2)} percent`}`}
        className={cn(
          "min-h-[44px] min-w-[68px] px-2 py-[3px] rounded-md flex items-center justify-center shrink-0 tabular-nums",
          change === null
            ? "bg-muted/20 text-muted-foreground border border-border/40"
            : isUp
            ? "bg-green-500/15 text-green-400 border border-green-500/30"
            : "bg-red-500/15 text-red-400 border border-red-500/30"
        )}
      >
        <span className="text-[11px] font-bold leading-none">
          {change === null ? "—" : `${isUp ? "+" : ""}${change.toFixed(2)}%`}
        </span>
      </button>
    </div>
  );
});
