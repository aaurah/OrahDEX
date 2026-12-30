import { useParams, Link } from "wouter";
import { CoinLogo } from "@/components/CoinLogo";
import { useSEO } from "@/hooks/useSEO";
import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { useGetTicker, useGetCandles, useGetOrderBook, useGetRecentTrades, useCancelOrder } from "@workspace/api-client-react";
import { useStagedMarkets as useGetMarkets, useMarketSearch } from "@/hooks/useStagedMarkets";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import type { OrderBookFill } from "@/components/trading/OrderBook";
import type { OrderFormFill } from "@/components/trading/OrderForm";
import { Chart } from "@/components/trading/Chart";
import { chartFetchPlan, readChartPreferences, type ChartRange } from "@/lib/chartTimeframes";
import { OrderBook } from "@/components/trading/OrderBook";
import type { ExternalFlash } from "@/components/trading/OrderBook";
import { OrderForm } from "@/components/trading/OrderForm";
import { TradingRouteReadiness } from "@/components/trading/TradingRouteReadiness";
import { formatPrice, formatPercent, formatFixed, toFiniteNumber, cn, formatVolume, marketMatchesQuery } from "@/lib/utils";
import { useWalletStore } from "@/store/useWalletStore";
import { useToast } from "@/hooks/use-toast";
import { useEscrow } from "@/hooks/useEscrow";
import { readEscrowDeposit } from "@/lib/escrow";
import { cancelEvmOrderbookOrder } from "@/lib/orderbookCancellation";
import { OrderRetryButton } from "@/components/OrderRetryButton";
import { SettlementPendingNotice, isPendingEvmOrder } from "@/components/SettlementPendingNotice";
import { useWalletOrderPages } from "@/hooks/useWalletOrderPages";
import { WalletOrdersSummary } from "@/components/WalletOrdersSummary";
import { isActiveOrder } from "@/lib/walletOrderPages";
import { ExternalLink, CheckCircle2, Search, ChevronDown, X, TrendingUp, BarChart3, ArrowUpDown, BookOpen, RefreshCw, Droplets } from "lucide-react";
import { ContractAddressBadge } from "@/components/ContractAddressBadge";
import { useWalletPrices } from "@/hooks/useWalletPrices";
import { CHAIN_TOKEN_ADDRESSES, TOKEN_DECIMALS } from "@/lib/onChainLiquidity";
import { API_BASE } from "@/lib/api";
import { useBaseTokenList } from "@/hooks/useBaseTokenList";
import { useBaseTokenPrices } from "@/hooks/useBaseTokenPrices";
import { buildOrderActionMessage, signWalletMessage } from "@/lib/tradeAuth";
import { TradeExecutionTracker, type TradeExecutionSubjectType } from "@/components/trading/TradeExecutionTracker";
import { ExecutionHistoryButtons } from "@/components/trading/ExecutionHistoryButtons";
import { usePairNetworkSync } from "@/hooks/usePairNetworkSync";
import { isVerifiedPairSupported } from "@/lib/pairNetwork";
import { getEthereumOrderbookBlockerMessage, useTradingReadiness } from "@/hooks/useTradingReadiness";
import { getCloudflareOrderbookBlockerMessage } from "@/lib/ethereumOrderbookReadiness";
import { formatExactOrderAmount, isPositiveOrderAmount, subtractExactOrderAmounts } from "@/lib/orderAmountDisplay";
import { trackEvent } from "@/lib/analytics";

type BottomTab = "open" | "history" | "trades" | "liquidity";
// Markets-style category tabs — same structure as the Markets page
type SideTab =
  | "all" | "usd" | "bsv" | "btc" | "eth" | "bnb"
  | "base" | "zora" | "sol" | "le";

const SIDE_TABS: { id: SideTab; label: string; color: string }[] = [
  { id: "all",  label: "All",   color: "text-foreground"  },
  { id: "usd",  label: "USD",   color: "text-blue-400"    },
  { id: "bsv",  label: "⚡BSV", color: "text-yellow-400"  },
  { id: "btc",  label: "BTC",   color: "text-orange-400"  },
  { id: "eth",  label: "ETH",   color: "text-violet-400"  },
  { id: "bnb",  label: "BNB",   color: "text-yellow-500"  },
  { id: "base", label: "BASE",  color: "text-blue-400"    },
  { id: "zora", label: "ZORA",  color: "text-pink-400"    },
  { id: "sol",  label: "SOL",   color: "text-cyan-400"    },
  { id: "le",   label: "LE",    color: "text-yellow-400"  },
];

const STABLES = new Set(["USDT","USDC","DAI","TUSD","USDD","FDUSD","BUSD"]);
function supportsEthereumWalletOrderbookAsset(symbol: string): boolean {
  const normalized = symbol.trim().toUpperCase();
  if (normalized === "ETH") return true;
  return Boolean(CHAIN_TOKEN_ADDRESSES[1]?.[normalized]) &&
    (TOKEN_DECIMALS[normalized] ?? 18) === 18;
}

function matchSideTab(m: any, tab: SideTab): boolean {
  switch (tab) {
    case "usd":  return STABLES.has(m.quoteAsset);
    case "bsv":  return m.quoteAsset === "BSV";
    case "btc":  return m.quoteAsset === "BTC";
    case "eth":  return m.quoteAsset === "ETH";
    case "bnb":  return m.quoteAsset === "BNB";
    case "base": return String(m.network ?? "") === "base-network";
    case "zora": return String(m.network ?? "") === "zora-network";
    case "sol":  return m.quoteAsset === "SOL" || String(m.network ?? "").includes("sol");
    case "le":   return (m as any).leSource === true || (m as any).type === "letsexchange";
    default:     return true; // "all"
  }
}


// Maps EVM chain ID → SS / LE network-code substrings used to filter pairs
const CHAIN_NET_CODES: Record<number, string[]> = {
  1:       ["eth","erc20"],
  56:      ["bsc","bnb"],
  43114:   ["avaxc","avax"],
  137:     ["matic","polygon"],
  42161:   ["arb"],
  10:      ["op","optimism"],
  8453:    ["base"],
  59144:   ["linea"],
  534352:  ["scroll"],
  1329:    ["sei"],
  324:     ["zksync","zk"],
  250:     ["ftm","fantom"],
  25:      ["cro","cronos"],
  5000:    ["mantle","mnt"],
  100:     ["xdai","gnosis"],
  42220:   ["celo"],
  1284:    ["moonbeam","glmr"],
  146:     ["sonic"],
  81457:   ["blast"],
  34443:   ["mode"],
  288:     ["boba"],
  1088:    ["metis"],
  167000:  ["taiko"],
  // Non-EVM chains — negative pseudo-IDs (never matched by walletChainId)
  [-1]:  ["sol","solana"],
  [-2]:  ["trx","tron"],
  [-3]:  ["xrp","ripple","xrpl"],
  [-4]:  ["ton"],
  [-5]:  ["near"],
  [-6]:  ["sui"],
  [-7]:  ["apt","aptos"],
  [-8]:  ["ada","cardano"],
  [-9]:  ["doge"],
  [-10]: ["ltc","litecoin"],
  [-11]: ["bch"],
  [-12]: ["xlm","stellar"],
  [-13]: ["atom","cosmos"],
  [-14]: ["dot","polkadot"],
  [-15]: ["algo"],
  [-16]: ["xmr","monero"],
};

const CHAIN_PILLS = [
  // ── EVM ──────────────────────────────────────────────────────────────────
  { id: 1,       name: "ETH",      icon: "⟠",  group: "evm" },
  { id: 56,      name: "BNB",      icon: "🟡", group: "evm" },
  { id: 43114,   name: "AVAX",     icon: "🔺", group: "evm" },
  { id: 137,     name: "Polygon",  icon: "🟣", group: "evm" },
  { id: 42161,   name: "Arbitrum", icon: "🔷", group: "evm" },
  { id: 10,      name: "Optimism", icon: "🔴", group: "evm" },
  { id: 8453,    name: "Base",     icon: "🔵", group: "evm" },
  { id: 59144,   name: "Linea",    icon: "⬛", group: "evm" },
  { id: 534352,  name: "Scroll",   icon: "📜", group: "evm" },
  { id: 1329,    name: "Sei",      icon: "🌊", group: "evm" },
  { id: 324,     name: "zkSync",   icon: "⚡", group: "evm" },
  { id: 250,     name: "Fantom",   icon: "👻", group: "evm" },
  { id: 25,      name: "Cronos",   icon: "⬡",  group: "evm" },
  { id: 5000,    name: "Mantle",   icon: "🟢", group: "evm" },
  { id: 100,     name: "Gnosis",   icon: "🦉", group: "evm" },
  { id: 42220,   name: "Celo",     icon: "🌿", group: "evm" },
  { id: 1284,    name: "Moonbeam", icon: "🌙", group: "evm" },
  { id: 146,     name: "Sonic",    icon: "🎵", group: "evm" },
  { id: 81457,   name: "Blast",    icon: "💥", group: "evm" },
  { id: 34443,   name: "Mode",     icon: "◈",  group: "evm" },
  { id: 288,     name: "Boba",     icon: "○",  group: "evm" },
  { id: 1088,    name: "Metis",    icon: "⬡",  group: "evm" },
  { id: 167000,  name: "Taiko",    icon: "🥁", group: "evm" },
  // ── Non-EVM ──────────────────────────────────────────────────────────────
  { id: -1,      name: "Solana",   icon: "◎",  group: "l1"  },
  { id: -2,      name: "Tron",     icon: "⊕",  group: "l1"  },
  { id: -3,      name: "XRP",      icon: "✕",  group: "l1"  },
  { id: -4,      name: "TON",      icon: "💎", group: "l1"  },
  { id: -5,      name: "NEAR",     icon: "Ⓝ",  group: "l1"  },
  { id: -6,      name: "SUI",      icon: "💧", group: "l1"  },
  { id: -7,      name: "Aptos",    icon: "Ⓐ",  group: "l1"  },
  { id: -8,      name: "Cardano",  icon: "₳",  group: "l1"  },
  { id: -9,      name: "DOGE",     icon: "Ð",  group: "l1"  },
  { id: -10,     name: "LTC",      icon: "Ł",  group: "l1"  },
  { id: -11,     name: "BCH",      icon: "₿",  group: "l1"  },
  { id: -12,     name: "Stellar",  icon: "✦",  group: "l1"  },
  { id: -13,     name: "Cosmos",   icon: "⚛",  group: "l1"  },
  { id: -14,     name: "Polkadot", icon: "●",  group: "l1"  },
  { id: -15,     name: "Algorand", icon: "Ⓐ",  group: "l1"  },
  { id: -16,     name: "Monero",   icon: "ɱ",  group: "l1"  },
];

function formatDateTime(value: string | Date) {
  const dt = new Date(value);
  return dt.toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getOrderExplorerUrl(order: any): string | null {
  // FE01: only a real broadcast hash gets an explorer link.
  const txid = String(order?.txid ?? "");
  if (/^0x[0-9a-fA-F]{64}$/.test(txid)) return `https://etherscan.io/tx/${txid}`;
  if (/^[0-9a-fA-F]{64}$/.test(txid)) return `https://whatsonchain.com/tx/${txid}`;
  return null;
}

function normalise(m: any) {
  const base  = m.baseAsset  ?? m.base  ?? m.symbol?.split(/[-/]/)[0] ?? "";
  const quote = m.quoteAsset ?? m.quote ?? "USDT";
  const price = parseFloat(m.lastPrice ?? m.price) || 0;
  const chg   = parseFloat(m.priceChangePercent24h ?? m.priceChangePercent ?? m.change) || 0;
  const type  = m.type ?? (m.symbol?.includes("PERP") ? "futures" : "spot");
  return { ...m, symbol: m.symbol ?? `${base}-${quote}`, baseAsset: base, quoteAsset: quote,
    lastPrice: price, priceChangePercent24h: chg, type };
}

export function SpotTrading() {
  const { symbol: rawSymbol = "BSV-USDT" } = useParams();
  const { address, provider, network, internalBsvAddress, internalEvmAddress, chainId: walletChainId } = useWalletStore();
  const { toast } = useToast();
  const { cancelOrder: cancelOrderOnChain, escrowAvailable } = useEscrow();
  // Alt address: Orah wallet users have both a BSV and an EVM address.
  // Orders placed on the BSV network are stored against the BSV address, and
  // orders placed on the EVM network are stored against the EVM address.
  // We must query both so orders don't disappear when the user switches networks.
  const altAddress = (internalEvmAddress && internalEvmAddress !== address)
    ? internalEvmAddress
    : (internalBsvAddress && internalBsvAddress !== address)
      ? internalBsvAddress
      : null;
  const [bottomTab, setBottomTab] = useState<BottomTab>("open");
  const [sideTab, setSideTab] = useState<SideTab>("usd");
  const [candleInterval, setCandleInterval] = useState(() =>
    readChartPreferences(localStorage.getItem("orahdex-spot-interval"), localStorage.getItem("orahdex-spot-range")).interval);
  const [chartRange, setChartRange] = useState<ChartRange>(() =>
    readChartPreferences(localStorage.getItem("orahdex-spot-interval"), localStorage.getItem("orahdex-spot-range")).range);
  const candlePlan = chartFetchPlan(candleInterval, chartRange);
  const [marketSearch, setMarketSearch] = useState("");
  const [orderBookFill, setOrderBookFill] = useState<OrderFormFill | null>(null);
  const [obFlash, setObFlash] = useState<ExternalFlash | null>(null);
  const [trackedExecution, setTrackedExecution] = useState<{
    subjectType: TradeExecutionSubjectType;
    id: string;
    walletAddress: string;
  } | null>(null);
  const [pairDropOpen, setPairDropOpen] = useState(false);
  const [dropSearch, setDropSearch] = useState("");
  const [dropChain, setDropChain] = useState<number | null>(null);
  const [cancelPairOnly, setCancelPairOnly] = useState(false);
  const pairDropRef = useRef<HTMLDivElement>(null);



  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (pairDropRef.current && !pairDropRef.current.contains(e.target as Node)) {
        setPairDropOpen(false);
        setDropSearch("");
      }
    }
    if (pairDropOpen) document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [pairDropOpen]);


  // Persist candle interval across page refreshes
  useEffect(() => { localStorage.setItem('orahdex-spot-interval', candleInterval); }, [candleInterval]);
  useEffect(() => { localStorage.setItem("orahdex-spot-range", chartRange); }, [chartRange]);

  const handleOrderBookFill = (fill: OrderBookFill) => {
    setOrderBookFill(fill as OrderFormFill);
  };

  // Flash the OrderBook spread row when a trade is placed.
  const handleTradeFlash = useCallback((fill: { price: number; side: "buy" | "sell" }) => {
    setObFlash({ price: fill.price, side: fill.side, ts: Date.now() });
  }, []);

  // Handle both dash-separated (/trade/BTC-USDT) and URL-encoded slash (/trade/BTC%2FUSDT)
  const decodedRaw = decodeURIComponent(rawSymbol);
  const symbol = decodedRaw.includes('/') ? decodedRaw : decodedRaw.replace(/-/g, '/');
  const pairNetwork = usePairNetworkSync(symbol);
  const [base = '', quote = ''] = symbol.split('/');
  const isEvmWallet = network === "evm" || address?.startsWith("0x") === true;
  const canCheckEthereumOrderbook =
    isEvmWallet &&
    !!address;
  const tradingReadinessQuery = useTradingReadiness(API_BASE, symbol, {
    walletChainId,
    walletAddress: address,
    enabled: canCheckEthereumOrderbook,
  });
  const tradingReadinessBlocker = getEthereumOrderbookBlockerMessage(
    tradingReadinessQuery.data,
    walletChainId,
    tradingReadinessQuery.isError,
  );
  const evmOrderbookConfigQuery = useQuery({
    queryKey: ["evm-orderbook-settlement-config", walletChainId],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/orders/evm-settlement/config`, { cache: "no-store" });
      if (!response.ok) throw new Error("Ethereum order escrow status could not be checked");
      return await response.json() as {
        available: boolean;
        chainId?: number;
        address?: string;
        backend?: string;
        supportedPairs?: string[];
      };
    },
    enabled: isEvmWallet && !!address && (walletChainId == null || walletChainId === 1),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const isCloudflareOrderbook = evmOrderbookConfigQuery.data?.backend === "cloudflare-orderbook";
  const cloudflareBlocker = isCloudflareOrderbook
    ? getCloudflareOrderbookBlockerMessage(evmOrderbookConfigQuery.data, symbol, walletChainId)
    : null;
  const walletEscrowPairAvailable =
    isEvmWallet &&
    !!address &&
    walletChainId === 1 &&
    supportsEthereumWalletOrderbookAsset(base) &&
    supportsEthereumWalletOrderbookAsset(quote) &&
    evmOrderbookConfigQuery.data?.available === true &&
    evmOrderbookConfigQuery.data?.chainId === 1 &&
    !!evmOrderbookConfigQuery.data?.address &&
    isVerifiedPairSupported(evmOrderbookConfigQuery.data.supportedPairs, `${base}/${quote}`) &&
    !evmOrderbookConfigQuery.isError &&
    (isCloudflareOrderbook
      ? cloudflareBlocker === null
      : !tradingReadinessQuery.isError &&
        tradingReadinessQuery.data?.routes.ethereumWalletOrderbook.available === true &&
        tradingReadinessQuery.data.routes.ethereumWalletOrderbook.routeAvailable === true &&
        tradingReadinessQuery.data.routes.ethereumWalletOrderbook.canPlaceLimit === true &&
        tradingReadinessQuery.data.routes.ethereumWalletOrderbook.walletCompatible === true &&
        tradingReadinessBlocker === null);

  const noStoreRequest = { cache: "no-store" as const };
  const { data: apiTicker }    = useGetTicker(encodeURIComponent(symbol), { request: noStoreRequest });
  const { data: apiCandles }   = useGetCandles(encodeURIComponent(symbol), { interval: candlePlan.interval as any, limit: candlePlan.limit }, { request: noStoreRequest });
  const { data: apiOrderBook, refetch: refetchOrderBook } = useGetOrderBook(encodeURIComponent(symbol), { depth: 50 }, {
    request: noStoreRequest,
    query: { refetchInterval: 4000, staleTime: 2000 } as any,
  });
  const { data: apiTrades, refetch: refetchTrades } = useGetRecentTrades(encodeURIComponent(symbol), { limit: 50 }, {
    request: noStoreRequest,
    query: { refetchInterval: 2000, staleTime: 1000 } as any,
  });
  const orderPages = useWalletOrderPages([address, altAddress], symbol);
  const refetchOrders = orderPages.refetch;
  const { data: apiMarkets } = useGetMarkets();

  // ── LetsExchange integration ──────────────────────────────────────────────
  // Search the complete venue catalog on demand instead of downloading every
  // provider pair into browser memory.
  const catalogSearchQuery = pairDropOpen ? dropSearch : marketSearch;
  const {
    results: catalogSearchResults,
    loading: catalogSearchLoading,
    error: catalogSearchError,
  } = useMarketSearch(catalogSearchQuery, {
    limit: 200,
    debounceMs: 250,
  });

  // Full Base chain token catalog + live DexScreener prices (cached 1h / 60s)
  const { data: baseTokenList } = useBaseTokenList(true);
  const basePrices = useBaseTokenPrices(baseTokenList, baseTokenList.length > 0);
  // Market references come only from market-data sources, never swap-provider quotes.
  // Used when the API has no stored ticker for a listed catalog token.
  const catalogPrice = useMemo(() => {
    const dp = basePrices.get(base);
    if (dp && typeof dp.price === "number" && dp.price > 0) return { price: dp.price, chg: dp.chg };
    return null;
  }, [base, basePrices]);

  // A8/ETH pilot ticker rows may omit volume/change/high/low (empty book,
  // loading). Normalise every field: missing stays null and renders "—",
  // never a fabricated 0 and never a .toFixed crash on undefined/null.
  const _apiLast = toFiniteNumber((apiTicker as any)?.lastPrice);
  const ticker = {
    symbol,
    lastPrice: _apiLast !== null && _apiLast > 0 ? _apiLast : (catalogPrice?.price ?? 0),
    priceChange: toFiniteNumber((apiTicker as any)?.priceChange),
    priceChangePercent: _apiLast !== null && _apiLast > 0
      ? toFiniteNumber((apiTicker as any)?.priceChangePercent ?? (apiTicker as any)?.priceChangePercent24h)
      : toFiniteNumber(catalogPrice?.chg),
    priceChangePercent24h: _apiLast !== null && _apiLast > 0
      ? toFiniteNumber((apiTicker as any)?.priceChangePercent24h ?? (apiTicker as any)?.priceChangePercent)
      : toFiniteNumber(catalogPrice?.chg),
    highPrice: toFiniteNumber((apiTicker as any)?.highPrice),
    lowPrice: toFiniteNumber((apiTicker as any)?.lowPrice),
    volume: toFiniteNumber((apiTicker as any)?.volume),
    quoteVolume: toFiniteNumber((apiTicker as any)?.quoteVolume),
  };
  const isPositive = (ticker.priceChangePercent ?? 0) >= 0;

  /* ── Cross-rate: USD equivalent of the quoted price ── */
  const { prices: crossRates } = useWalletPrices();
  const STABLES = new Set(["USDT", "USDC", "TUSD", "USDD", "FDUSD", "BUSD", "DAI"]);
  const QUOTE_TO_USD: Record<string, number> = {
    USDT: 1, USDC: 1, TUSD: 1, USDD: 1, FDUSD: 1, BUSD: 1, DAI: 1,
    BTC:  crossRates.BTC?.usd  || 83000,
    ETH:  crossRates.ETH?.usd  || 2400,
    BSV:  crossRates.BSV?.usd  || 14,
    BNB: 580, BCH: 320, SOL: 130, MATIC: 0.32,
    AVAX: 18, ARB: 0.42, OP: 0.70, FTM: 0.51, CRO: 0.085, TRX: 0.24,
  };
  const isStableQuote  = STABLES.has(quote);
  const quoteMultiplier = QUOTE_TO_USD[quote] ?? 1;
  const priceInUsd     = ticker.lastPrice * quoteMultiplier;
  /* For stablecoin pairs the price IS the USD price, so just show $price.
     For cross-rate pairs show the approximate USD equivalent. */
  const usdEquivalent  = isStableQuote
    ? `$${formatPrice(ticker.lastPrice)}`
    : `≈$${formatPrice(priceInUsd)}`;

  /* ── SEO + live browser-tab title (price in title so it updates as price changes) ── */
  const seoJsonLd = useMemo(() => ({
    "@context": "https://schema.org",
    "@type": "WebPage",
    "name": `${base}/${quote} Spot Trading on OrahDEX`,
    "description": rawSymbol === "A8-ETH" ? "Restricted A8/ETH orderbook pilot for allowlisted wallets with caps." : `${base}/${quote} market reference and orderbook information; trading availability varies by pair.`,
    "url": `https://orahdex.com/trade/${rawSymbol}`
  }), [base, quote, rawSymbol]);

  const priceSign = (ticker.priceChangePercent ?? 0) >= 0 ? "▲" : "▼";
  useSEO({
    title: `${priceSign} ${formatPrice(ticker.lastPrice)} | ${base}/${quote}`,
    description: rawSymbol === "A8-ETH" ? "Restricted A8/ETH wallet-to-wallet orderbook pilot for allowlisted wallets with caps. Check readiness before placing an order." : `View ${base}/${quote} market reference, chart and orderbook information on OrahDEX. Trading availability varies by pair; only enabled pilot pairs can place orders.`,
    keywords: `${base} ${quote} trading, ${base} price, buy ${base}, sell ${base}, ${rawSymbol} spot, OrahDEX spot`,
    url: `/trade/${rawSymbol}`,
    jsonLd: seoJsonLd,
  });

  const candles    = Array.isArray(apiCandles) ? apiCandles : [];
  const trades     = Array.isArray(apiTrades) ? apiTrades : [];

  function toEntries(raw: number[][], descending: boolean, exactLevels?: string[][]) {
    const hasExactLevels = exactLevels?.length === raw.length;
    const entries = raw.map(([rawPrice, rawQuantity], index) => {
      const exact = hasExactLevels ? exactLevels[index] : undefined;
      const priceExact = exact?.[0] ?? String(rawPrice);
      const quantityExact = exact?.[1] ?? String(rawQuantity);
      return {
        price: Number(priceExact),
        quantity: Number(quantityExact),
        priceExact,
        quantityExact,
      };
    });
    const sorted = hasExactLevels
      ? entries
      : entries.sort((a, b) => descending ? b.price - a.price : a.price - b.price);
    let cum = 0;
    return sorted.map(({ price, quantity, priceExact, quantityExact }) => {
      cum += price * quantity;
      return { price, quantity, priceExact, quantityExact, total: cum };
    });
  }
  const rawOB = apiOrderBook as any;
  const hasRealOB = (rawOB?.bids?.length > 0 || rawOB?.asks?.length > 0);

  const orderBook = (() => {
    if (!hasRealOB) return { bids: [], asks: [] };
    if (Array.isArray(rawOB.bids[0]) || Array.isArray(rawOB.asks[0])) {
      return {
        bids: toEntries(rawOB.bids, true, rawOB.bidsExact),
        asks: toEntries(rawOB.asks, false, rawOB.asksExact),
      };
    }
    if (hasRealOB) return apiOrderBook;
    return { bids: [], asks: [] };
  })() as import("@workspace/api-client-react").OrderBook;

  const queryClient = useQueryClient();
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(new Set());

  // Show cancellation progress, but never hide an order before the wallet and
  // server have confirmed cancellation.
  const cancelOrder = useMutation({
    mutationFn: async ({ orderId, walletAddress: ownerWallet, fundingRef }: {
      orderId: string;
      walletAddress: string;
      fundingRef?: string | null;
    }) => {
      const baseUrl = import.meta.env.BASE_URL.replace(/\/$/, "");
      if (fundingRef?.startsWith("evm-order:1:")) {
        return cancelEvmOrderbookOrder({
          orderId,
          walletAddress: ownerWallet,
          fundingRef,
          isOrahWallet: provider === "orah-wallet",
          provider: provider ?? undefined,
        });
      }

      // Step 1: If the order has an active on-chain escrow deposit, cancel it
      // first so the user's funds are returned to their wallet before we remove
      // the order from the orderbook.
      if (escrowAvailable && walletChainId) {
        const dep = await Promise.race([
          readEscrowDeposit(orderId, walletChainId),
          new Promise<never>((_, reject) => setTimeout(
            () => reject(new Error("Could not verify the escrow state. No cancellation was submitted; check the wallet network and retry.")),
            4_000,
          )),
        ]);
        const hasDeposit = !!dep && !dep.released;

        if (hasDeposit) {
          try {
            await cancelOrderOnChain(orderId);
          } catch (e: any) {
            const msg = String(e?.message ?? "").toLowerCase();
            const isMissingDeposit =
              msg.includes("no deposit") ||
              msg.includes("already settled") ||
              msg.includes("already released");
            if (!isMissingDeposit) throw e;
          }
        }
      }
      // Step 2: Tell the server to remove the order from the orderbook.
      const nonce = crypto.randomUUID();
      const expiry = String(Math.floor(Date.now() / 1000) + 300);
      const signature = await signWalletMessage(ownerWallet, provider ?? undefined,
        buildOrderActionMessage({ walletAddress: ownerWallet, action: "cancel", orderId, nonce, expiry }));
      const res = await fetch(`${baseUrl}/api/orders/${orderId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ walletAddress: ownerWallet, signature, nonce, expiry }),
      });
      if (res.status === 404) {
        throw new Error("This order is not owned by the selected wallet. Refresh your orders and retry.");
      }
      if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error ?? "Failed to cancel order");
      return res.json();
    },
    onMutate: ({ orderId }) => {
      setCancellingIds(prev => { const n = new Set(prev); n.add(orderId); return n; });
    },
    onSuccess: (result) => {
      trackEvent("spot_order_cancel_result", {
        outcome: "success",
        refund_confirmed: Boolean(result?.refundConfirmed),
      });
      if (result?.refundConfirmed) {
        toast({
          title: "Ethereum refund confirmed",
          description: `${result.refundAmount} ${result.refundAsset} returned by the escrow contract. It was not credited to the exchange ledger.`,
        });
      } else {
        toast({ title: "Order cancelled", description: "The cancellation was confirmed." });
      }
    },
    onError: (error: any) => {
      trackEvent("spot_order_cancel_result", { outcome: "failed" });
      toast({
        title: "Cancel failed",
        description: String(error?.message ?? "Could not cancel this order."),
        variant: "destructive",
      });
    },
    onSettled: (_d, _e, vars) => {
      setCancellingIds(prev => { const n = new Set(prev); n.delete(vars.orderId); return n; });
      // Reconcile order ownership and refresh the live market views.
      void refetchOrders();
      void refetchOrderBook();
      void refetchTrades();
      if (vars.fundingRef?.startsWith("evm-order:1:")) {
        window.dispatchEvent(new Event("orahdex:evm-balances-refresh"));
      }
    },
  });

  // Merge orders from both addresses, deduplicated by id, so BSV-network orders
  // remain visible even when the user's active network is EVM (and vice versa).
  const allOrders = orderPages.orders;
  const openOrders = allOrders.filter(isActiveOrder);
  const filledOrders = allOrders.filter(o => !isActiveOrder(o));

  // Pair discovery uses current priced API/provider rows only. Static mock
  // catalogues must never supply prices or change percentages in the live UI.
  const allMarkets = useMemo(() => {
    const apiNorm = ((apiMarkets && (apiMarkets as any[]).length > 0) ? (apiMarkets as any[]) : [])
      .map(normalise)
      .filter(m =>
        m.type === "spot" &&
        m.lastPrice > 0 &&
        String((m as any).network ?? "").toLowerCase() !== "zora-network" &&
        Number((m as any).chainId ?? 0) !== 7_777_777,
      );
    const deduped = new Map<string, ReturnType<typeof normalise>>();
    apiNorm.forEach(m => deduped.set(m.symbol, m));

    // Merge the current server-side venue search page. Full-catalog results are
    // discoverable without retaining the entire database in the client.
    catalogSearchResults.forEach((p: any) => {
      if (!deduped.has(p.symbol)) {
        const normalized = normalise({
          ...p,
          leSource: p.type === "letsexchange",
          ssSource: p.type === "simpleswap",
        });
        const isZora = String(p.network ?? "").toLowerCase() === "zora-network" ||
          Number(p.chainId ?? 0) === 7_777_777;
        if (!isZora && normalized.lastPrice > 0) deduped.set(p.symbol, normalized);
      }
    });

    // Merge all Base chain catalog tokens (CoinGecko list + DexScreener prices)
    baseTokenList.forEach(t => {
      const sym = `${t.symbol}/USDC`;
      if (!deduped.has(sym)) {
        const dp = basePrices.get(t.symbol);
        const normalized = normalise({
          symbol: sym, baseAsset: t.symbol, quoteAsset: "USDC",
          lastPrice: dp?.price ?? 0, priceChangePercent24h: dp?.chg ?? 0,
          network: "base-network", type: "spot",
        });
        if (normalized.lastPrice > 0) deduped.set(sym, normalized);
      }
    });

    return Array.from(deduped.values()).filter(m => m.lastPrice > 0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiMarkets, catalogSearchResults, baseTokenList, basePrices]);

  const currentMarket = useMemo(
    () => allMarkets.find(m => m.baseAsset === base && m.quoteAsset === quote) ?? null,
    [allMarkets, base, quote]
  );

  const filteredMarkets = useMemo(() => {
    const q = marketSearch.trim();
    if (q) return allMarkets.filter(m => marketMatchesQuery(m.baseAsset, m.quoteAsset, m.symbol, q));
    return allMarkets.filter(m => matchSideTab(m, sideTab));
  }, [allMarkets, sideTab, marketSearch]);

  // Single shared chain-filtered view — both quoteCounts and dropFiltered read
  // from here so the chain-matching loop runs exactly once per chain/data change.
  const chainMarkets = useMemo(() => {
    if (!dropChain) return allMarkets;
    const codes = CHAIN_NET_CODES[dropChain] ?? [];
    return allMarkets.filter(m => {
      const net = String((m as any).network ?? "").toLowerCase();
      return !net || codes.some(c => net.includes(c)); // no-network → always in
    });
  }, [allMarkets, dropChain]);

  // Count per SideTab so only non-empty tabs are shown
  const sideCounts = useMemo(() => {
    const counts: Record<SideTab, number> = {} as any;
    for (const t of SIDE_TABS) counts[t.id] = 0;
    for (const m of chainMarkets) {
      for (const t of SIDE_TABS) {
        if (t.id !== "all" && matchSideTab(m, t.id)) counts[t.id]++;
      }
    }
    counts["all"] = chainMarkets.length;
    return counts;
  }, [chainMarkets]);

  const dropFiltered = useMemo(() => {
    const q = dropSearch.trim();
    const base = q
      ? chainMarkets.filter(m => marketMatchesQuery(m.baseAsset, m.quoteAsset, m.symbol, q))
      : chainMarkets.filter(m => matchSideTab(m, sideTab));

    // Sort: native DEX first (real liquidity), then LE, then SS, all by volume → lastPrice
    return [...base].sort((a, b) => {
      const aExt = (a as any).leSource === true || (a as any).ssSource === true;
      const bExt = (b as any).leSource === true || (b as any).ssSource === true;
      if (!aExt && bExt) return -1;
      if (aExt && !bExt) return 1;
      const aLE = (a as any).leSource === true;
      const bLE = (b as any).leSource === true;
      if (aLE && !bLE) return -1;
      if (!aLE && bLE) return 1;
      const volDiff = ((b as any).volume ?? 0) - ((a as any).volume ?? 0);
      if (volDiff !== 0) return volDiff;
      return ((b as any).lastPrice ?? 0) - ((a as any).lastPrice ?? 0);
    });
  }, [chainMarkets, sideTab, dropSearch]);

  return (
    <>
    <div className="flex flex-col h-[calc(100vh-5.75rem)] bg-background overflow-hidden">
      {/* Ticker Header */}
      <div className="flex items-center gap-6 px-4 py-3 border-b border-border bg-card shrink-0">
        {/* Pair selector trigger + dropdown */}
        <div className="relative shrink-0" ref={pairDropRef}>
          <div className="flex flex-col gap-0.5">
            <button
              onClick={() => { setPairDropOpen(v => { if (!v) { setDropSearch(""); } return !v; }); }}
              className="flex items-center gap-2 group"
            >
              {/* Overlapping base + quote logos */}
              <div className="flex items-center shrink-0">
                <CoinLogo symbol={base} size={26} ring />
                <CoinLogo symbol={quote} size={20} ring className="-ml-2" />
              </div>
              <h1 className="text-xl font-bold text-foreground group-hover:text-primary transition-colors">
                {base}/{quote}
              </h1>
              <ChevronDown className={cn(
                "w-4 h-4 text-muted-foreground group-hover:text-primary transition-all",
                pairDropOpen && "rotate-180"
              )} />
            </button>
            <ContractAddressBadge
              baseAsset={base}
              dbAddresses={(currentMarket as any)?.contractAddresses}
              variant="full"
            />
          </div>

          {/* Dropdown panel */}
          {pairDropOpen && (
            <div className="absolute top-full left-0 mt-2 w-[340px] bg-card border border-border rounded-xl shadow-2xl z-50 flex flex-col overflow-hidden">
              {/* Header */}
              <div className="flex items-center justify-between px-3 py-2.5 border-b border-border shrink-0">
                <span className="text-xs font-semibold text-foreground">Choose a trading pair</span>
                <button onClick={() => setPairDropOpen(false)} className="text-muted-foreground hover:text-foreground">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {/* Search */}
              <div className="px-3 py-2 border-b border-border shrink-0">
                <div className="relative">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                  <input
                    autoFocus
                    type="text"
                    placeholder="Search by coin, name or chain (e.g. APE, ethereum, ETH)…"
                    value={dropSearch}
                    onChange={e => setDropSearch(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && e.preventDefault()}
                    className="w-full pl-8 pr-3 py-1.5 text-xs bg-secondary/60 border border-border rounded-lg outline-none focus:border-primary/60 placeholder:text-muted-foreground/50"
                  />
                </div>
              </div>
              {/* Category tabs — same categories as Markets page */}
              {dropSearch.trim() ? (
                <div className="flex items-center gap-2 px-3 py-1.5 border-b border-border shrink-0">
                  <span className="text-[10px] font-bold text-primary bg-primary/15 px-2 py-0.5 rounded-full">
                    🔍 All markets · {dropFiltered.length} result{dropFiltered.length !== 1 ? "s" : ""}
                  </span>
                  <span className="text-[9px] text-muted-foreground">Searching every chain &amp; quote</span>
                </div>
              ) : (
                <div className="flex gap-0.5 px-3 py-1.5 border-b border-border shrink-0 overflow-x-auto scrollbar-hide">
                  {SIDE_TABS.filter(t => sideCounts[t.id] > 0).map(t => (
                    <button
                      key={t.id}
                      onClick={() => setSideTab(t.id)}
                      className={cn(
                        "shrink-0 px-2.5 py-0.5 rounded text-[10px] font-bold transition-all",
                        sideTab === t.id
                          ? "bg-primary/15 text-primary"
                          : `${t.color} opacity-70 hover:opacity-100`
                      )}
                    >
                      {t.label}
                      <span className="ml-1 text-[9px] opacity-50">{sideCounts[t.id]?.toLocaleString()}</span>
                    </button>
                  ))}
                </div>
              )}
              {/* Chain filter row — EVM chains + major L1s */}
              {!dropSearch.trim() && (
                <div className="flex items-center gap-0.5 px-3 py-1.5 border-b border-border shrink-0 overflow-x-auto scrollbar-hide">
                  <button
                    onClick={() => setDropChain(null)}
                    className={cn(
                      "shrink-0 px-2 py-0.5 rounded text-[10px] font-bold transition-all whitespace-nowrap",
                      dropChain === null ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    All chains
                  </button>
                  {/* EVM chains */}
                  {CHAIN_PILLS.filter(c => c.group === "evm").map(c => (
                    <button
                      key={c.id}
                      onClick={() => setDropChain(prev => prev === c.id ? null : c.id)}
                      className={cn(
                        "shrink-0 px-2 py-0.5 rounded text-[10px] font-bold transition-all whitespace-nowrap",
                        dropChain === c.id
                          ? "bg-primary/15 text-primary"
                          : (walletChainId === c.id ? "text-yellow-400 hover:text-foreground" : "text-muted-foreground hover:text-foreground")
                      )}
                      title={c.name}
                    >
                      {c.icon} {c.name}
                    </button>
                  ))}
                  {/* Divider between EVM and L1 groups */}
                  <span className="shrink-0 w-px h-3 bg-border/60 mx-0.5 self-center" />
                  {/* Non-EVM L1 chains */}
                  {CHAIN_PILLS.filter(c => c.group === "l1").map(c => (
                    <button
                      key={c.id}
                      onClick={() => setDropChain(prev => prev === c.id ? null : c.id)}
                      className={cn(
                        "shrink-0 px-2 py-0.5 rounded text-[10px] font-bold transition-all whitespace-nowrap",
                        dropChain === c.id
                          ? "bg-primary/15 text-primary"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                      title={c.name}
                    >
                      {c.icon} {c.name}
                    </button>
                  ))}
                </div>
              )}
              {/* Column headers */}
              <div className="flex items-center px-3 py-1 text-[9px] font-medium text-muted-foreground border-b border-border/50 shrink-0">
                <span className="flex-1">Pair</span>
                <span className="w-20 text-right">Price</span>
                <span className="w-14 text-right">24h %</span>
              </div>
              {/* Pair list — all LE pairs rendered; container is scroll-bounded */}
              <div className="overflow-y-auto max-h-64 min-h-0">
                {dropFiltered.length === 0 ? (
                  <div className="flex items-center justify-center h-16 text-xs text-muted-foreground">No pairs found</div>
                ) : (
                  dropFiltered.map(m => {
                    const urlSymbol = m.symbol.replace('/', '-');
                    const isActive = m.symbol === symbol;
                    const isUp = m.priceChangePercent24h >= 0;
                    const isLEPair  = (m as any).leSource  === true || (m as any).type === "letsexchange";
                    const isSsPair  = (m as any).ssSource  === true || (m as any).type === "simpleswap";
                    const isBridge  = !isLEPair && !isSsPair
                      ? false
                      : new Set(["ETH","WETH","BNB","MATIC","POL","AVAX","SEI","WBTC","ARB","OP","MNT","LINK","UNI","DAI","USDC","USDT","CRO","ZK"]).has(m.baseAsset.toUpperCase());
                    const isExternal = isLEPair || isSsPair;
                    return (
                      <Link
                        key={m.symbol}
                        href={`/trade/${urlSymbol}`}
                        onClick={() => { setPairDropOpen(false); setDropSearch(""); }}
                        className={cn(
                          "flex items-center px-3 py-2 gap-2.5 hover:bg-white/5 cursor-pointer transition-colors",
                          isActive && "bg-primary/10 border-l-2 border-l-primary"
                        )}
                      >
                        <CoinLogo symbol={m.baseAsset} size={24} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1 flex-wrap">
                            <span className="text-xs font-semibold text-foreground">{m.baseAsset}</span>
                            <span className="text-[10px] text-muted-foreground">/{m.quoteAsset}</span>
                            {isLEPair && (
                              <span className="text-[8px] px-1 py-px rounded bg-yellow-500/20 text-yellow-400 font-bold leading-none">⚡ LE</span>
                            )}
                            {isSsPair && (
                              <span className="text-[8px] px-1 py-px rounded bg-blue-500/20 text-blue-400 font-bold leading-none">SS</span>
                            )}
                            {isBridge && (
                              <span className="text-[8px] px-1 py-px rounded bg-purple-500/20 text-purple-400 font-bold leading-none">🌉</span>
                            )}
                          </div>
                        </div>
                        <span className="w-20 text-right text-[11px] font-mono text-foreground tabular-nums">
                          {isExternal && m.lastPrice === 0 ? "—" : formatPrice(m.lastPrice)}
                        </span>
                        <span className={cn(
                          "w-14 text-right text-[10px] font-bold tabular-nums",
                          isUp ? "text-buy" : "text-sell"
                        )}>
                          {isExternal && m.priceChangePercent24h === 0 ? "—" : Number.isFinite(m.priceChangePercent24h) ? `${isUp ? "+" : ""}${formatFixed(m.priceChangePercent24h, 2)}%` : "—"}
                        </span>
                      </Link>
                    );
                  })
                )}
                {dropFiltered.length > 0 && !dropSearch.trim() && (
                  <div className="flex items-center justify-center gap-1.5 py-2 border-t border-border/50 bg-secondary/20">
                    <span className="text-[10px] text-muted-foreground">
                      {dropFiltered.length.toLocaleString()} pairs · search to filter
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        
        <div className="flex flex-col">
          <span className={cn("text-lg font-mono font-bold leading-none", isPositive ? "text-buy" : "text-sell")}>
            {formatPrice(ticker.lastPrice)}
          </span>
          <span className="text-xs text-muted-foreground font-mono mt-1">{usdEquivalent}</span>
        </div>

        <div className="hidden sm:flex flex-col">
          <span className="text-xs text-muted-foreground">24h Change</span>
          <span className={cn("text-sm font-mono mt-0.5", isPositive ? "text-buy" : "text-sell")}>
            {formatPercent(ticker.priceChangePercent)}
          </span>
        </div>

        <div className="hidden md:flex flex-col">
          <span className="text-xs text-muted-foreground">24h High</span>
          <span className="text-sm font-mono text-foreground mt-0.5">{formatPrice(ticker.highPrice)}</span>
        </div>

        <div className="hidden md:flex flex-col">
          <span className="text-xs text-muted-foreground">24h Low</span>
          <span className="text-sm font-mono text-foreground mt-0.5">{formatPrice(ticker.lowPrice)}</span>
        </div>

        <div className="hidden lg:flex flex-col">
          <span className="text-xs text-muted-foreground">24h Vol({symbol.split('-')[0]})</span>
          <span className="text-sm font-mono text-foreground mt-0.5">{formatVolume(ticker.volume)}</span>
        </div>

        {/* Trade uses customer order-book liquidity only. */}
        <div className="ml-auto flex items-center gap-1.5 px-3 py-1.5 bg-primary/8 border border-primary/20 rounded-xl shrink-0">
          <div className="hidden sm:block">
            <p className="text-[10px] font-black text-primary uppercase tracking-wider leading-tight">Order-book only</p>
            <p className="text-[9px] text-muted-foreground leading-tight">Customer orders only</p>
          </div>
          <span className="sm:hidden text-[10px] font-bold text-primary">Order-book only</span>
        </div>
      </div>

      {/* Main Trading Area — Poloniex-style: Pairs | Chart | OrderBook+Form */}
      <div className="flex-1 flex overflow-hidden">

        {/* LEFT: Market Pairs Sidebar — same categories as Markets page */}
        <div className="hidden xl:flex w-[185px] shrink-0 border-r border-border flex-col min-h-0 bg-card">
          {/* Search */}
          <div className="px-2 py-1.5 border-b border-border shrink-0">
            <div className="relative">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-muted-foreground" />
              <input
                type="text"
                placeholder="Search…"
                value={marketSearch}
                onChange={e => setMarketSearch(e.target.value)}
                className="w-full pl-6 pr-2 py-1 text-[10px] bg-secondary/60 border border-border rounded outline-none focus:border-primary/60 placeholder:text-muted-foreground/50"
              />
            </div>
          </div>
          {/* Category tabs */}
          <div className="flex flex-wrap gap-0.5 px-2 py-1.5 border-b border-border shrink-0">
            {SIDE_TABS.filter(t => sideCounts[t.id] > 0).map(t => (
              <button
                key={t.id}
                onClick={() => { setSideTab(t.id); setMarketSearch(""); }}
                className={cn(
                  "px-1.5 py-0.5 rounded text-[9px] font-bold transition-all whitespace-nowrap",
                  sideTab === t.id
                    ? "bg-primary/15 text-primary"
                    : `${t.color} opacity-60 hover:opacity-100`
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          {/* Column headers */}
          <div className="flex items-center px-2 py-0.5 text-[8px] font-medium text-muted-foreground border-b border-border/50 shrink-0">
            <span className="flex-1">Pair</span>
            <span className="w-16 text-right">Price</span>
            <span className="w-10 text-right">24h%</span>
          </div>
          {/* Pair list */}
          <div className="flex-1 overflow-y-auto min-h-0">
            {filteredMarkets.length === 0 ? (
              <div className="flex items-center justify-center h-16 text-[10px] text-muted-foreground">
                {catalogSearchLoading
                  ? "Searching markets…"
                  : catalogSearchError
                    ? catalogSearchError
                    : "No pairs"}
              </div>
            ) : (
              filteredMarkets.map(m => {
                const urlSym = m.symbol.replace('/', '-');
                const isActive = m.symbol === symbol;
                const isUp = m.priceChangePercent24h >= 0;
                const isBase = String((m as any).network ?? "") === "base-network";
                const isZora = String((m as any).network ?? "") === "zora-network";
                return (
                  <Link
                    key={m.symbol}
                    href={`/trade/${urlSym}`}
                    className={cn(
                      "flex items-center px-2 py-1.5 gap-1.5 hover:bg-white/5 cursor-pointer transition-colors border-b border-border/20",
                      isActive && "bg-primary/10 border-l-2 border-l-primary"
                    )}
                  >
                    <CoinLogo symbol={m.baseAsset} size={18} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-0.5 flex-wrap">
                        <span className="text-[10px] font-semibold text-foreground truncate">{m.baseAsset}</span>
                        {isBase && <span className="text-[7px] px-0.5 rounded bg-blue-500/20 text-blue-400 font-bold leading-none">B</span>}
                        {isZora && <span className="text-[7px] px-0.5 rounded bg-pink-500/20 text-pink-400 font-bold leading-none">Z</span>}
                      </div>
                      <div className="text-[8px] text-muted-foreground">/{m.quoteAsset}</div>
                    </div>
                    <div className="text-right">
                      <div className="text-[9px] font-mono text-foreground tabular-nums">
                        {m.lastPrice > 0 ? formatPrice(m.lastPrice) : "—"}
                      </div>
                      <div className={cn("text-[8px] font-bold tabular-nums", isUp ? "text-buy" : "text-sell")}>
                        {Number.isFinite(m.priceChangePercent24h) && m.priceChangePercent24h !== 0
                          ? `${isUp ? "+" : ""}${formatFixed(m.priceChangePercent24h, 1)}%`
                          : "—"}
                      </div>
                    </div>
                  </Link>
                );
              })
            )}
            <div className="py-2 text-center text-[8px] text-muted-foreground">
              {filteredMarkets.length.toLocaleString()} pairs
            </div>
          </div>
        </div>

        {/* CENTER: Chart & Bottom Tabs */}
        <div className="flex-1 flex flex-col min-w-0">
          <div className="flex-1 border-b border-border relative min-h-0" style={{ minHeight: "320px" }}>
            <Chart
              key={symbol}
              symbol={symbol}
              interval={candleInterval}
              range={chartRange}
              onRangeChange={setChartRange}
              disableAutoInterval={true}
              tradeRevision={apiTrades?.[0] ? `${apiTrades[0].id}:${apiTrades[0].quantity}:${apiTrades[0].timestamp}` : ""}
              onIntervalChange={setCandleInterval}
              data={candles}
            />
          </div>
          <div className="h-[220px] shrink-0 bg-card flex flex-col border-t border-border">
            {/* Tab bar + controls row */}
            <div className="flex items-center justify-between px-2 border-b border-border shrink-0">
              <div className="flex gap-0">
                {([
                  { key: "open",      label: `Open Orders(${orderPages.active})` },
                  { key: "history",   label: `Order History(${Math.max(0, orderPages.total - orderPages.active)})` },
                  { key: "trades",    label: "Trade History" },
                  { key: "liquidity", label: "Native Book" },
                ] as { key: BottomTab; label: string }[]).map(t => (
                  <button
                    key={t.key}
                    onClick={() => setBottomTab(t.key)}
                    className={cn(
                      "py-2 px-3 border-b-2 transition-colors whitespace-nowrap text-[11px] font-medium",
                      bottomTab === t.key
                        ? "border-primary text-primary"
                        : "border-transparent text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              {/* Right controls */}
              <div className="flex items-center gap-3 text-[10px] text-muted-foreground shrink-0">
                {bottomTab === "open" && openOrders.length > 0 && (
                  <label className="flex items-center gap-1.5 cursor-pointer hover:text-foreground transition-colors">
                    <input
                      type="checkbox"
                      checked={cancelPairOnly}
                      onChange={e => setCancelPairOnly(e.target.checked)}
                      className="w-3 h-3 accent-primary"
                    />
                    Cancel orders of the current trading pair
                  </label>
                )}
              </div>
            </div>

            {/* Tab content */}
            <div className="flex-1 overflow-auto">
              {["open", "history", "trades"].includes(bottomTab) && <WalletOrdersSummary data={orderPages} symbol={symbol} />}
              {["open", "history", "trades"].includes(bottomTab) && (
                <ExecutionHistoryButtons walletAddress={address} onOpen={setTrackedExecution} />
              )}
              {/* ── Open Orders ── */}
              {bottomTab === "open" && (() => {
                const rows = openOrders;
                return rows.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-muted-foreground text-xs">
                    {orderPages.needsAuthorization ? "Sign once above to view your open orders." : orderPages.isPending && address ? "Loading orders…" : orderPages.isError ? "Orders unavailable—retry above." : address ? "No open orders in the loaded pages." : "Log in or connect wallet to view open orders."}
                  </div>
                ) : (
                  <table className="w-full text-left text-[11px] font-mono">
                    <thead className="sticky top-0 bg-card z-10">
                      <tr className="text-muted-foreground font-sans border-b border-border">
                        <th className="px-3 py-1.5 font-medium">Date & Time</th>
                        <th className="px-3 py-1.5 font-medium">Pair</th>
                        <th className="px-3 py-1.5 font-medium">Type</th>
                        <th className="px-3 py-1.5 font-medium">Side</th>
                        <th className="px-3 py-1.5 font-medium text-right">Price</th>
                        <th className="px-3 py-1.5 font-medium text-right">Amount</th>
                        <th className="px-3 py-1.5 font-medium text-right">Total</th>
                        <th className="px-3 py-1.5 font-medium text-right">Filled</th>
                        <th className="px-3 py-1.5 font-medium text-right">Unfilled</th>
                        <th className="px-3 py-1.5 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {rows.map((o: any, i: number) => {
                        const qty = Number(o.quantity);
                        const unfilled = o.remainingQuantity ??
                          subtractExactOrderAmounts(o.quantity, o.filledQuantity ?? "0");
                        const total = Number(o.price ?? 0) * qty;
                        return (
                          <tr key={o.id ?? i} className="hover:bg-white/5 transition-colors">
                            <td className="px-3 py-1.5 text-muted-foreground">{new Date(o.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</td>
                            <td className="px-3 py-1.5">{o.symbol}</td>
                            <td className="px-3 py-1.5 capitalize text-muted-foreground">{o.type ?? "limit"}</td>
                            <td className={cn("px-3 py-1.5 font-semibold capitalize", o.side === "buy" ? "text-buy" : "text-sell")}>{o.side}</td>
                            <td className="px-3 py-1.5 text-right">{formatPrice(o.price)}</td>
                            <td className="px-3 py-1.5 text-right">{formatExactOrderAmount(o.quantity)}</td>
                            <td className="px-3 py-1.5 text-right text-muted-foreground">{formatPrice(total)}</td>
                            <td className="px-3 py-1.5 text-right text-muted-foreground">{formatExactOrderAmount(o.filledQuantity ?? "0")}</td>
                            <td className="px-3 py-1.5 text-right">{unfilled == null ? "—" : formatExactOrderAmount(unfilled)}</td>
                            <td className="px-3 py-1.5 text-right">
                              <button
                                onClick={() => {
                                  const id = String(o.id);
                                  if (cancellingIds.has(id)) return;
                                  cancelOrder.mutate({
                                    orderId: id,
                                    walletAddress: String(o.walletAddress || address || ""),
                                    fundingRef: o.fundingRef,
                                  });
                                }}
                                disabled={cancellingIds.has(String(o.id)) || isPendingEvmOrder(o) || !["open", "partial"].includes(o.status)}
                                className="text-[10px] font-semibold px-2 py-0.5 rounded border border-red-500/40 text-red-400 hover:bg-red-500/10 hover:border-red-500 transition-all disabled:opacity-40"
                              >
                                {cancellingIds.has(String(o.id)) ? "…" : "Cancel"}
                              </button>
                              <button
                                type="button"
                                data-testid={`button-track-order-${String(o.id)}`}
                                onClick={() => setTrackedExecution({
                                  subjectType: "order",
                                  id: String(o.id),
                                  walletAddress: String(o.walletAddress || address || ""),
                                })}
                                className="ml-2 text-[10px] font-semibold px-2 py-0.5 rounded border border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/10"
                              >
                                Track
                              </button>
                              <SettlementPendingNotice order={o} />
                              <OrderRetryButton order={o} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
              })()}

              {/* ── Order History ── */}
              {bottomTab === "history" && (() => {
                const rows = filledOrders;
                return rows.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-muted-foreground text-xs">
                    {!address ? "Log in or connect wallet to view order history." : orderPages.needsAuthorization ? "Sign once above to view your order history." : orderPages.isPending ? "Loading orders…" : orderPages.isError ? "Orders unavailable—retry above." : "No history in the loaded pages."}
                  </div>
                ) : (
                  <table className="w-full text-left text-[11px] font-mono">
                    <thead className="sticky top-0 bg-card z-10">
                      <tr className="text-muted-foreground font-sans border-b border-border">
                        <th className="px-3 py-1.5 font-medium">Date & Time</th>
                        <th className="px-3 py-1.5 font-medium">Pair</th>
                        <th className="px-3 py-1.5 font-medium">Type</th>
                        <th className="px-3 py-1.5 font-medium">Side</th>
                        <th className="px-3 py-1.5 font-medium text-right">Price</th>
                        <th className="px-3 py-1.5 font-medium text-right">Amount</th>
                        <th className="px-3 py-1.5 font-medium text-right">Total</th>
                        <th className="px-3 py-1.5 font-medium">Status</th>
                        <th className="px-3 py-1.5 font-medium">Tx / ID</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {rows.map((o: any, i: number) => {
                        const qty = Number(o.filledQuantity ?? o.quantity);
                        const total = Number(o.total ?? (Number(o.price ?? 0) * qty));
                        return (
                          <tr key={o.id ?? i} className="hover:bg-white/5 transition-colors">
                            <td className="px-3 py-1.5 text-muted-foreground">{formatDateTime(o.updatedAt ?? o.createdAt)}</td>
                            <td className="px-3 py-1.5">{o.symbol}</td>
                            <td className="px-3 py-1.5 capitalize text-muted-foreground">{o.type ?? "limit"}</td>
                            <td className={cn("px-3 py-1.5 font-semibold capitalize", o.side === "buy" ? "text-buy" : "text-sell")}>{o.side}</td>
                            <td className="px-3 py-1.5 text-right">{formatPrice(o.price)}</td>
                            <td className="px-3 py-1.5 text-right">{formatExactOrderAmount(o.filledQuantity ?? o.quantity)}</td>
                            <td className="px-3 py-1.5 text-right text-muted-foreground">{formatPrice(total)}</td>
                            <td className="px-3 py-1.5">
                              {String(o.txid ?? "").startsWith("htlc-pending-") ? (
                                <span className="capitalize font-semibold text-[10px] text-amber-400 flex items-center gap-0.5">
                                  <svg className="w-2.5 h-2.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                                  Settling
                                </span>
                              ) : (
                                <span className={cn("capitalize font-semibold text-[10px]", o.status === "filled" ? "text-buy" : "text-muted-foreground")}>{o.status}</span>
                              )}
                            </td>
                            <td className="px-3 py-1.5">
                              <div className="flex flex-col gap-0.5">
                                <span className="text-[10px] font-mono text-muted-foreground">#{String(o.id).slice(0, 8)}</span>
                                {o.txid && getOrderExplorerUrl(o) ? (
                                  <a href={getOrderExplorerUrl(o)!} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-primary hover:underline">
                                    <CheckCircle2 className="w-3 h-3 shrink-0" />
                                    <span className="text-[10px] font-mono">{o.txid.slice(0, 12)}…</span>
                                    <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                                  </a>
                                ) : (
                                  <span className="text-muted-foreground text-[10px]">—</span>
                                )}
                                {o.status === "cancelled" &&
                                  !o.txid &&
                                  String(o.fundingRef ?? "").startsWith("evm-order:1:") && (
                                    <button
                                      type="button"
                                      onClick={() => cancelOrder.mutate({
                                        orderId: String(o.id),
                                        walletAddress: String(o.walletAddress || address || ""),
                                        fundingRef: o.fundingRef,
                                      })}
                                      disabled={cancellingIds.has(String(o.id)) || cancelOrder.isPending}
                                      className="mt-1 text-[10px] font-semibold text-amber-300 underline disabled:opacity-40"
                                    >
                                      {cancellingIds.has(String(o.id)) ? "Checking escrow…" : "Check escrow and refund"}
                                    </button>
                                  )}
                                <button
                                  type="button"
                                  data-testid={`button-track-order-history-${String(o.id)}`}
                                  onClick={() => setTrackedExecution({
                                    subjectType: "order",
                                    id: String(o.id),
                                    walletAddress: String(o.walletAddress || address || ""),
                                  })}
                                  className="mt-1 block text-[10px] font-semibold text-emerald-400 underline"
                                >
                                  View execution evidence
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
              })()}

              {/* ── Trade History (user's own filled orders) ── */}
              {bottomTab === "trades" && (() => {
                const myTrades = allOrders.filter((o: any) =>
                  isPositiveOrderAmount(o.filledQuantity) &&
                  o.status !== "cancelled" &&
                  !String(o.txid ?? "").startsWith("htlc-pending-")
                );
                return myTrades.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-muted-foreground text-xs">
                    {!address ? "Log in or connect wallet to view trade history." : "No filled trades yet. Place an order to get started."}
                  </div>
                ) : (
                  <table className="w-full text-left text-[11px] font-mono">
                    <thead className="sticky top-0 bg-card z-10">
                      <tr className="text-muted-foreground font-sans border-b border-border">
                        <th className="px-3 py-1.5 font-medium">Time</th>
                        <th className="px-3 py-1.5 font-medium">Pair</th>
                        <th className="px-3 py-1.5 font-medium">Type</th>
                        <th className="px-3 py-1.5 font-medium">Side</th>
                        <th className="px-3 py-1.5 font-medium text-right">Fill Price</th>
                        <th className="px-3 py-1.5 font-medium text-right">Amount</th>
                        <th className="px-3 py-1.5 font-medium text-right">Total</th>
                        <th className="px-3 py-1.5 font-medium">Tx / ID</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {myTrades.slice(0, 50).map((o: any, i: number) => {
                        const qty   = Number(o.filledQuantity ?? o.quantity);
                        const px    = Number(o.price ?? 0);
                        const total = Number(o.total ?? (px * qty));
                        return (
                          <tr key={o.id ?? i} className="hover:bg-white/5 transition-colors">
                            <td className="px-3 py-1.5 text-muted-foreground">{formatDateTime(o.updatedAt ?? o.createdAt)}</td>
                            <td className="px-3 py-1.5">{o.symbol}</td>
                            <td className="px-3 py-1.5 capitalize text-muted-foreground">{o.type ?? "limit"}</td>
                            <td className={cn("px-3 py-1.5 font-semibold capitalize", o.side === "buy" ? "text-buy" : "text-sell")}>{o.side}</td>
                            <td className={cn("px-3 py-1.5 text-right font-mono", o.side === "buy" ? "text-buy" : "text-sell")}>{formatPrice(px)}</td>
                            <td className="px-3 py-1.5 text-right">{formatExactOrderAmount(o.filledQuantity ?? o.quantity)}</td>
                            <td className="px-3 py-1.5 text-right text-muted-foreground">{formatPrice(total)}</td>
                            <td className="px-3 py-1.5">
                              <div className="flex flex-col gap-0.5">
                                <span className="text-[10px] font-mono text-muted-foreground">#{String(o.id).slice(0, 8)}</span>
                                {o.txid && getOrderExplorerUrl(o) ? (
                                  <a href={getOrderExplorerUrl(o)!} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-primary hover:underline">
                                    <CheckCircle2 className="w-3 h-3 shrink-0" />
                                    <span className="text-[10px] font-mono">{o.txid.slice(0, 12)}…</span>
                                    <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                                  </a>
                                ) : (
                                  <span className="text-muted-foreground text-[10px]">pending</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
              })()}

              {/* Verified native orderbook summary */}
              {bottomTab === "liquidity" && (() => {
                const bids = (orderBook as any).bids ?? [];
                const asks = (orderBook as any).asks ?? [];
                const bestBid = bids[0] ? Number(bids[0].price ?? bids[0][0]) : null;
                const bestAsk = asks[0] ? Number(asks[0].price ?? asks[0][0]) : null;
                return (
                  <div className="h-full overflow-y-auto p-4 space-y-4">
                    <div>
                      <p className="text-xs font-semibold flex items-center gap-2">
                        <BarChart3 className="w-4 h-4 text-primary" />
                        Native customer order book · {symbol}
                      </p>
                      <p className="text-[10px] text-muted-foreground mt-1">
                        Only customer orders in the current order-book response count as resting liquidity.
                      </p>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="rounded-xl border border-buy/20 bg-buy/5 p-3">
                        <p className="text-[10px] text-muted-foreground">Bid price levels</p>
                        <p className="mt-1 font-mono font-semibold text-buy">{bids.length}</p>
                        <p className="mt-1 text-[10px] text-muted-foreground">
                          Best bid {bestBid != null && Number.isFinite(bestBid) ? formatPrice(bestBid) : "—"}
                        </p>
                      </div>
                      <div className="rounded-xl border border-sell/20 bg-sell/5 p-3">
                        <p className="text-[10px] text-muted-foreground">Ask price levels</p>
                        <p className="mt-1 font-mono font-semibold text-sell">{asks.length}</p>
                        <p className="mt-1 text-[10px] text-muted-foreground">
                          Best ask {bestAsk != null && Number.isFinite(bestAsk) ? formatPrice(bestAsk) : "—"}
                        </p>
                      </div>
                    </div>
                    {bids.length === 0 && asks.length === 0 && (
                      <p className="rounded-lg border border-border bg-background/50 p-3 text-xs text-muted-foreground">
                        No eligible customer limit orders are currently visible for this pair.
                      </p>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>

        {/* CENTER-RIGHT: Order Book + Market Trades */}
        <div className="hidden lg:flex w-[240px] xl:w-[260px] shrink-0 border-l border-border flex-col min-h-0 bg-card">
          <OrderBook
            data={orderBook}
            lastPrice={ticker.lastPrice}
            onFill={handleOrderBookFill}
            symbol={symbol}
            trades={trades as any}
            externalFlash={obFlash}
          />
        </div>

        {/* FAR-RIGHT: Orderbook-only Trade Panel */}
        <div className="hidden lg:flex w-[270px] xl:w-[300px] shrink-0 border-l border-border flex-col min-h-0 bg-card">
          <div className="shrink-0 px-2 pt-2">
            <TradingRouteReadiness
              apiBase={API_BASE}
              symbol={symbol}
              walletAddress={address}
              walletNetwork={network}
              walletChainId={network === "evm" ? walletChainId : null}
              compact
            />
          </div>
          <div className="shrink-0 border-b border-border px-2 pt-2 pb-2">
            {/* Trade uses only actual customer orders on verified settlement routes. */}
            <div className={cn(
              "flex items-center gap-1.5 px-2 py-1 rounded-lg mb-2 text-[10px]",
              walletEscrowPairAvailable
                ? "bg-primary/8 text-primary border border-primary/20"
                : hasRealOB
                ? "bg-buy/8 text-buy border border-buy/20"
                : "bg-amber-500/10 text-amber-300 border border-amber-500/25"
            )}>
              {walletEscrowPairAvailable ? (
                <>
                  <BookOpen className="w-3 h-3 shrink-0" />
                  <span className="font-semibold">Wallet escrow enabled</span>
                  <span className="text-muted-foreground ml-auto">Limit orders</span>
                </>
              ) : hasRealOB ? (
                <>
                  <Droplets className="w-3 h-3 shrink-0" />
                  <span className="font-semibold">Customer orders available</span>
                  <span className="text-muted-foreground ml-auto">Order book</span>
                </>
              ) : (
                <>
                  <BookOpen className="w-3 h-3 shrink-0" />
                  <span className="font-semibold">No customer orders available</span>
                  <span className="text-muted-foreground ml-auto">Order form stays route-gated</span>
                </>
              )}
            </div>
          </div>

          {/* ── Order-book trade form ─────────────────────────────────────── */}
          <div className="flex-1 overflow-y-auto min-h-0">
            <OrderForm
              symbol={symbol}
              networkBlocked={pairNetwork.blocked}
              currentPrice={ticker.lastPrice}
              externalFill={orderBookFill}
              onOrderPlaced={(execution) => {
                void refetchOrders();
                void refetchTrades();
                void refetchOrderBook();
                if (execution?.id && address) {
                  setTrackedExecution({
                    subjectType: execution.subjectType,
                    id: execution.id,
                    walletAddress: address,
                  });
                }
              }}
              onTradeFlash={handleTradeFlash}
            />
          </div>
        </div>

        {/* MOBILE: Order-book Trade Panel */}
        <div className="lg:hidden w-full shrink-0 border-t border-border bg-card">
          <OrderForm
            symbol={symbol}
            networkBlocked={pairNetwork.blocked}
            currentPrice={ticker.lastPrice}
            externalFill={orderBookFill}
            onOrderPlaced={(execution) => {
              void refetchOrders();
              if (execution?.id && address) {
                setTrackedExecution({
                  subjectType: execution.subjectType,
                  id: execution.id,
                  walletAddress: address,
                });
              }
            }}
            onTradeFlash={handleTradeFlash}
          />
        </div>
      </div>

    </div>

    <TradeExecutionTracker
      open={!!trackedExecution}
      onOpenChange={(open) => { if (!open) setTrackedExecution(null); }}
      subjectType={trackedExecution?.subjectType ?? "order"}
      subjectId={trackedExecution?.id ?? ""}
      walletAddress={trackedExecution?.walletAddress ?? ""}
      walletProvider={provider}
      walletNetwork={network}
    />
    </>
  );
}
