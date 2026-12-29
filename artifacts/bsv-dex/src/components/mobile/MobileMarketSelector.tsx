import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { X, Search, Star, ChevronUp, ChevronDown, ArrowLeftRight, Info, RefreshCw } from "lucide-react";
import { CoinInfoSheet } from "@/components/mobile/CoinInfoSheet";
import { useLocation } from "wouter";
import { CoinLogo } from "@/components/CoinLogo";
import {
  BSV_MARKETS, BTC_MARKETS, ETH_MARKETS, BCH_MARKETS, BNB_MARKETS,
  MATIC_MARKETS, AVAX_MARKETS, ARB_MARKETS, OP_MARKETS, FTM_MARKETS, CRO_MARKETS,
  MNT_MARKETS, ZK_MARKETS, SCR_MARKETS, LINEA_MARKETS,
  AI_MARKETS, SOL_MARKETS, MEME_MARKETS, DEFI_MARKETS, NEW_MARKETS,
  GAMING_MARKETS, COSMOS_MARKETS,
  RWA_MARKETS, EXCHANGE_MARKETS,
  DEPIN_MARKETS, BRC20_MARKETS, UNISWAP_MARKETS, PANCAKE_MARKETS,
} from "@/lib/mock-data";
import { useLetsExchangePairs } from "@/hooks/useLetsExchangePairs";
import { useSSPairs } from "@/hooks/useSSPairs";
import { useMarketSearch } from "@/hooks/useStagedMarkets";
import { useGeckoTerminalPools } from "@/hooks/useGeckoTerminalPools";
import { buildReownOrderbookMarkets, readReownReferenceTicker } from "@/lib/reownOrderbookMarkets";
import { cn, marketMatchesQuery } from "@/lib/utils";
import { getCoinInfo, getTagColor } from "@/lib/coinInfo";
import { API_BASE } from "@/lib/api";


function fmt(p: number): string {
  if (!p && p !== 0) return "—";
  if (p >= 10000)  return p.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (p >= 100)    return p.toFixed(2);
  if (p >= 1)      return p.toFixed(4);
  if (p >= 0.01)   return p.toFixed(4);
  if (p >= 0.0001) return p.toFixed(6);
  return p.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
}

function normalise(m: any) {
  const base     = m.baseAsset  ?? m.base  ?? m.symbol?.split(/[-/]/)[0] ?? "";
  const quote    = m.quoteAsset ?? m.quote ?? "USDT";
  const price    = parseFloat(m.lastPrice ?? m.price) || 0;
  const chg      = parseFloat(m.priceChangePercent24h ?? m.priceChangePercent ?? m.change) || 0;
  const type     = m.type ?? (m.symbol?.includes("PERP") ? "futures" : "spot");
  const symbol   = m.symbol ?? `${base}-${quote}`;
  const network  = (m.network ?? m.networkName ?? undefined) as string | undefined;
  const swapOnly = m.swapOnly === true;      // true for AOS pairs (from LE)
  const reownOrderbook = m.reownOrderbook === true;
  return { symbol, base, quote, price, chg, type, network, swapOnly, reownOrderbook };
}

type NormRow = ReturnType<typeof normalise> & {
  changeStatus?: "live" | "reference" | "loading" | "unavailable" | "not_requested";
};
type UsdSub  = "USDT" | "USDC" | "TUSD" | "USDD";

function tickerEndpointSymbol(symbol: string): string {
  return symbol.includes("/") ? symbol : symbol.replace(/^([^-]+)-/, "$1/");
}

const USD_SUBS: UsdSub[] = ["USDT", "USDC", "TUSD", "USDD"];
type Cat = "all" | "favorites" | "usd" | "new" | "btc" | "eth" | "reown" | "bnb" | "matic" | "avax" | "arb" | "op" | "ftm" | "cro" | "bch" | "bsv" | "ai" | "sol" | "meme" | "defi" | "mnt" | "zk" | "scr" | "linea" | "futures" | "gaming" | "cosmos" | "rwa" | "exchange" | "depin" | "brc20" | "uniswap" | "pancake";

const CATS: { id: Cat; label: string }[] = [
  { id: "favorites", label: "Favs"      },
  { id: "all",       label: "All"       },
  { id: "new",       label: "NEW"       },
  { id: "usd",       label: "USD"       },
  { id: "btc",       label: "BTC"       },
  { id: "bsv",       label: "⚡ BSV"    },
  { id: "eth",       label: "ETH"       },
  { id: "reown",     label: "REOWN"     },
  { id: "bnb",       label: "BNB"       },
  { id: "matic",     label: "MATIC"     },
  { id: "avax",      label: "AVAX"      },
  { id: "arb",       label: "ARB"       },
  { id: "op",        label: "OP"        },
  { id: "ftm",       label: "FTM"       },
  { id: "cro",       label: "CRO"       },
  { id: "linea",     label: "LINEA"     },
  { id: "zk",        label: "ZK"        },
  { id: "scr",       label: "SCROLL"    },
  { id: "mnt",       label: "MNT"       },
  { id: "sol",       label: "SOL"       },
  { id: "bch",       label: "BCH"       },
  { id: "ai",        label: "AI"        },
  { id: "depin",     label: "DePIN"     },
  { id: "meme",      label: "MEME"      },
  { id: "defi",      label: "DEFI"      },
  { id: "gaming",    label: "GAMING"    },
  { id: "cosmos",    label: "COSMOS"    },
  { id: "rwa",       label: "RWA"       },
  { id: "exchange",  label: "EXCHANGE"  },
  { id: "brc20",     label: "BRC-20"    },
  { id: "uniswap",   label: "UNISWAP"   },
  { id: "pancake",   label: "PANCAKE"   },
  { id: "futures",   label: "Futures"   },
];

/** Chain tabs shown in the top "by network" row — ordered by importance */
const CHAIN_TABS: { id: Cat; icon: string; name: string }[] = [
  { id: "bsv",   icon: "⚡", name: "BSV"      },
  { id: "btc",   icon: "₿",  name: "BTC"      },
  { id: "eth",   icon: "⟠",  name: "ETH"      },
  { id: "sol",   icon: "◎",  name: "SOL"      },
  { id: "bnb",   icon: "🟡", name: "BNB"      },
  { id: "bch",   icon: "🔶", name: "BCH"      },
  { id: "matic", icon: "🟣", name: "Polygon"  },
  { id: "avax",  icon: "🔺", name: "AVAX"     },
  { id: "arb",   icon: "🔷", name: "Arbitrum" },
  { id: "op",    icon: "🔴", name: "Optimism" },
  { id: "zk",    icon: "⚡", name: "zkSync"   },
  { id: "linea", icon: "⬛", name: "Linea"    },
  { id: "scr",   icon: "📜", name: "Scroll"   },
  { id: "mnt",   icon: "🟢", name: "Mantle"   },
  { id: "ftm",   icon: "👻", name: "Fantom"   },
  { id: "cro",   icon: "⬡",  name: "Cronos"   },
];

/** Topic/theme tabs shown in the bottom "by category" row */
const TOPIC_TABS: { id: Cat; label: string }[] = [
  { id: "favorites", label: "⭐ Favs"    },
  { id: "all",       label: "All"        },
  { id: "usd",       label: "💵 USD"     },
  { id: "new",       label: "🆕 NEW"     },
  { id: "ai",        label: "🤖 AI"      },
  { id: "meme",      label: "🐸 MEME"    },
  { id: "defi",      label: "🏦 DeFi"    },
  { id: "depin",     label: "📡 DePIN"   },
  { id: "gaming",    label: "🎮 Gaming"  },
  { id: "rwa",       label: "🏛 RWA"     },
  { id: "cosmos",    label: "⚛ Cosmos"  },
  { id: "brc20",     label: "BRC-20"     },
  { id: "exchange",  label: "Exchange"   },
  { id: "uniswap",   label: "🦄 Uni"     },
  { id: "pancake",   label: "🥞 Cake"    },
  { id: "reown",     label: "Reown"      },
  { id: "futures",   label: "📈 Futures" },
];

// Maps each OrahDEX chain category to keywords found in LE network names.
const CAT_NETWORKS: Partial<Record<Cat, string[]>> = {
  btc:     ["bitcoin", "btc"],
  eth:     ["ethereum", "eth", "erc20"],
  bnb:     ["bsc", "binance", "bnb", "bep20", "bep2"],
  matic:   ["polygon", "matic"],
  avax:    ["avalanche", "avax"],
  arb:     ["arbitrum"],
  op:      ["optimism"],
  ftm:     ["fantom", "ftm"],
  cro:     ["cronos", "cro"],
  bch:     ["bitcoin-cash", "bch", "bitcoincash"],
  bsv:     ["bsv", "bitcoin-sv", "bitcoinsv"],
  sol:     ["solana", "sol"],
  mnt:     ["mantle", "mnt"],
  zk:      ["zksync"],
  scr:     ["scroll"],
  linea:   ["linea"],
  cosmos:  ["cosmos", "ibc", "cosmoshub"],
  brc20:   ["bitcoin", "btc"],
  uniswap: ["ethereum", "eth", "erc20"],
  pancake: ["bsc", "binance", "bnb", "bep20"],
};

// Preferred quote order when picking a single AOS pair per coin in each chain tab.
const CAT_PREFERRED_QUOTE: Partial<Record<Cat, string[]>> = {
  btc:     ["BTC",  "USDT", "USDC"],
  eth:     ["ETH",  "USDT", "USDC"],
  bnb:     ["BNB",  "USDT", "USDC"],
  matic:   ["MATIC","USDT", "USDC"],
  avax:    ["AVAX", "USDT", "USDC"],
  arb:     ["ETH",  "USDT", "USDC"],
  op:      ["ETH",  "USDT", "USDC"],
  ftm:     ["FTM",  "USDT", "USDC"],
  cro:     ["CRO",  "USDT", "USDC"],
  bch:     ["BCH",  "USDT", "USDC"],
  bsv:     ["BSV",  "USDT", "USDC"],
  sol:     ["SOL",  "USDT", "USDC"],
  mnt:     ["MNT",  "USDT", "USDC"],
  zk:      ["ETH",  "USDT", "USDC"],
  scr:     ["ETH",  "USDT", "USDC"],
  linea:   ["ETH",  "USDT", "USDC"],
  cosmos:  ["ATOM", "USDT", "USDC"],
  brc20:   ["BTC",  "USDT", "USDC"],
  uniswap: ["ETH",  "USDT", "USDC"],
  pancake: ["BNB",  "USDT", "USDC"],
};

function getRows(
  cat: Cat,
  usdSub: UsdSub,
  livePrice: Map<string, NormRow>,
  favorites: Set<string>,
  aosPairs: NormRow[],   // swap-only (AOS) pairs from LetsExchange
  apiRows: NormRow[],    // all DB pairs normalised
  reownRows: NormRow[],
  futuresRows: NormRow[],
) {
  const enrichFromLiveCatalog = (catalog: any[]): NormRow[] =>
    catalog.flatMap(m => {
      const n = normalise(m);
      const live = livePrice.get(n.symbol) ?? livePrice.get(tickerEndpointSymbol(n.symbol));
      if (!live || live.price <= 0) return [];
      return [{ ...n, symbol: live.symbol, price: live.price, chg: live.chg }];
    });

  /** All DB spot pairs for a given quote currency, priced > 0, sorted by base */
  const dbByQuote = (quote: string): NormRow[] =>
    apiRows
      .filter(m => m.quote === quote && m.type !== "futures")
      .sort((a, b) => a.base.localeCompare(b.base));

  // Merge native rows with ONE AOS row per unique base coin (best quote for the chain).
  const mergeAOS = (native: NormRow[], keywords: string[], quotePriority: string[]): NormRow[] => {
    const seenSymbols = new Set(native.map(r => r.symbol));
    const seenBases   = new Set(native.map(r => r.base));

    const eligible = aosPairs.filter(p => {
      const net = (p.network ?? "").toLowerCase();
      return keywords.some(kw => net.includes(kw));
    });

    const byBase = new Map<string, NormRow[]>();
    for (const p of eligible) {
      if (!byBase.has(p.base)) byBase.set(p.base, []);
      byBase.get(p.base)!.push(p);
    }

    const extra: NormRow[] = [];
    for (const [base, pairs] of byBase) {
      if (seenBases.has(base)) continue;
      let best: NormRow | undefined;
      for (const q of quotePriority) {
        best = pairs.find(p => p.quote === q);
        if (best) break;
      }
      best = best ?? pairs[0];
      if (best && !seenSymbols.has(best.symbol)) extra.push(best);
    }

    extra.sort((a, b) => a.base.localeCompare(b.base));
    return [...native, ...extra];
  };

  /**
   * Chain-quote tab: use priced DB pairs and live AOS references for that network.
   */
  const chainFromDB = (quote: string, c: Cat, fallbackMock: any[]): NormRow[] => {
    const db            = dbByQuote(quote);
    const keywords      = CAT_NETWORKS[c] ?? [];
    const quotePriority = CAT_PREFERRED_QUOTE[c] ?? ["USDT", "USDC"];
    const native        = db.length > 0 ? db : enrichFromLiveCatalog(fallbackMock);
    return mergeAOS(native, keywords, quotePriority);
  };

  /**
   * BTC / BSV tabs: all DB pairs for that quote + ALL AOS pairs quoted in it
   * (BTC and BSV span every chain, so we don't filter by network).
   */
  const quoteAllPairs = (quote: string, fallbackMock: any[]): NormRow[] => {
    const db     = dbByQuote(quote);
    const native = db.length > 0 ? db : enrichFromLiveCatalog(fallbackMock);
    const seenSymbols = new Set(native.map(r => r.symbol));
    const seenBases   = new Set(native.map(r => r.base));
    // Deduplicate within AOS pairs by base — same coin on multiple chains → show once (best price)
    const aosByBase = new Map<string, NormRow>();
    for (const p of aosPairs) {
      if (p.quote !== quote) continue;
      if (seenBases.has(p.base) || seenSymbols.has(p.symbol)) continue;
      const cur = aosByBase.get(p.base);
      if (!cur || p.price > cur.price) aosByBase.set(p.base, p);
    }
    const aos = Array.from(aosByBase.values()).sort((a, b) => a.base.localeCompare(b.base));
    return [...native, ...aos];
  };

  /** Category tabs use catalog membership only when an exact current price exists. */
  const chainRows = (mock: any[], c: Cat): NormRow[] => {
    const native        = enrichFromLiveCatalog(mock);
    const keywords      = CAT_NETWORKS[c];
    const quotePriority = CAT_PREFERRED_QUOTE[c] ?? ["USDT", "USDC"];
    if (!keywords) return native;
    return mergeAOS(native, keywords, quotePriority);
  };

  // "All" pool = all native spot + AOS pairs not already native (priced only)
  const nativeSymbols = new Set(apiRows.filter(m => m.type !== "futures").map(m => m.symbol));
  const nativeBases   = new Set(apiRows.filter(m => m.type !== "futures").map(m => m.base));
  // Deduplicate AOS by base coin — LE lists the same coin on multiple chains.
  // Keep one entry per base (highest price = most liquid network).
  const aosOnly = (() => {
    const bestByBase = new Map<string, NormRow>();
    for (const p of aosPairs) {
      if (nativeSymbols.has(p.symbol) || nativeBases.has(p.base)) continue;
      const cur = bestByBase.get(p.base);
      if (!cur || p.price > cur.price) bestByBase.set(p.base, p);
    }
    return Array.from(bestByBase.values());
  })();
  const allSpot = () => {
    const merged = new Map<string, NormRow>();
    // 1. DB rows — authoritative live prices (includes LE/SS DB entries)
    for (const m of apiRows) {
      if (m.type !== "futures") merged.set(m.symbol, m);
    }
    // 2. AOS swap-only pairs not already covered by the API.
    for (const m of aosOnly) {
      if (!merged.has(m.symbol)) merged.set(m.symbol, m);
    }
    return Array.from(merged.values()).sort((a, b) => a.base.localeCompare(b.base));
  };

  switch (cat) {
    case "all":       return allSpot();
    case "favorites": return allSpot().filter(m => favorites.has(m.symbol));
    case "usd":       return quoteAllPairs(usdSub, []);
    case "new":       return chainRows(NEW_MARKETS,   cat);
    // ── Chain-quote tabs: DB-backed ────────────────────────────────────────────
    case "btc":       return quoteAllPairs("BTC",   BTC_MARKETS);
    case "bsv":       return quoteAllPairs("BSV",   BSV_MARKETS);
    case "eth":       return quoteAllPairs("ETH",  ETH_MARKETS);
    case "reown":     return reownRows;
    case "bnb":       return chainFromDB("BNB",   cat, BNB_MARKETS);
    case "sol":       return chainFromDB("SOL",   cat, SOL_MARKETS);
    case "bch":       return chainFromDB("BCH",   cat, BCH_MARKETS);
    case "matic":     return chainFromDB("MATIC", cat, MATIC_MARKETS);
    case "avax":      return chainFromDB("AVAX",  cat, AVAX_MARKETS);
    case "arb":       return chainFromDB("ARB",   cat, ARB_MARKETS);
    case "op":        return chainFromDB("OP",    cat, OP_MARKETS);
    case "ftm":       return chainFromDB("FTM",   cat, FTM_MARKETS);
    case "cro":       return chainFromDB("CRO",   cat, CRO_MARKETS);
    case "mnt":       return chainFromDB("MNT",   cat, MNT_MARKETS);
    case "zk":        return chainFromDB("ZK",    cat, ZK_MARKETS);
    case "scr":       return chainFromDB("SCR",   cat, SCR_MARKETS);
    case "linea":     return chainFromDB("LINEA", cat, LINEA_MARKETS);
    // ── Category/topic tabs: static enrich + AOS ──────────────────────────────
    case "ai":        return chainRows(AI_MARKETS,       cat);
    case "meme":      return chainRows(MEME_MARKETS,     cat);
    case "defi":      return chainRows(DEFI_MARKETS,     cat);
    case "gaming":    return chainRows(GAMING_MARKETS,   cat);
    case "cosmos":    return chainRows(COSMOS_MARKETS,   cat);
    case "rwa":       return enrichFromLiveCatalog(RWA_MARKETS);
    case "exchange":  return enrichFromLiveCatalog(EXCHANGE_MARKETS);
    case "depin":     return chainRows(DEPIN_MARKETS,    cat);
    case "brc20":     return chainRows(BRC20_MARKETS,    cat);
    case "uniswap":   return chainRows(UNISWAP_MARKETS,  cat);
    case "pancake":   return chainRows(PANCAKE_MARKETS,  cat);
    case "futures":   return futuresRows;
    default:          return [];
  }
}

interface Props {
  open: boolean;
  onClose: () => void;
  currentSymbol?: string;
  defaultCat?: Cat;
  mode?: "spot" | "futures";
}

const SPOT_CATS    = CATS.filter(c => c.id !== "futures");
const FUTURES_CATS: { id: Cat; label: string }[] = [{ id: "futures", label: "Futures" }];

const PAGE = 150; // rows per infinite-scroll page

export function MobileMarketSelector({ open, onClose, currentSymbol, defaultCat, mode }: Props) {
  const [, navigate]  = useLocation();
  const queryClient   = useQueryClient();
  const effectiveCats = mode === "futures" ? FUTURES_CATS : mode === "spot" ? SPOT_CATS : CATS;
  const resolvedDefault: Cat = mode === "futures" ? "futures" : (defaultCat ?? "usd");

  const [cat, setCat]         = useState<Cat>(resolvedDefault);
  const [usdSub, setUsdSub]   = useState<UsdSub>("USDT");
  const [search, setSearch]   = useState("");
  const {
    results: serverSearchResults,
    loading: serverSearchLoading,
    error: serverSearchError,
  } = useMarketSearch(search, { debounceMs: 300 });
  const [sortKey, setSortKey] = useState<"base"|"price"|"chg">("base");
  const [sortDir, setSortDir] = useState<"asc"|"desc">("asc");
  const [infoCoin, setInfoCoin] = useState<string | null>(null);
  const [renderCount, setRenderCount] = useState(PAGE);
  const [visibleTickerSymbols, setVisibleTickerSymbols] = useState<string[]>([]);
  const [pulling, setPulling]   = useState(false);
  const [pullDist, setPullDist] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const scrollRef   = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const touchStartY = useRef(0);
  const [favorites, setFavorites] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem("market_favorites");
      return raw ? new Set<string>(JSON.parse(raw)) : new Set<string>();
    } catch { return new Set<string>(); }
  });

  // Reset sort only (keep the user's last chain/category between opens)
  useEffect(() => {
    if (open) {
      setSortKey("base");
      setSortDir("asc");
    }
  }, [open]);

  // Only reset the category when the mode itself changes (spot ↔ futures)
  const prevModeRef = useRef(mode);
  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      setCat(mode === "futures" ? "futures" : (defaultCat ?? "usd"));
    }
  }, [mode, defaultCat]);

  // Reset render count whenever filters change so the list starts from the top
  useEffect(() => {
    setRenderCount(PAGE);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [cat, usdSub, search, sortKey, sortDir]);

  // Infinite scroll — grow render window when sentinel comes into view
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) setRenderCount(n => n + PAGE); },
      { root: scrollRef.current, rootMargin: "200px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [cat, usdSub, search, sortKey, sortDir]);

  // Pull-to-refresh handlers
  const doRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["markets"] }),
      queryClient.invalidateQueries({ queryKey: ["evm-orderbook-settlement-config", 1] }),
    ]);
    await Promise.all([
      queryClient.refetchQueries({ queryKey: ["markets"] }),
      queryClient.refetchQueries({ queryKey: ["evm-orderbook-settlement-config", 1] }),
    ]);
    setRefreshing(false);
  }, [queryClient]);

  const onTouchStart = useCallback((e: React.TouchEvent) => {
    if ((scrollRef.current?.scrollTop ?? 0) === 0) {
      touchStartY.current = e.touches[0].clientY;
    } else {
      touchStartY.current = -1;
    }
  }, []);

  const onTouchMove = useCallback((e: React.TouchEvent) => {
    if (touchStartY.current < 0) return;
    const delta = e.touches[0].clientY - touchStartY.current;
    if (delta > 0) {
      setPulling(true);
      setPullDist(Math.min(delta * 0.45, 72));
    }
  }, []);

  const onTouchEnd = useCallback(() => {
    if (pullDist >= 52 && !refreshing) doRefresh();
    setPulling(false);
    setPullDist(0);
    touchStartY.current = -1;
  }, [pullDist, refreshing, doRefresh]);

  // Native market data (prices / changes)
  const {
    data: apiData,
    isError: marketListError,
    isPending: marketListLoading,
  } = useQuery({
    queryKey: ["markets"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/markets?pricedOnly=true&compact=1&limit=500`);
      if (!r.ok) throw new Error("Failed");
      return r.json();
    },
    staleTime: 25_000,
    refetchInterval: 30_000,
  });

  const { data: futuresData = [] } = useQuery({
    queryKey: ["futures-reference-markets"],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/futures/markets`, { cache: "no-store" });
      if (!response.ok) throw new Error("External futures references unavailable");
      return response.json();
    },
    enabled: open && mode === "futures",
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });

  const tickerSymbol = currentSymbol ? tickerEndpointSymbol(currentSymbol) : "";
  const { data: selectedTicker } = useQuery({
    queryKey: ["ticker", tickerSymbol],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/markets/${encodeURIComponent(tickerSymbol)}/ticker`);
      if (!response.ok) throw new Error("Selected market ticker unavailable");
      return response.json();
    },
    enabled: open && mode !== "futures" && !!tickerSymbol,
    staleTime: 3_000,
    refetchInterval: 5_000,
    retry: false,
  });

  const {
    data: orderbookSettlement = { available: false },
    isError: orderbookConfigError,
    isPending: orderbookConfigLoading,
  } = useQuery({
    queryKey: ["evm-orderbook-settlement-config", 1],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/orders/evm-settlement/config`, { cache: "no-store" });
      if (!response.ok) return { available: false };
      return response.json();
    },
    enabled: open,
    staleTime: 60_000,
    retry: 1,
  });

  // AOS pairs from LetsExchange — available to trade via Swap tab
  const { pairs: rawAosPairs } = useLetsExchangePairs({ all: true });
  // SimpleSwap pairs — combined with LE for chain-specific tabs
  const { pairs: rawSsPairs } = useSSPairs({ all: true });

  const aosPairs = useMemo<NormRow[]>(() => {
    // Merge LetsExchange + SimpleSwap into one pool, deduplicated by base:quote.
    const toNorm = (p: { symbol: string; baseAsset: string; quoteAsset: string; lastPrice: number; priceChangePercent24h: number; network?: string | null; networkName?: string | null }): NormRow => ({
      symbol:   p.symbol,
      base:     p.baseAsset,
      quote:    p.quoteAsset,
      price:    p.lastPrice ?? 0,
      chg:      p.priceChangePercent24h ?? 0,
      type:     "spot" as const,
      network:  p.network ?? p.networkName ?? undefined,
      swapOnly: true as const,
      reownOrderbook: false,
    });
    const all = [
      ...(rawAosPairs ?? []).map(toNorm),
      ...(rawSsPairs  ?? []).map(toNorm),
    ].filter((pair) => pair.price > 0);
    // Deduplicate: same base+quote on multiple chains/providers → keep highest price.
    const best = new Map<string, NormRow>();
    for (const p of all) {
      const key = `${p.base.toUpperCase()}:${p.quote.toUpperCase()}`;
      const ex = best.get(key);
      if (!ex || p.price > ex.price) best.set(key, p);
    }
    return [...best.values()];
  }, [rawAosPairs, rawSsPairs]);

  const rawApiRows = useMemo<NormRow[]>(
    () => (Array.isArray(apiData) ? apiData : []).map(normalise).filter((market) => market.price > 0),
    [apiData]
  );

  const reownRows = useMemo<NormRow[]>(
    () => orderbookSettlement.available
      ? buildReownOrderbookMarkets(
          orderbookSettlement.supportedPairs,
          (Array.isArray(apiData) ? apiData : []) as any[],
        ).map(normalise)
      : [],
    [orderbookSettlement.available, orderbookSettlement.supportedPairs, apiData]
  );

  // Keep bridge swaps in Swap, but expose the matching allowlisted Ethereum
  // asset here as an escrow-backed order-book option.
  const apiRows = useMemo<NormRow[]>(() => {
    const merged = new Map(rawApiRows.map((market) => [market.symbol, market]));
    for (const market of reownRows) merged.set(market.symbol, market);
    return [...merged.values()];
  }, [rawApiRows, reownRows]);

  const futuresRows = useMemo<NormRow[]>(() =>
    (Array.isArray(futuresData) ? futuresData : [])
      .filter((market: any) =>
        market?.source === "hyperliquid" &&
        market?.executionAvailable === false &&
        Number(market.lastPrice) > 0
      )
      .map((market: any) => ({
        ...normalise(market),
        changeStatus: "unavailable" as const,
      })),
  [futuresData]);

  const livePrice = useMemo(() => new Map(
    apiRows.map((m: NormRow) => [m.symbol, m])
  ), [apiRows]);

  // Full symbol pool: apiRows + every AOS pair by exact symbol (no base dedup).
  // Used for search AND favorites so any starred symbol — even if it's not
  // the "best quote" for its base — can always be found.
  const fullPool = useMemo<NormRow[]>(() => {
    const merged = new Map<string, NormRow>();
    for (const m of apiRows) merged.set(m.symbol, m);
    for (const p of aosPairs) {
      if (!merged.has(p.symbol)) merged.set(p.symbol, p);
    }
    return Array.from(merged.values());
  }, [apiRows, aosPairs]);

  // Alias kept for search path (same data, no extra cost)
  const globalRows = fullPool;

  // Live on-chain data from GeckoTerminal (chain tabs only, cached 90s)
  const { data: geckoRows } = useGeckoTerminalPools(cat);
  const _svrRows: NormRow[] = search
    ? serverSearchResults
        .filter((m: any) => m.symbol && Number(m.lastPrice ?? m.price) > 0 && !globalRows.some(r => r.symbol === m.symbol))
        .map((m: any) => normalise({ ...m, type: m.type ?? "catalog" }))
    : [];
  let rows: NormRow[] = search
    ? [
        ...globalRows.filter(m => marketMatchesQuery(m.base, m.quote, m.symbol, search)),
        ..._svrRows,
      ]
    : cat === "favorites"
      // Use the full (no-base-dedup) pool so any starred symbol is always found,
      // regardless of whether it was the "best quote" for its base coin.
      ? fullPool.filter(m => favorites.has(m.symbol)).sort((a, b) => a.base.localeCompare(b.base))
      : getRows(cat, usdSub, livePrice, favorites, aosPairs, apiRows, reownRows, futuresRows);

  // Merge GeckoTerminal live data: update prices for known tokens, append new ones
  if (!search && geckoRows.length > 0) {
    const geckoByBase = new Map(geckoRows.map(g => [g.base, g]));
    rows = rows.map(r => {
      const g = geckoByBase.get(r.base);
      return g && g.price > 0 ? { ...r, price: g.price, chg: g.chg } : r;
    });
    const existingBases = new Set(rows.map(r => r.base));
    const newRows: NormRow[] = geckoRows
      .filter(g => !existingBases.has(g.base) && g.price > 0)
      .map(g => ({ symbol: g.symbol, base: g.base, quote: g.quote, price: g.price, chg: g.chg, type: "spot" as const, network: g.network, swapOnly: true, reownOrderbook: false }));
    rows = [...rows, ...newRows];
  }

  if (mode !== "futures" && currentSymbol && selectedTicker) {
    const pair = currentSymbol.replace(/^([^-]+)-/, "$1/").replace(/-PERP$/i, "").split(/[/-]/);
    const selectedBase = pair[0]?.toUpperCase();
    const selectedQuote = pair[1]?.toUpperCase();
    const livePrice = Number(selectedTicker.lastPrice);
    const liveChange = Number(selectedTicker.priceChangePercent ?? selectedTicker.priceChangePercent24h);
    rows = rows.map((row) => {
      if (row.base.toUpperCase() !== selectedBase || row.quote.toUpperCase() !== selectedQuote) return row;
      return {
        ...row,
        ...(Number.isFinite(livePrice) && livePrice > 0 ? { price: livePrice } : {}),
        ...(Number.isFinite(liveChange) ? { chg: liveChange } : {}),
      };
    });
  }

  // Pair charts require a real current price. Unpriced conversion-only assets
  // remain discoverable in the dedicated Swap currency picker instead.
  rows = rows.filter((market) => market.price > 0);

  // Track the actual visible rows, not just the first N rows in the list. This
  // keeps ticker lookups bounded while covering any part of a long market list.
  useEffect(() => {
    if (!open) {
      setVisibleTickerSymbols([]);
      return;
    }
    const root = scrollRef.current;
    if (!root) return;
    const visible = new Set<string>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const symbol = (entry.target as HTMLElement).dataset.marketSymbol;
        if (!symbol) continue;
        if (entry.isIntersecting) visible.add(symbol);
        else visible.delete(symbol);
      }
      setVisibleTickerSymbols(Array.from(visible));
    }, { root, rootMargin: "180px 0px" });

    root.querySelectorAll<HTMLElement>("[data-market-symbol]").forEach((row) => observer.observe(row));
    return () => observer.disconnect();
  }, [open, rows.length, renderCount, cat, usdSub, search, sortKey, sortDir]);

  const rowsBySymbol = new Map(rows.map((row) => [row.symbol, row]));
  const tickerCandidates = visibleTickerSymbols
    .map((symbol) => rowsBySymbol.get(symbol))
    .filter((row): row is NormRow => !!row && row.price > 0 && !row.swapOnly);
  const tickerQueries = useQueries({
    queries: tickerCandidates.map((row) => {
      const symbol = tickerEndpointSymbol(row.symbol);
      return {
        queryKey: ["ticker", symbol],
        queryFn: async () => {
          const response = await fetch(`${API_BASE}/markets/${encodeURIComponent(symbol)}/ticker`);
          if (!response.ok) throw new Error(`Ticker request failed: ${response.status}`);
          return response.json();
        },
        enabled: open,
        staleTime: 60_000,
        gcTime: 5 * 60_000,
        retry: false,
      };
    }),
  });
  const liveTickerBySymbol = new Map<string, { price: number; change: number; source: "live" | "reference" }>();
  const tickerStatusBySymbol = new Map<string, "loading" | "unavailable">();
  tickerCandidates.forEach((row, index) => {
    const query = tickerQueries[index];
    const livePrice = Number(query?.data?.lastPrice);
    const liveChange = Number(query?.data?.priceChangePercent ?? query?.data?.priceChangePercent24h);
    if (Number.isFinite(liveChange)) {
      liveTickerBySymbol.set(row.symbol, {
        price: Number.isFinite(livePrice) && livePrice > 0 ? livePrice : row.price,
        change: liveChange,
        source: "live",
      });
    } else if (row.reownOrderbook) {
      const reference = readReownReferenceTicker(query?.data?.referenceTicker);
      if (reference) {
        liveTickerBySymbol.set(row.symbol, {
          price: reference.price,
          change: reference.change,
          source: "reference",
        });
      } else if (query?.isPending || query?.isFetching) {
        tickerStatusBySymbol.set(row.symbol, "loading");
      } else {
        tickerStatusBySymbol.set(row.symbol, "unavailable");
      }
    } else if (query?.isPending || query?.isFetching) {
      tickerStatusBySymbol.set(row.symbol, "loading");
    } else {
      tickerStatusBySymbol.set(row.symbol, "unavailable");
    }
  });
  rows = rows.map((row) => {
    const live = liveTickerBySymbol.get(row.symbol);
    if (live) return { ...row, price: live.price, chg: live.change, changeStatus: live.source };
    const tickerStatus = tickerStatusBySymbol.get(row.symbol);
    if (tickerStatus) return { ...row, changeStatus: tickerStatus };
    if (row.chg === 0) {
      return { ...row, changeStatus: "not_requested" };
    }
    return row;
  });

  rows = [...rows].sort((a, b) => {
    let v = 0;
    if (sortKey === "base")  v = a.base.localeCompare(b.base);
    if (sortKey === "price") v = a.price - b.price;
    if (sortKey === "chg")   v = a.chg - b.chg;
    return sortDir === "asc" ? v : -v;
  });

  // Infinite-scroll window — render PAGE rows at a time; sentinel triggers more
  const totalRows = rows.length;
  const hasMore   = totalRows > renderCount;
  if (hasMore) rows = rows.slice(0, renderCount);

  const toggleSort = (k: "base"|"price"|"chg") => {
    if (sortKey === k) setSortDir(d => d === "asc" ? "desc" : "asc");
    else { setSortKey(k); setSortDir("desc"); }
  };

  const toggleFav = (sym: string) =>
    setFavorites(prev => {
      const n = new Set(prev);
      n.has(sym) ? n.delete(sym) : n.add(sym);
      try { localStorage.setItem("market_favorites", JSON.stringify([...n])); } catch {}
      return n;
    });

  const pick = (m: NormRow) => {
    const slug = m.symbol.replace(/\//g, "-");
    navigate(m.type === "futures" ? `/futures/${slug}` : `/trade/${slug}`);
    onClose();
  };

  function SortIcon({ k }: { k: "base"|"price"|"chg" }) {
    if (sortKey !== k) return (
      <span className="inline-flex flex-col ml-0.5 opacity-30">
        <ChevronUp className="w-2.5 h-2.5" />
        <ChevronDown className="w-2.5 h-2.5 -mt-1" />
      </span>
    );
    return sortDir === "asc"
      ? <ChevronUp className="inline w-3 h-3 ml-0.5 text-primary" />
      : <ChevronDown className="inline w-3 h-3 ml-0.5 text-primary" />;
  }

  return (
    <>
      {/* Backdrop */}
      <div
        className={cn(
          "fixed inset-0 z-40 bg-black/60 transition-opacity duration-200",
          open ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none"
        )}
        onClick={onClose}
      />

      {/* Slide-in drawer */}
      <div
        aria-hidden={!open}
        // @ts-expect-error inert is a valid HTML attribute; React types lag
        inert={!open ? "" : undefined}
        className={cn(
          "fixed top-0 left-0 bottom-0 z-50 w-[88vw] max-w-sm bg-background flex flex-col shadow-2xl transition-transform duration-250 ease-out",
          open ? "translate-x-0 visible" : "-translate-x-full invisible"
        )}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 pt-safe-top pt-4 pb-3 border-b border-border shrink-0">
          <span className="text-base font-bold">{mode === "futures" ? "Futures Pairs" : "Markets"}</span>
          <div className="flex items-center gap-1">
            <button
              onClick={doRefresh}
              disabled={refreshing}
              className="p-1.5 rounded-lg hover:bg-white/10 transition-colors"
              aria-label="Refresh markets"
            >
              <RefreshCw size={15} className={refreshing ? "animate-spin text-primary" : "text-muted-foreground"} />
            </button>
            <button type="button" onClick={onClose} aria-label="Close market selector" className="flex h-11 w-11 items-center justify-center rounded-lg hover:bg-white/10 transition-colors">
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Search */}
        <div className="px-4 py-2.5 border-b border-border/40 shrink-0">
          <div className="flex items-center gap-2 bg-secondary/60 border border-border/60 rounded-xl px-3 h-9">
            <Search size={13} className="text-muted-foreground shrink-0" />
            <label htmlFor="mobile-selector-search" className="sr-only">Search markets</label>
            <input
              id="mobile-selector-search"
              type="search"
              autoComplete="off"
              className="flex-1 bg-transparent text-base placeholder:text-muted-foreground/60 outline-none"
              placeholder="Search by coin, name, or quote (e.g. ETH, bitcoin, BTC)"
              value={search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && e.preventDefault()}
            />
            {search && (
              <button type="button" aria-label="Clear market search" onClick={() => setSearch("")} className="flex h-11 w-11 shrink-0 items-center justify-center"><X size={12} aria-hidden="true" className="text-muted-foreground" /></button>
            )}
          </div>
        </div>

        {/* Filter rows — replaced by result count pill when searching */}
        {search ? (
          <div className="flex items-center gap-2 px-4 py-2 border-b border-border/40 shrink-0">
            <span className="text-[11px] font-bold text-primary bg-primary/15 px-2.5 py-1 rounded-full">
              🔍 All chains · {totalRows} result{totalRows !== 1 ? "s" : ""}
            </span>
            <span className="text-[10px] text-muted-foreground">Every chain &amp; quote asset</span>
          </div>
        ) : mode === "futures" ? (
          /* Futures mode — single flat tab row */
          <div className="flex overflow-x-auto no-scrollbar px-2 border-b border-border/40 shrink-0">
            {effectiveCats.map(c => (
              <button
                key={c.id}
                onClick={() => { setCat(c.id); setSearch(""); setSortKey("base"); setSortDir("asc"); }}
                className={cn(
                  "shrink-0 px-3 py-2.5 text-[12px] font-medium whitespace-nowrap relative transition-colors",
                  cat === c.id ? "text-foreground font-bold" : "text-muted-foreground"
                )}
              >
                {c.label}
                {cat === c.id && (
                  <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-primary rounded-full" />
                )}
              </button>
            ))}
          </div>
        ) : (
          /* Spot mode — single flat scrollable tab row matching Markets tab order */
          <div className="flex overflow-x-auto no-scrollbar px-2 border-b border-border/40 shrink-0">
            {effectiveCats.map(c => (
              <button
                key={c.id}
                onClick={() => { setCat(c.id); setSearch(""); setSortKey("base"); setSortDir("asc"); }}
                className={cn(
                  "shrink-0 px-3 py-2.5 text-[12px] font-medium whitespace-nowrap relative transition-colors",
                  cat === c.id ? "text-foreground font-bold" : "text-muted-foreground"
                )}
              >
                {c.label}
                {cat === c.id && (
                  <span className="absolute bottom-0 left-1 right-1 h-[2px] bg-primary rounded-full" />
                )}
              </button>
            ))}
          </div>
        )}

        {/* USD sub-tabs */}
        {!search && cat === "usd" && (
          <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border/40 shrink-0">
            {USD_SUBS.map(s => (
              <button
                key={s}
                onClick={() => setUsdSub(s)}
                className={cn(
                  "px-3 py-1 rounded-full text-[11px] font-semibold transition-colors",
                  usdSub === s
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary/60 text-muted-foreground hover:text-foreground"
                )}
              >
                {s}
              </button>
            ))}
          </div>
        )}

        {/* Column headers */}
        <div className="flex items-center px-4 py-1.5 border-b border-border/30 shrink-0">
          <button onClick={() => toggleSort("base")} className="flex-1 flex items-center text-[10px] text-muted-foreground font-medium">
            Pair <SortIcon k="base" />
          </button>
          <button onClick={() => toggleSort("price")} className="w-24 flex items-center justify-end text-[10px] text-muted-foreground font-medium">
            Price <SortIcon k="price" />
          </button>
          <button onClick={() => toggleSort("chg")} className="w-16 flex items-center justify-end text-[10px] text-muted-foreground font-medium">
            Chg% <SortIcon k="chg" />
          </button>
        </div>

        {/* Market rows */}
        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto overscroll-contain"
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
        >
          {/* Pull-to-refresh indicator */}
          <div
            style={{
              height: pulling || refreshing ? `${Math.max(pullDist, refreshing ? 44 : 0)}px` : "0px",
              transition: pulling ? "none" : "height 0.2s ease",
              overflow: "hidden",
            }}
            className="flex items-center justify-center"
          >
            <RefreshCw
              size={18}
              className={cn(
                "transition-transform",
                refreshing ? "animate-spin text-primary" : "text-muted-foreground"
              )}
              style={{ transform: refreshing ? undefined : `rotate(${(pullDist / 72) * 360}deg)` }}
            />
            <span className="text-[11px] text-muted-foreground ml-2">
              {refreshing ? "Refreshing…" : pullDist >= 52 ? "Release to refresh" : "Pull to refresh"}
            </span>
          </div>
          {cat === "reown" && !search && (
            <div className="mx-3 my-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-[10px] leading-relaxed text-muted-foreground">
              Ethereum mainnet only · verified, priced ETH order-book pairs for Reown-connected wallets. Availability does not imply liquidity.
            </div>
          )}
          {rows.length === 0 ? (
            <div className="flex items-center justify-center h-32 text-muted-foreground text-sm">
              {search && serverSearchLoading
                ? "Searching markets…"
                : search && serverSearchError
                  ? serverSearchError
                  : cat === "reown" && orderbookConfigLoading
                    ? "Checking Ethereum escrow…"
                    : cat === "reown" && (orderbookConfigError || !orderbookSettlement.available)
                      ? "Ethereum order-book escrow is unavailable"
                      : cat === "reown" && marketListLoading
                        ? "Loading verified Ethereum pairs…"
                        : cat === "reown" && marketListError
                          ? "Ethereum market pairs are unavailable"
                          : cat === "reown"
                            ? "No currently priced, verified Ethereum order-book pairs"
                  : cat === "favorites" ? "No favorites yet" : search ? "No results" : "Loading…"}
            </div>
          ) : (() => {
            // Insert a section divider before the first AOS (swap-only) row
            let aosDividerShown = false;
            return rows.map(m => {
              const isActive = m.symbol === currentSymbol?.replace(/\//g, "-");
              const isUp     = m.chg >= 0;
              const showDivider = !search && m.swapOnly && !aosDividerShown;
              if (showDivider) aosDividerShown = true;
              return (
                <div key={m.symbol}>
                  {/* AOS section header — shown once before the first swap-only row */}
                  {showDivider && (
                    cat === "btc" ? (
                      <div className="flex items-center gap-2 px-4 py-1.5 bg-orange-500/8 border-y border-orange-500/20">
                        <ArrowLeftRight size={10} className="text-orange-400 shrink-0" />
                        <span className="text-[10px] font-bold text-orange-400 uppercase tracking-wider">
                          BTC Cross-Chain Swap
                        </span>
                        <div className="flex-1 h-px bg-orange-500/20" />
                        <span className="text-[9px] text-orange-400/60">⚡ auto-routed</span>
                      </div>
                    ) : cat === "bsv" ? (
                      <div className="flex items-center gap-2 px-4 py-1.5 bg-yellow-500/8 border-y border-yellow-500/20">
                        <ArrowLeftRight size={10} className="text-yellow-400 shrink-0" />
                        <span className="text-[10px] font-bold text-yellow-400 uppercase tracking-wider">
                          BSV Cross-Chain Swap
                        </span>
                        <div className="flex-1 h-px bg-yellow-500/20" />
                        <span className="text-[9px] text-yellow-400/60">⚡ auto-routed</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 px-4 py-1.5 bg-blue-500/5 border-y border-blue-500/15">
                        <span className="text-[10px] font-bold text-blue-400 uppercase tracking-wider">
                          Available on Swap
                        </span>
                        <div className="flex-1 h-px bg-blue-500/15" />
                      </div>
                    )
                  )}

                  <div
                    data-market-symbol={m.symbol}
                    className={cn(
                      "flex items-center px-4 py-[10px] border-b border-border/20",
                      isActive ? "bg-primary/8" : "active:bg-secondary/40"
                    )}
                  >
                    {/* Star */}
                    <button
                      type="button"
                      onClick={e => { e.stopPropagation(); toggleFav(m.symbol); }}
                      className="mr-1 shrink-0 flex items-center justify-center w-8 h-8 -ml-1 rounded-full active:bg-secondary/60"
                    >
                      <Star
                        size={15}
                        className={favorites.has(m.symbol) ? "fill-yellow-400 text-yellow-400" : "text-muted-foreground/30"}
                      />
                    </button>

                    {/* Coin logo */}
                    <button onClick={() => pick(m)} className="mr-2.5 shrink-0">
                      <CoinLogo symbol={m.base} size={28} />
                    </button>

                    {/* Pair name + badges + clickable description */}
                    <div className="flex-1 text-left min-w-0">
                      <button onClick={() => pick(m)} className="block w-full text-left">
                        <div className="flex items-center gap-1 flex-wrap">
                          <span className={cn("text-[13px] font-semibold", isActive ? "text-primary" : "text-foreground")}>
                            {m.base}
                          </span>
                          <span className="text-[11px] text-muted-foreground">/{m.quote}</span>
                          {m.type === "futures" && (
                            <span className="text-[8px] font-bold text-green-400 bg-green-500/15 px-1 py-0.5 rounded">PERP</span>
                          )}
                          {m.swapOnly && (
                            <span className="text-[8px] font-bold text-blue-400 bg-blue-500/15 px-1 py-0.5 rounded">AOS</span>
                          )}
                          {m.reownOrderbook && (
                            <span className="text-[8px] font-bold text-emerald-400 bg-emerald-500/15 px-1 py-0.5 rounded">ETH BOOK</span>
                          )}
                          {m.changeStatus === "reference" && (
                            <span
                              className="text-[8px] font-bold text-sky-300 bg-sky-500/15 px-1 py-0.5 rounded"
                              title="Price and 24h change use matching online-reference candles, not confirmed OrahDEX fills."
                            >
                              REF
                            </span>
                          )}
                          {isActive && (
                            <span className="text-[8px] font-bold text-primary bg-primary/15 px-1.5 py-0.5 rounded">●</span>
                          )}
                        </div>
                      </button>
                      {(() => {
                        const info = getCoinInfo(m.base);
                        return (
                          <button
                            onClick={(e) => { e.stopPropagation(); setInfoCoin(m.base); }}
                            className="group flex items-start gap-1 mt-0.5 w-full text-left"
                            aria-label={`About ${m.base}`}
                          >
                            <span className="text-[10px] text-muted-foreground/70 line-clamp-2 flex-1 group-hover:text-foreground/90 group-active:text-foreground transition leading-snug">
                              {info?.description ?? "Tap to view details"}
                            </span>
                            <Info className="w-3 h-3 shrink-0 mt-0.5 text-primary/50 group-hover:text-primary transition" />
                            {info?.tags.slice(0, 1).map(tag => (
                              <span key={tag} className={cn("text-[8px] font-semibold px-1 py-px rounded border leading-none mt-0.5 shrink-0", getTagColor(tag))}>
                                {tag}
                              </span>
                            ))}
                          </button>
                        );
                      })()}
                    </div>

                    {/* Price */}
                    <button onClick={() => pick(m)} className="w-24 text-right pr-2">
                      <span className="text-[12px] font-semibold text-foreground tabular-nums">
                        {m.price > 0 ? fmt(m.price) : "—"}
                      </span>
                    </button>

                    {/* Change */}
                    <button onClick={() => pick(m)} className="w-16 text-right">
                      {m.price > 0 ? (
                        <span className={cn(
                          "text-[11px] font-semibold tabular-nums px-1.5 py-0.5 rounded",
                          m.changeStatus && m.changeStatus !== "live" && m.changeStatus !== "reference"
                            ? "text-muted-foreground"
                            : isUp ? "text-green-400 bg-green-500/10" : "text-red-400 bg-red-500/10"
                        )} title={m.changeStatus === "reference"
                          ? "24h change from matching online-reference candles, not confirmed OrahDEX fills."
                          : undefined}>
                          {m.changeStatus === "loading"
                            ? "…"
                            : m.changeStatus && m.changeStatus !== "live" && m.changeStatus !== "reference"
                              ? "—"
                              : `${isUp ? "+" : ""}${m.chg.toFixed(2)}%`}
                        </span>
                      ) : (
                        <span
                          className="text-[10px] text-muted-foreground/70"
                          title="No verified market price is currently available."
                        >
                          No data
                        </span>
                      )}
                    </button>
                  </div>
                </div>
              );
            });
          })()}
          {/* Infinite-scroll sentinel */}
          <div ref={sentinelRef} className="h-px" />

          {/* Footer: progress or end-of-list */}
          {hasMore ? (
            <div className="px-4 py-3 text-center text-[11px] text-muted-foreground border-t border-border/30">
              Showing {renderCount} of {totalRows} · scroll for more
            </div>
          ) : totalRows > PAGE ? (
            <div className="px-4 py-3 text-center text-[11px] text-muted-foreground/50 border-t border-border/20">
              All {totalRows} pairs loaded
            </div>
          ) : null}
        </div>
      </div>
      <CoinInfoSheet symbol={infoCoin} onClose={() => setInfoCoin(null)} />
    </>
  );
}
