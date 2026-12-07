import { useRememberedView } from "@/hooks/useRememberedView";
import { useState, useMemo, Fragment, useEffect, useRef, useCallback, lazy, Suspense } from "react";
import { useSEO } from "@/hooks/useSEO";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  TrendingUp, Globe, ArrowUpRight, Search, RefreshCw,
  BarChart2, ShieldCheck, Layers, ExternalLink, Coins,
  ArrowUpDown, ArrowLeftRight, ChevronDown, Droplets, Zap, X, ChevronUp, ChevronLeft,
  Shield, Link2, Copy, Check, FlaskConical, Receipt, AlertTriangle, CheckCircle2, Info,
  Cpu, Waves, Activity, Gauge,
} from "lucide-react";
import { useLocation } from "wouter";
import { cn } from "@/lib/utils";
import { buildCoinChangeMap, getCoinPercentChange } from "@/lib/marketChange";
import { MarketChangeValue } from "@/components/markets/MarketChangeValue";
import { CoinPriceValue, type CoinMarketData } from "@/components/markets/CoinPriceValue";
import { BrandLogo, OrahInline, OrahO } from "@/components/BrandLogo";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { useBsvChain, fmtHashrate, fmtDifficulty, fmtMempoolMb, fmtBlockAge } from "@/hooks/useBsvChain";
import { useSettingsStore, convertFromUsd, getCurrencySymbol, formatQuoteAmount } from "@/store/useSettingsStore";
import { READ_ONLY_PREVIEW } from "@/lib/readOnlyPreview";
const Chart = lazy(() => import("@/components/trading/Chart").then(m => ({ default: m.Chart })));

/* ── Known token contracts: symbol → { contract, chain } ── */
const KNOWN_CONTRACTS: Record<string, { contract: string; chain: string }> = {
  // Ethereum mainnet ERC-20
  WBTC:    { contract: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", chain: "ETH" },
  WETH:    { contract: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", chain: "ETH" },
  USDT:    { contract: "0xdAC17F958D2ee523a2206206994597C13D831ec7", chain: "ETH" },
  USDC:    { contract: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", chain: "ETH" },
  DAI:     { contract: "0x6B175474E89094C44Da98b954EedeAC495271d0F", chain: "ETH" },
  PAXG:    { contract: "0x45804880De22913dAFE09f4980848ECE6EcbAf78", chain: "ETH" },
  XAUT:    { contract: "0x68749665FF8D2d112Fa859AA293F07A622782F38", chain: "ETH" },
  YFI:     { contract: "0x0bc529c00C6401aEF6D220BE8C6Ea1667F6Ad93e", chain: "ETH" },
  LINK:    { contract: "0x514910771AF9Ca656af840dff83E8264EcF986CA", chain: "ETH" },
  UNI:     { contract: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", chain: "ETH" },
  AAVE:    { contract: "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9", chain: "ETH" },
  SHIB:    { contract: "0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE", chain: "ETH" },
  PEPE:    { contract: "0x6982508145454Ce325dDbE47a25d4ec3d2311933", chain: "ETH" },
  MATIC:   { contract: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0", chain: "ETH" },
  POL:     { contract: "0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6", chain: "ETH" },
  CRV:     { contract: "0xD533a949740bb3306d119CC777fa900bA034cd52", chain: "ETH" },
  SNX:     { contract: "0xC011a73ee8576Fb46F5E1c5751cA3B9Fe0af2a6F", chain: "ETH" },
  MKR:     { contract: "0x9f8F72aA9304c8B593d555F12eF6589cC3A579A2", chain: "ETH" },
  COMP:    { contract: "0xc00e94Cb662C3520282E6f5717214004A7f26888", chain: "ETH" },
  BAL:     { contract: "0xba100000625a3754423978a60c9317c58a424e3D", chain: "ETH" },
  LDO:     { contract: "0x5A98FcBEA516Cf06857215779Fd812CA3beF1B32", chain: "ETH" },
  RPL:     { contract: "0xD33526068D116cE69F19A9ee46F0bd304F21A51f", chain: "ETH" },
  "1INCH": { contract: "0x111111111117dC0aa78b770fA6A738034120C302", chain: "ETH" },
  GRT:     { contract: "0xc944E90C64B2c07662A292be6244BDf05Cda44a7", chain: "ETH" },
  FET:     { contract: "0xaea46A60368A7bD060eec7DF8CBa43b7EF41Ad85", chain: "ETH" },
  WLD:     { contract: "0x163f8C2467924be0ae7B5347228CABF260318753", chain: "ETH" },
  ENS:     { contract: "0xC18360217D8F7Ab5e7c516566761Ea12Ce7F9D72", chain: "ETH" },
  IMX:     { contract: "0xF57e7e7C23978C3cAEC3C3548E3D615c346e79fF", chain: "ETH" },
  SAND:    { contract: "0x3845badAde8e6dFF049820680d1F14bD3903a5d0", chain: "ETH" },
  MANA:    { contract: "0x0F5D2fB29fb7d3CFeE444a200298f468908cC942", chain: "ETH" },
  AXS:     { contract: "0xBB0E17EF65F82Ab018d8EDd776e8DD940327B28b", chain: "ETH" },
  CHZ:     { contract: "0x3506424F91fD33084466F402d5D97f05F8e3b4AF", chain: "ETH" },
  SUSHI:   { contract: "0x6B3595068778DD592e39A122f4f5a5cF09C90fE2", chain: "ETH" },
  ZRX:     { contract: "0xE41d2489571d322189246DaFA5ebDe1F4699F498", chain: "ETH" },
  BAT:     { contract: "0x0D8775F648430679A709E98d2b0Cb6250d2887EF", chain: "ETH" },
  HOT:     { contract: "0x6c6EE5e31d828De241282B9606C8e98Ea48526E2", chain: "ETH" },
  FTT:     { contract: "0x50D1c9771902476076eCFc8B2A83Ad6b9355a4c9", chain: "ETH" },
  OCEAN:   { contract: "0x967da4048cD07aB37855c090aAF366e4ce1b9F48", chain: "ETH" },
  // Arbitrum
  ARB:     { contract: "0x912CE59144191C1204E64559FE8253a0e49E6548", chain: "Arbitrum" },
  GMX:     { contract: "0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a", chain: "Arbitrum" },
  // Optimism
  OP:      { contract: "0x4200000000000000000000000000000000000042", chain: "Optimism" },
  // BSC
  BUSD:    { contract: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", chain: "BSC" },
  CAKE:    { contract: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", chain: "BSC" },
  // Base / Zora ecosystem
  ZORA:    { contract: "0x1111111111166B7FE7bd91CA18A7FE55b40B963", chain: "Base" },
  DEGEN:   { contract: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", chain: "Base" },
  BRETT:   { contract: "0x532f27101965dd16442E59d40670FaF5eBB142E4", chain: "Base" },
  HIGHER:  { contract: "0x0578d8A44db98B23BF096A382e016e29a5Ce0ffe", chain: "Base" },
  ENJOY:   { contract: "0xa6B280B42CB0b7c4a4F789eC6cCC3a7609A1Bc39", chain: "Zora" },
  MOCHI:   { contract: "0xF6e932Ca12afa26665dC4dDE7e27be02A7c02e50", chain: "Base" },
  TOSHI:   { contract: "0xAC1Bd2486aAf3B5C0fc3Fd868558b082a531B2B4", chain: "Base" },
  NORMIE:  { contract: "0x7F12d13B34F5F4f0a9449c16Bcd42f0da47AF200", chain: "Base" },
  DOGINME: { contract: "0x6921B130D297cc43754afba22e5EAc0FBf8Db75b", chain: "Base" },
  MFER:    { contract: "0xe3086852A4B125803C815a158249ae468A3254Ca", chain: "Base" },
};

/* ── CoinGecko / CMC slug helpers ── */
const CG_SLUG_OVERRIDES: Record<string, string> = {
  BTC:"bitcoin", ETH:"ethereum", BNB:"binancecoin", XRP:"ripple",
  ADA:"cardano", SOL:"solana", DOGE:"dogecoin", DOT:"polkadot",
  TRX:"tron", MATIC:"matic-network", POL:"matic-network",
  LTC:"litecoin", BCH:"bitcoin-cash", AVAX:"avalanche-2",
  LINK:"chainlink", UNI:"uniswap", ATOM:"cosmos", ALGO:"algorand",
  VET:"vechain", FIL:"filecoin", EOS:"eos", NEAR:"near",
  ICP:"internet-computer", SAND:"the-sandbox", MANA:"decentraland",
  AXS:"axie-infinity", THETA:"theta-token", FTM:"fantom",
  AAVE:"aave", GRT:"the-graph", KSM:"kusama", SHIB:"shiba-inu",
  USDT:"tether", USDC:"usd-coin", DAI:"dai", BSV:"bitcoin-sv",
  CAKE:"pancakeswap-token", RUNE:"thorchain", CRV:"curve-dao-token",
  MKR:"maker", SNX:"synthetix-network-token", COMP:"compound-governance-token",
  ETC:"ethereum-classic", EGLD:"elrond-erd-2", HNT:"helium",
  YFI:"yearn-finance", SUSHI:"sushi", BAL:"balancer", LDO:"lido-dao",
  ARB:"arbitrum", OP:"optimism", ENS:"ethereum-name-service",
  FET:"fetch-ai", WLD:"worldcoin-wld", IMX:"immutable-x",
  PEPE:"pepe", BRETT:"brett", DEGEN:"degen-base",
};
const CMC_SLUG_OVERRIDES: Record<string, string> = {
  BTC:"bitcoin", ETH:"ethereum", BNB:"bnb", XRP:"xrp",
  ADA:"cardano", SOL:"solana", DOGE:"dogecoin", DOT:"polkadot",
  TRX:"tron", MATIC:"polygon", POL:"polygon",
  LTC:"litecoin", BCH:"bitcoin-cash", AVAX:"avalanche",
  LINK:"chainlink", UNI:"uniswap", ATOM:"cosmos", ALGO:"algorand",
  VET:"vechain", FIL:"filecoin", EOS:"eos", NEAR:"near-protocol",
  ICP:"internet-computer", SAND:"the-sandbox", MANA:"decentraland",
  AXS:"axie-infinity", THETA:"theta-network", FTM:"fantom",
  AAVE:"aave", GRT:"the-graph", SHIB:"shiba-inu",
  USDT:"tether", USDC:"usd-coin", DAI:"multi-collateral-dai",
  BSV:"bitcoin-sv", CAKE:"pancakeswap", RUNE:"thorchain",
  CRV:"curve-dao-token", MKR:"maker", SNX:"synthetix-network-token",
  COMP:"compound", ETC:"ethereum-classic", YFI:"yearn-finance",
  SUSHI:"sushiswap", LDO:"lido-dao", ARB:"arbitrum", OP:"optimism",
  ENS:"ethereum-name-service", FET:"fetch", WLD:"worldcoin",
  IMX:"immutable", PEPE:"pepe",
};
function cgSlug(symbol: string, name: string) {
  return CG_SLUG_OVERRIDES[symbol.toUpperCase()]
    ?? (name || symbol).toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}
function cmcSlug(symbol: string, name: string) {
  return CMC_SLUG_OVERRIDES[symbol.toUpperCase()]
    ?? (name || symbol).toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}

/* kept for backward-compat (coin detail modal uses zoraContractFor) */
const ZORA_COINS = Object.entries(KNOWN_CONTRACTS).map(([symbol, v]) => ({
  id: symbol.toLowerCase(), symbol, name: symbol, chain: v.chain, contract: v.contract, image: "",
}));

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

function fmtUsd(n: number) {
  if (n >= 1e12) return "$" + (n / 1e12).toFixed(2) + "T";
  if (n >= 1e9)  return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6)  return "$" + (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3)  return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(0);
}
function fmtBtc(n: number) {
  if (n >= 1e3) return (n / 1e3).toFixed(2) + "K BTC";
  return n.toFixed(2) + " BTC";
}
function trustColor(score: number) {
  if (score >= 8) return "text-green-500";
  if (score >= 5) return "text-green-500";
  return "text-red-400";
}
function TrustDots({ score }: { score: number }) {
  return (
    <div className="flex items-center gap-0.5">
      {Array.from({ length: 10 }).map((_, i) => (
        <div key={i} className={cn("w-1.5 h-1.5 rounded-full",
          i < score
            ? score >= 8 ? "bg-green-500" : score >= 5 ? "bg-green-500" : "bg-red-400"
            : "bg-muted")} />
      ))}
    </div>
  );
}

// Chain colour map
const CHAIN_STYLE: Record<string, string> = {
  "Ethereum":      "bg-blue-500/10 text-blue-400 border-blue-500/20",
  "Ethereum L2":   "bg-blue-400/10 text-blue-300 border-blue-400/20",
  "BSC":           "bg-green-500/10 text-green-400 border-green-500/20",
  "Polygon":       "bg-purple-500/10 text-purple-400 border-purple-500/20",
  "Arbitrum":      "bg-sky-500/10 text-sky-400 border-sky-500/20",
  "Base/Optimism": "bg-red-500/10 text-red-400 border-red-500/20",
  "Optimism":      "bg-red-500/10 text-red-400 border-red-500/20",
  "Base":          "bg-blue-600/10 text-blue-400 border-blue-600/20",
  "Avalanche":     "bg-red-600/10 text-red-400 border-red-600/20",
  "Solana":        "bg-green-500/10 text-green-400 border-green-500/20",
  "Cosmos":        "bg-indigo-500/10 text-indigo-400 border-indigo-500/20",
  "THORChain":     "bg-orange-500/10 text-orange-400 border-orange-500/20",
  "Fantom":        "bg-cyan-500/10 text-cyan-400 border-cyan-500/20",
  "NEAR":          "bg-teal-500/10 text-teal-400 border-teal-500/20",
  "Multi-chain":   "bg-muted/60 text-muted-foreground border-border",
};
function ChainBadge({ chain }: { chain: string }) {
  const style = CHAIN_STYLE[chain] ?? "bg-muted/60 text-muted-foreground border-border";
  return (
    <span className={cn("inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold border", style)}>
      {chain}
    </span>
  );
}
function ExLogo({ src, name, type }: { src: string; name: string; type: string }) {
  const [errored, setErrored] = useState(false);
  if (errored) {
    return (
      <div className={cn(
        "w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0",
        type === "dex" ? "bg-violet-500/20 text-violet-300" : "bg-blue-500/20 text-blue-300"
      )}>
        {name?.[0] ?? "?"}
      </div>
    );
  }
  return (
    <img src={src} alt={name}
      className="w-7 h-7 rounded-full object-cover bg-secondary shrink-0"
      onError={() => setErrored(true)} />
  );
}

function CexBadge() {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold border bg-blue-600/10 text-blue-300 border-blue-600/20">
      CEX
    </span>
  );
}

type View       = "exchanges" | "coins";
type ExType     = "all" | "cex" | "dex";
type SortKey    = "rank" | "volume" | "marketcap" | "trust" | "name";
type CoinSort   = "rank" | "base" | "price" | "chg" | "vol";
type CoinSource = "all" | "cg" | "le" | "ss";

const SOURCE_META: Record<CoinSource, { label: string; cls: string; activeCls: string }> = {
  all: { label: "All",           cls: "border-border text-muted-foreground hover:text-foreground", activeCls: "bg-primary/15 border-primary/40 text-primary" },
  cg:  { label: "Market Data",   cls: "border-border text-muted-foreground hover:text-foreground", activeCls: "bg-orange-500/15 border-orange-500/40 text-orange-400" },
  le:  { label: "Swap Network",  cls: "border-border text-muted-foreground hover:text-foreground", activeCls: "bg-green-500/15 border-green-500/40 text-green-400" },
  ss:  { label: "Bridge Coins",  cls: "border-border text-muted-foreground hover:text-foreground", activeCls: "bg-blue-500/15 border-blue-500/40 text-blue-400" },
};

const COIN_SOURCE_BADGE: Record<string, { label: string; cls: string; description: string }> = {
  cg: { label: "Market", cls: "bg-orange-500/10 text-orange-400 border-orange-500/20", description: "Listed from OrahDEX spot markets; prices and statistics use verified live feeds when available." },
  le: { label: "Swap",   cls: "bg-green-500/10  text-green-400  border-green-500/20", description: "Listed because LetsExchange supports this coin; support does not guarantee complete live statistics." },
  ss: { label: "Bridge", cls: "bg-blue-500/10   text-blue-400   border-blue-500/20", description: "Listed because SimpleSwap supports this coin; support does not guarantee complete live statistics." },
};

const SORT_LABELS: Record<SortKey, string> = {
  rank:      "Rank",
  volume:    "24h Volume",
  marketcap: "Market Cap",
  trust:     "Trust Score",
  name:      "Name (A–Z)",
};

/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * VAMM Instant-Swap Panel — powered by Genesis Liquidity Engine
 * Embeds directly inside Market Hub whenever a user wants to trade a coin
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
interface VammQuote {
  price: number; priceAfter: number; priceImpactPct: number; fee: number;
  tokensOut?: number; usdtOut?: number;
}
interface VammResult {
  success: boolean; tradeId: string; side: "buy"|"sell";
  tokensReceived?: number; usdtSpent?: number; usdtReceived?: number; tokensSold?: number;
  fee: number; avgPrice: number; newPrice: number;
  trade: { id: string; time: number };
}

function fmtV(n: number): string {
  if (!isFinite(n)||isNaN(n)) return "—";
  if (n>=1_000_000) return `${(n/1_000_000).toFixed(2)}M`;
  if (n>=1_000) return `${(n/1_000).toFixed(2)}K`;
  if (n>=1) return n.toFixed(4);
  if (n>=0.001) return n.toFixed(6);
  return n.toPrecision(4);
}
function fmtUsdV(n: number): string {
  if (!isFinite(n)||isNaN(n)) return "$—";
  if (n>=1_000_000) return `$${(n/1_000_000).toFixed(2)}M`;
  if (n>=1_000) return `$${(n/1_000).toFixed(2)}K`;
  return `$${n.toFixed(2)}`;
}

function VammSwapPanel({ symbol, onClose }: { symbol: string; onClose?: () => void }) {
  const qc = useQueryClient();
  const [side, setSide] = useState<"buy"|"sell">("buy");
  const [amount, setAmount] = useState("");
  const [debounced, setDebounced] = useState("");
  const [receipt, setReceipt] = useState<VammResult|null>(null);
  const [copiedId, setCopiedId] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>|null>(null);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setDebounced(amount), 400);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [amount]);

  /* Check if symbol is supported by VAMM */
  const { data: markets } = useQuery<{ symbol: string }[]>({
    queryKey: ["genesis-markets"],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/genesis/markets`);
      if (!r.ok) throw new Error("failed");
      return r.json();
    },
    staleTime: 60_000,
  });
  const isSupported = !markets || markets.some(m => m.symbol === symbol);

  /* Quote */
  const { data: quote, isLoading: quoteLoading } = useQuery<VammQuote>({
    queryKey: ["vamm-quote", symbol, side, debounced],
    queryFn: async () => {
      if (!debounced || parseFloat(debounced) <= 0) throw new Error("no amount");
      const p = new URLSearchParams({ symbol, side });
      if (side === "buy") p.set("usdtAmount", debounced);
      else p.set("tokenAmount", debounced);
      const r = await fetch(`${BASE}/api/genesis/quote?${p}`);
      if (!r.ok) { const e = await r.json(); throw new Error(e.error); }
      return r.json();
    },
    enabled: !!debounced && parseFloat(debounced) > 0 && isSupported,
    retry: false,
  });

  /* Swap */
  const swap = useMutation<VammResult, Error>({
    mutationFn: async () => {
      const body: Record<string, unknown> = { symbol, side };
      if (side === "buy") body.usdtAmount = parseFloat(amount);
      else body.tokenAmount = parseFloat(amount);
      const r = await fetch(`${BASE}/api/genesis/swap`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!r.ok) { const e = await r.json(); throw new Error(e.error); }
      return r.json();
    },
    onSuccess: (data) => {
      setReceipt(data); setAmount(""); setDebounced("");
      qc.invalidateQueries({ queryKey: ["genesis-markets"] });
    },
  });

  /* ── Receipt view ── */
  if (receipt) {
    const isBuy = receipt.side === "buy";
    return (
      <div className="rounded-2xl border border-yellow-500/20 bg-yellow-500/5 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Receipt className="w-4 h-4 text-yellow-400" />
            <span className="text-sm font-bold text-white">Trade Receipt</span>
          </div>
          {onClose && (
            <button onClick={() => { setReceipt(null); onClose(); }} className="text-gray-500 hover:text-white">
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 bg-orange-500/10 border border-orange-500/20 rounded-xl px-3 py-2">
          <FlaskConical className="w-3.5 h-3.5 text-orange-400 flex-shrink-0" />
          <span className="text-[11px] text-orange-400">
            <strong>Simulated trade.</strong> No real {symbol} transferred. Virtual bonding curve only.
          </span>
        </div>
        <div className="text-center py-2">
          <div className={`text-2xl font-black mb-0.5 ${isBuy ? "text-green-400" : "text-blue-400"}`}>
            {isBuy ? `${fmtV(receipt.tokensReceived ?? 0)} ${symbol}` : fmtUsdV(receipt.usdtReceived ?? 0)}
          </div>
          <div className="text-xs text-gray-500">
            {isBuy ? `Spent ${fmtUsdV(receipt.usdtSpent ?? 0)} USDT (virtual)` : `Sold ${fmtV(receipt.tokensSold ?? 0)} ${symbol} (virtual)`}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs">
          {[
            { l: "Avg Price", v: fmtUsdV(receipt.avgPrice) },
            { l: "New Price", v: fmtUsdV(receipt.newPrice) },
            { l: "Fee (0.30%)", v: fmtUsdV(receipt.fee) },
            { l: "Type", v: "Virtual AMM" },
          ].map(r => (
            <div key={r.l} className="bg-white/[0.03] rounded-lg px-3 py-2">
              <div className="text-gray-500 text-[10px]">{r.l}</div>
              <div className="text-white font-medium">{r.v}</div>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-1.5 px-3 py-2 bg-white/[0.02] border border-white/5 rounded-xl">
          <span className="text-[10px] text-gray-500 flex-1 font-mono truncate">ID: {receipt.tradeId}</span>
          <button onClick={() => { navigator.clipboard?.writeText(receipt.tradeId).catch(() => {}); setCopiedId(true); setTimeout(() => setCopiedId(false), 1500); }}
            className="text-gray-500 hover:text-yellow-400 transition-colors flex-shrink-0">
            {copiedId ? <CheckCircle2 className="w-3.5 h-3.5 text-green-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
        </div>
        <button onClick={() => setReceipt(null)}
          className="w-full py-2.5 rounded-xl bg-white/5 text-gray-400 text-sm hover:bg-white/10 transition-colors">
          New Trade
        </button>
      </div>
    );
  }

  /* ── Swap form ── */
  return (
    <div className="rounded-2xl border border-yellow-500/20 bg-[#0e0e14] p-4 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <FlaskConical className="w-4 h-4 text-yellow-400" />
          <span className="text-sm font-bold text-white">VAMM Instant Swap</span>
          <span className="text-[9px] bg-yellow-500/20 text-yellow-400 border border-yellow-500/30 px-1.5 py-0.5 rounded-full font-semibold">VIRTUAL</span>
        </div>
        {onClose && (
          <button onClick={onClose} className="text-gray-500 hover:text-white"><X className="w-4 h-4" /></button>
        )}
      </div>

      {/* Not supported notice */}
      {markets && !isSupported && (
        <div className="flex items-center gap-2 bg-white/[0.03] border border-white/8 rounded-xl px-3 py-3 text-sm text-gray-400">
          <Info className="w-4 h-4 text-gray-500 flex-shrink-0" />
          {symbol} is not yet in the VAMM engine. Supported: BTC, ETH, SOL, BSV and 52 other major assets.
        </div>
      )}

      {isSupported && (
        <>
          {/* Notice */}
          <div className="flex items-center gap-1.5 text-[11px] text-orange-400">
            <FlaskConical className="w-3 h-3 flex-shrink-0" />
            <span>Simulated only — no real {symbol} changes hands. No wallet required.</span>
          </div>

          {/* Buy/Sell tabs */}
          <div className="flex rounded-xl bg-white/[0.03] border border-white/8 p-0.5">
            {(["buy", "sell"] as const).map(s => (
              <button key={s} onClick={() => { setSide(s); setAmount(""); }}
                className={`flex-1 py-2 rounded-lg text-xs font-bold transition-all ${
                  side === s ? s === "buy" ? "bg-green-500 text-white" : "bg-red-500 text-white" : "text-gray-400"
                }`}>
                {s === "buy" ? "Simulate Buy" : "Simulate Sell"}
              </button>
            ))}
          </div>

          {/* Amount input */}
          <div className="flex items-center bg-white/[0.03] border border-white/10 rounded-xl px-3 py-2.5 focus-within:border-yellow-500/40">
            <input value={amount} onChange={e => setAmount(e.target.value)}
              placeholder="0.00" type="number" min="0"
              className="flex-1 bg-transparent text-lg font-bold text-white outline-none placeholder-gray-700" />
            <span className="text-xs text-gray-500">{side === "buy" ? "USDT" : symbol}</span>
          </div>

          {/* Quick amounts for buy */}
          {side === "buy" && (
            <div className="flex gap-1.5">
              {[100, 500, 1000].map(v => (
                <button key={v} onClick={() => setAmount(String(v))}
                  className="flex-1 text-xs py-1.5 rounded-lg bg-white/[0.04] text-gray-400 hover:text-yellow-400 hover:bg-yellow-500/10 border border-white/5 transition-colors">
                  ${v}
                </button>
              ))}
            </div>
          )}

          {/* Quote */}
          {quoteLoading && debounced && (
            <div className="flex items-center gap-2 text-xs text-gray-500 animate-pulse">
              <RefreshCw className="w-3 h-3 animate-spin" /> Calculating…
            </div>
          )}
          {quote && !quoteLoading && (
            <div className="bg-white/[0.02] border border-white/5 rounded-xl px-3 py-2.5 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-gray-500">Receive (virtual)</span>
                <span className="font-bold text-white">
                  {side === "buy" ? `${fmtV(quote.tokensOut ?? 0)} ${symbol}` : fmtUsdV(quote.usdtOut ?? 0)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Price</span>
                <span className="text-white">{fmtUsdV(quote.price)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Impact</span>
                <span className={quote.priceImpactPct < 1 ? "text-green-400" : quote.priceImpactPct < 2 ? "text-yellow-400" : "text-red-400"}>
                  {quote.priceImpactPct.toFixed(3)}%
                </span>
              </div>
              <div className="flex justify-between text-gray-600">
                <span>Fee (0.30%)</span><span>{fmtUsdV(quote.fee)}</span>
              </div>
            </div>
          )}

          {/* Error */}
          {swap.isError && (
            <div className="flex items-center gap-2 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />{(swap.error as Error).message}
            </div>
          )}

          {/* Swap button */}
          <button onClick={() => swap.mutate()}
            disabled={!amount || parseFloat(amount) <= 0 || swap.isPending}
            className={`w-full py-3 rounded-xl font-bold text-sm transition-all ${
              !amount || parseFloat(amount) <= 0
                ? "bg-white/5 text-gray-600 cursor-not-allowed"
                : side === "buy" ? "bg-green-500 hover:bg-green-400 text-white" : "bg-red-500 hover:bg-red-400 text-white"
            }`}>
            {swap.isPending
              ? <span className="flex items-center justify-center gap-2"><RefreshCw className="w-3.5 h-3.5 animate-spin" />Simulating…</span>
              : `${side === "buy" ? "Simulate Buy" : "Simulate Sell"} ${symbol}`
            }
          </button>
        </>
      )}
    </div>
  );
}

/* ── VAMM Swap Overlay Modal (full-screen on mobile, centered on desktop) ── */
function VammSwapModal({ symbol, onClose }: { symbol: string; onClose: () => void }) {
  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="fixed inset-x-0 bottom-0 z-50 lg:inset-auto lg:top-1/2 lg:left-1/2 lg:-translate-x-1/2 lg:-translate-y-1/2 lg:w-[420px] max-h-[90vh] overflow-y-auto rounded-t-2xl lg:rounded-2xl bg-[#0e0e14] border border-white/10 shadow-2xl p-4">
        <VammSwapPanel symbol={symbol} onClose={onClose} />
      </div>
    </>
  );
}

export function DexHub() {
  useSEO({
    title: "Market Hub — All CEX & DEX Exchanges",
    description: "Explore aggregated CEX and DEX data across all chains on OrahDEX Market Hub. Track volumes, liquidity, and top tokens with sovereign on-chain data.",
    keywords: "DEX hub, crypto market data, cross-chain DEX, CEX exchanges, liquidity data, on-chain trading, OrahDEX, BSV settlement",
    url: "/dex",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "WebPage",
      "name": "OrahDEX Market Hub",
      "description": "Cross-chain DEX market data aggregator",
      "url": "https://orahdex.com/dex"
    }
  });

  const [, navigate] = useLocation();
  const online = useOnlineStatus();
  const { data: bsvChain } = useBsvChain();
  const { quoteCurrency } = useSettingsStore();
  const qSym = getCurrencySymbol(quoteCurrency);
  const [view, setView]         = useRememberedView<View>("dex.view", "exchanges", ["exchanges", "coins"]);
  const [search, setSearch]     = useState("");
  const [exType, setExType]     = useState<ExType>("all");
  const [sortBy, setSortBy]     = useRememberedView<SortKey>("dex.sort", "rank", ["rank", "volume", "marketcap", "trust", "name"]);
  const [exSortDir, setExSortDir] = useState<"asc" | "desc">("asc");

  /* ── Coin sort / search state ── */
  const [coinSearch, setCoinSearch]             = useState("");
  const [contractSearch, setContractSearch]     = useState("");
  const [debouncedContract, setDebouncedContract] = useState("");
  const [coinSort, setCoinSort]           = useState<CoinSort>("rank");
  const [coinSortDir, setCoinSortDir]     = useState<"asc"|"desc">("asc");
  const [coinPage, setCoinPage]           = useState(0);
  const [coinSource, setCoinSource]       = useState<CoinSource>("all");
  const [coinMarketOverrides, setCoinMarketOverrides] = useState<Record<string, CoinMarketData>>({});
  /* Infinite scroll — callback ref so it works with conditional rendering */
  const scrollObserver = useRef<IntersectionObserver | null>(null);
  const setSentinelRef = useCallback((node: HTMLDivElement | null) => {
    scrollObserver.current?.disconnect();
    scrollObserver.current = null;
    if (!node) return;
    scrollObserver.current = new IntersectionObserver(
      entries => { if (entries[0]?.isIntersecting) setCoinPage(p => p + 1); },
      { rootMargin: "300px" },
    );
    scrollObserver.current.observe(node);
  }, []);
  const [copiedAddr, setCopiedAddr]       = useState<string | null>(null);
  const [vammCoin, setVammCoin]           = useState<any | null>(null);
  const COIN_PAGE_SIZE = 50;

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ["exchanges-all"],
    enabled: !READ_ONLY_PREVIEW,
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/dex/exchanges`);
      if (!r.ok) throw new Error("Failed");
      return r.json();
    },
    staleTime: 5 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
  });

  const allExchanges: any[] = READ_ONLY_PREVIEW ? [] : data?.exchanges ?? [];

  /* ── All coins — merged from OrahDB, Swap Network, Bridge Coins ── */
  const { data: coinsRaw, isLoading: coinsLoading } = useQuery({
    queryKey: ["coins-all-sources"],
    enabled: !READ_ONLY_PREVIEW,
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/coins/all-sources`);
      if (!r.ok) throw new Error("Failed");
      return r.json();
    },
    staleTime: 2 * 60 * 1000,
    refetchInterval: 2 * 60 * 1000,
  });

  const allCoins: any[] = useMemo(() => {
    const rows: any[] = !READ_ONLY_PREVIEW && Array.isArray(coinsRaw) ? coinsRaw : [];
    return rows.map((coin) => {
      const overrideKey = `${String(coin.symbol ?? "").trim().toUpperCase()}:${String(coin.name ?? "").trim().toLowerCase()}`;
      const override = coinMarketOverrides[overrideKey];
      if (!override) return coin;
      const next = { ...coin };
      if (
        override.priceUsd !== null &&
        override.priceUsd > 0 &&
        (override.priceSource === "ticker" || !(Number(coin.price) > 0))
      ) {
        next.price = override.priceUsd;
        next.priceUsd = override.priceUsd;
      }
      if (override.marketCap != null && !(Number(coin.marketCap) > 0)) next.marketCap = override.marketCap;
      if (override.volume24h != null && !(Number(coin.volume24h) > 0)) next.volume24h = override.volume24h;
      if (override.high24h != null && !(Number(coin.high24h) > 0)) next.high24h = override.high24h;
      if (override.low24h != null && !(Number(coin.low24h) > 0)) next.low24h = override.low24h;
      if (override.change24h !== null) {
        next.change24h = override.change24h;
        next.changeSource = override.changeSource ?? "cg";
      }
      return next;
    });
  }, [coinsRaw, coinMarketOverrides]);
  const coinChanges = useMemo(() => buildCoinChangeMap(allCoins), [allCoins]);
  const coinSymbolCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const coin of allCoins) {
      const symbol = String(coin.symbol ?? "").trim().toUpperCase();
      if (symbol) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
    }
    return counts;
  }, [allCoins]);

  /* ── Contract address debounce + live lookup ── */
  const IS_CONTRACT_RE = /^0x[0-9a-fA-F]{38,42}$/;
  const isContractAddr = IS_CONTRACT_RE.test(contractSearch.trim());

  useEffect(() => {
    if (!isContractAddr) { setDebouncedContract(""); return; }
    const t = setTimeout(() => setDebouncedContract(contractSearch.trim().toLowerCase()), 600);
    return () => clearTimeout(t);
  }, [contractSearch, isContractAddr]);

  const { data: contractResult, isFetching: contractFetching } = useQuery<any>({
    queryKey: ["by-contract", debouncedContract],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/coins/by-contract?address=${debouncedContract}`);
      if (!r.ok) throw new Error("lookup failed");
      return r.json();
    },
    enabled: IS_CONTRACT_RE.test(debouncedContract),
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  /* Look up Zora contract for a given symbol */
  const zoraContractFor = (symbol: string) =>
    ZORA_COINS.find(z => z.symbol.toLowerCase() === symbol.toLowerCase())?.contract ?? null;

  const filteredCoins = useMemo(() => {
    let rows = allCoins;
    // Source filter
    if (coinSource !== "all") {
      rows = rows.filter(c => {
        const on: string[] = c.availableOn ?? [c.source];
        return on.includes(coinSource);
      });
    }
    if (coinSearch) {
      const q = coinSearch.toLowerCase();
      rows = rows.filter(m =>
        m.symbol.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q)
      );
    }
    if (contractSearch.trim().length > 5) {
      const q = contractSearch.trim().toLowerCase();
      // If the live lookup resolved a symbol, filter to that coin
      if (contractResult?.found) {
        const resolvedSym = contractResult.symbol.toLowerCase();
        rows = rows.filter(m => m.symbol.toLowerCase() === resolvedSym);
      } else {
        // Fallback: try local KNOWN_CONTRACTS (partial match for shorter addresses)
        const matchedSymbols = new Set(
          Object.entries(KNOWN_CONTRACTS)
            .filter(([, v]) => v.contract.toLowerCase().includes(q))
            .map(([sym]) => sym.toLowerCase())
        );
        if (matchedSymbols.size > 0) {
          rows = rows.filter(m => matchedSymbols.has(m.symbol.toLowerCase()));
        }
        // full EVM address still fetching → keep full list while spinner shows
      }
    }
    return [...rows].sort((a, b) => {
      if (coinSort === "chg") {
        const aChange = getCoinPercentChange(a, coinChanges);
        const bChange = getCoinPercentChange(b, coinChanges);
        if (aChange === null && bChange !== null) return 1;
        if (bChange === null && aChange !== null) return -1;
        const changeDelta = (aChange ?? 0) - (bChange ?? 0);
        return coinSortDir === "asc" ? changeDelta : -changeDelta;
      }
      let v = 0;
      if (coinSort === "rank")  v = (a.rank ?? a.market_cap_rank ?? 9999) - (b.rank ?? b.market_cap_rank ?? 9999);
      if (coinSort === "base")  v = a.name.localeCompare(b.name);
      if (coinSort === "price") v = a.price - b.price;
      if (coinSort === "vol")   v = a.volume24h - b.volume24h;
      return coinSortDir === "asc" ? v : -v;
    });
  }, [allCoins, coinSource, coinSearch, contractSearch, contractResult, coinSort, coinSortDir]);

  const pagedCoins = filteredCoins.slice(0, (coinPage + 1) * COIN_PAGE_SIZE);

  /* ── Selected coin detail ── */
  const [selectedCoin, setSelectedCoin] = useState<any | null>(null);
  const rememberCoinMarketData = useCallback((symbol: string, name: string, data: CoinMarketData) => {
    const normalized = symbol.trim().toUpperCase();
    const normalizedName = name.trim().toLowerCase();
    const overrideKey = `${normalized}:${normalizedName}`;
    setCoinMarketOverrides((current) => {
      const previous = current[overrideKey] ?? {
        priceUsd: null, change24h: null, marketCap: null, volume24h: null, high24h: null, low24h: null,
      };
      const next = {
        priceUsd: data.priceUsd ?? previous.priceUsd,
        change24h: data.change24h ?? previous.change24h,
        marketCap: data.marketCap ?? previous.marketCap,
        volume24h: data.volume24h ?? previous.volume24h,
        high24h: data.high24h ?? previous.high24h,
        low24h: data.low24h ?? previous.low24h,
        priceSource: data.priceSource ?? previous.priceSource,
        changeSource: data.changeSource ?? previous.changeSource,
      };
      return next.priceUsd === previous.priceUsd &&
        next.change24h === previous.change24h &&
        next.marketCap === previous.marketCap &&
        next.volume24h === previous.volume24h &&
        next.high24h === previous.high24h &&
        next.low24h === previous.low24h &&
        next.priceSource === previous.priceSource &&
        next.changeSource === previous.changeSource
        ? current
        : { ...current, [overrideKey]: next };
    });
    setSelectedCoin((current: any) => current &&
      String(current.symbol ?? "").toUpperCase() === normalized &&
      String(current.name ?? "").trim().toLowerCase() === normalizedName &&
      (data.priceSource === "ticker" || !(Number(current.price) > 0) || data.change24h !== null ||
        data.marketCap != null || data.volume24h != null || data.high24h != null || data.low24h != null)
        ? {
            ...current,
            ...(data.priceUsd === null || (Number(current.price) > 0 && data.priceSource !== "ticker")
              ? {}
              : { price: data.priceUsd, priceUsd: data.priceUsd }),
            ...(data.change24h === null ? {} : {
              change24h: data.change24h,
              changeSource: data.changeSource ?? "cg",
            }),
            ...(data.marketCap == null || Number(current.marketCap) > 0 ? {} : { marketCap: data.marketCap }),
            ...(data.volume24h == null || Number(current.volume24h) > 0 ? {} : { volume24h: data.volume24h }),
            ...(data.high24h == null || Number(current.high24h) > 0 ? {} : { high24h: data.high24h }),
            ...(data.low24h == null || Number(current.low24h) > 0 ? {} : { low24h: data.low24h }),
            ...(data.priceSource == null || current.priceSource ? {} : { priceSource: data.priceSource }),
          }
        : current);
  }, []);
  const [coinDetailTab, setCoinDetailTab] = useState<"overview"|"markets"|"trade">("overview");
  const [coinDetailInterval, setCoinDetailInterval] = useState("1d");
  useEffect(() => { if (selectedCoin) setCoinDetailTab("overview"); }, [selectedCoin?.id]);

  /* Live ticker for the selected coin — enriches missing high24h / low24h / volume24h
     when the coin record comes from LE/SS (no DB market data on those rows). */
  const { data: selectedTicker } = useQuery({
    queryKey: ["coin-ticker", selectedCoin?.symbol],
    queryFn: async () => {
      const sym = encodeURIComponent(`${selectedCoin!.symbol}/USDT`);
      const r = await fetch(`${BASE}/api/markets/${sym}/ticker`);
      if (!r.ok) return null;
      return r.json();
    },
    enabled: !READ_ONLY_PREVIEW && !!selectedCoin,
    staleTime: 20_000,
    refetchInterval: 30_000,
  });

  /* Enriched stat values — fall back to live ticker when coin row has no data */
  const enrichedHigh24h  = (selectedCoin?.high24h   ?? 0) > 0 ? selectedCoin!.high24h   : (selectedTicker?.high24h   ?? 0);
  const enrichedLow24h   = (selectedCoin?.low24h    ?? 0) > 0 ? selectedCoin!.low24h    : (selectedTicker?.low24h    ?? 0);
  const enrichedVol24h   = (selectedCoin?.volume24h ?? 0) > 0 ? selectedCoin!.volume24h : (selectedTicker?.volume24h ?? 0);
  const enrichedSrcLabel = selectedCoin?.priceSource
    ? ({
        ticker: "OrahDEX ticker",
        cg: "CoinGecko",
        le: "LetsExchange",
        dexpaprika: "DexPaprika",
        dexscreener: "DexScreener",
        freecryptoapi: "FreeCryptoAPI",
      } as const)[selectedCoin.priceSource as NonNullable<CoinMarketData["priceSource"]>] ?? "Unavailable"
    : selectedCoin?.source === "le" || selectedCoin?.source === "ss" ? "Swap catalog only" : "Unavailable";

  /* Intercept browser back button so it closes the sheet instead of navigating away */
  const popHandledRef = useRef(false);
  useEffect(() => {
    if (!selectedCoin) return;
    popHandledRef.current = false;
    window.history.pushState({ coinDetailOpen: true }, "");
    const handlePop = () => {
      popHandledRef.current = true;
      setSelectedCoin(null);
    };
    window.addEventListener("popstate", handlePop);
    return () => {
      window.removeEventListener("popstate", handlePop);
      if (!popHandledRef.current && window.history.state?.coinDetailOpen) {
        window.history.back();
      }
    };
  }, [selectedCoin?.id]);

  const { data: coinDetail, isLoading: detailLoading } = useQuery({
    queryKey: ["coin-detail", selectedCoin?.symbol],
    enabled: !READ_ONLY_PREVIEW && !!selectedCoin?.symbol,
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/coins/${encodeURIComponent(selectedCoin!.symbol)}/detail`);
      if (!r.ok) return null;
      const d = await r.json();
      return d?.error ? null : d;
    },
  });

  const { data: tickersData, isLoading: tickersLoading } = useQuery({
    queryKey: ["coin-tickers", selectedCoin?.id],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/coins/${encodeURIComponent(selectedCoin!.id)}/tickers`);
      if (!r.ok) throw new Error("Failed");
      return r.json();
    },
    enabled: !READ_ONLY_PREVIEW && !!selectedCoin,
    staleTime: 5 * 60 * 1000,
  });

  function toggleCoinSort(k: CoinSort) {
    if (coinSort === k) setCoinSortDir(d => d === "asc" ? "desc" : "asc");
    else { setCoinSort(k); setCoinSortDir(k === "rank" || k === "base" ? "asc" : "desc"); }
    setCoinPage(0);
  }

  function fmtPrice(p: number) {
    if (!p) return "—";
    const c = convertFromUsd(p, quoteCurrency);
    if (c >= 10000) return c.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (c >= 1)     return c.toFixed(2);
    if (c >= 0.01)  return c.toFixed(4);
    if (c >= 0.0001) return c.toFixed(6);
    return c.toFixed(8);
  }

  function fmtVol(v: number) {
    if (!v) return "—";
    if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
    return v.toFixed(2);
  }

  function toggleExSort(key: SortKey) {
    if (sortBy === key) {
      setExSortDir(d => d === "asc" ? "desc" : "asc");
    } else {
      setSortBy(key);
      // Rank sorts asc by default (1 = best); all others sort desc (highest = best)
      setExSortDir(key === "rank" || key === "name" ? "asc" : "desc");
    }
  }

  const sortFn = (a: any, b: any) => {
    let v = 0;
    if (sortBy === "rank")      v = (a.rank ?? 9999) - (b.rank ?? 9999);
    if (sortBy === "volume")    v = a.tradeVolume24hUsd - b.tradeVolume24hUsd;
    if (sortBy === "marketcap") v = a.marketCap - b.marketCap;
    if (sortBy === "trust")     v = a.trustScore - b.trustScore;
    if (sortBy === "name")      v = a.name.localeCompare(b.name);
    return exSortDir === "desc" ? -v : v;
  };

  const filtered = useMemo(() => {
    let rows = allExchanges;
    // Filter by type first
    if (exType !== "all") {
      rows = rows.filter(e => e.type === exType);
    }
    // Then filter by search
    if (search) {
      const q = search.toLowerCase();
      rows = rows.filter(e =>
        e.name.toLowerCase().includes(q) ||
        (e.chain ?? "").toLowerCase().includes(q) ||
        (e.country ?? "").toLowerCase().includes(q)
      );
    }
    return [...rows].sort(sortFn);
  }, [allExchanges, exType, search, sortBy]);

  const btcPrice: number = data?.btcPrice ?? 0;

  // Stats that react to the selected tab — computed from type-filtered exchanges (no search)
  const typeFiltered: any[] = useMemo(() => {
    if (!allExchanges.length) return [];
    if (exType === "all") return allExchanges;
    return allExchanges.filter(e => e.type === exType);
  }, [allExchanges, exType]);

  const statVolumeBtc   = typeFiltered.reduce((s, e) => s + (e.tradeVolume24hBtc ?? 0), 0);
  const statVolumeUsd   = typeFiltered.reduce((s, e) => s + (e.tradeVolume24hUsd ?? 0), 0);
  const statCount       = typeFiltered.length;
  const statDexCount    = typeFiltered.filter(e => e.type === "dex").length;
  const statCexCount    = typeFiltered.filter(e => e.type === "cex").length;

  // Market cap: use global API totals — more accurate than per-exchange sum
  const apiDefiMc  = data?.defiMarketCap ?? 0;
  const apiCefiMc  = data?.cefiMarketCap ?? 0;
  const statMarketCap = exType === "dex" ? apiDefiMc : exType === "cex" ? apiCefiMc : (apiDefiMc + apiCefiMc);
  const statDefiMc    = exType === "cex" ? 0 : apiDefiMc;
  const statCefiMc    = exType === "dex" ? 0 : apiCefiMc;

  const TAB_STYLE = (active: boolean, type?: ExType) => cn(
    "px-4 py-2 rounded-xl text-sm font-semibold border transition-all",
    active
      ? type === "dex"
        ? "bg-violet-500/15 border-violet-500/40 text-violet-400"
        : type === "cex"
        ? "bg-blue-500/15 border-blue-500/40 text-blue-400"
        : "bg-primary/15 border-primary/40 text-primary"
      : "bg-card border-border text-muted-foreground hover:text-foreground"
  );

  return (
    <div className="p-4 lg:p-10 max-w-[1500px] mx-auto w-full">

      {/* ── Hero ── */}
      <div className="mb-8">
        <div className="flex items-center gap-3 mb-3">
          <BrandLogo textSize="text-4xl lg:text-5xl" tooltip={false} />
          <div className="h-8 w-px bg-border" />
          <div>
            <div className="text-[11px] text-primary font-bold uppercase tracking-widest leading-tight">Market Hub</div>
            <div className="text-xs text-muted-foreground leading-tight">Trade Means DEX</div>
          </div>
        </div>
        <h1 className="text-2xl lg:text-4xl font-bold tracking-tight mb-2">
          All Exchanges — CEX &amp; DEX
        </h1>
        <p className="text-muted-foreground text-sm lg:text-base max-w-3xl">
          {READ_ONLY_PREVIEW
            ? "Explore the complete OrahDEX market hub layout. Exchange rankings and token catalogs require the separate production data engine and are not included in this read-only preview."
            : "Every centralised and decentralised exchange ranked by volume &amp; market cap — sovereign data from the OrahDEX price engine. Trade any pair with on-chain BSV settlement."}
        </p>
      </div>

      {READ_ONLY_PREVIEW && (
        <div className="mb-6 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
          The verified Kraken spot catalog is available on Markets. This page’s exchange rankings, token catalog, and BSV network feed are not available in the preview.
        </div>
      )}

      {/* ── L1 / L2 / L3 Architecture strip ── */}
      <div className="grid grid-cols-3 gap-3 mb-6">
        {[
          {
            layer: "L1", title: "Base Security", icon: Shield,
            color: "text-green-400", border: "border-green-500/20",
            bg: "from-green-500/5 to-transparent",
            items: ["BTC · BSV · ETH · SOL", "Final settlement anchor", "HTLC scripts & bridges"],
          },
          {
            layer: "L2", title: "Scaling Layer", icon: Zap,
            color: "text-sky-400", border: "border-sky-500/20",
            bg: "from-sky-500/5 to-transparent",
            items: ["Arbitrum · Optimism · Base", "Cheap AMM execution", "Rollup-secured trades"],
          },
          {
            layer: "L3", title: "OrahDEX Router", icon: Link2,
            color: "text-primary", border: "border-primary/20",
            bg: "from-primary/5 to-transparent",
            items: ["Smart cross-chain routing", "BSV settlement fabric", "Fee & rewards system"],
          },
        ].map(({ layer, title, icon: Icon, color, border, bg, items }) => (
          <div key={layer} className={cn(
            "rounded-2xl border bg-gradient-to-br p-4",
            border, bg
          )}>
            <div className="flex items-center gap-2 mb-3">
              <div className={cn("w-7 h-7 rounded-lg bg-background/60 flex items-center justify-center", color)}>
                <Icon className="w-3.5 h-3.5" />
              </div>
              <div>
                <div className={cn("text-[10px] font-black uppercase tracking-wider", color)}>{layer}</div>
                <div className="text-xs font-semibold text-foreground">{title}</div>
              </div>
            </div>
            <ul className="space-y-1.5">
              {items.map(item => (
                <li key={item} className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                  <span className={cn("w-1 h-1 rounded-full shrink-0 bg-current", color)} />
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {/* ── BSV On-Chain Network Stats strip ── */}
      <div className="rounded-2xl border border-green-500/20 bg-gradient-to-r from-green-500/5 to-transparent mb-6 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <span className={cn("w-2 h-2 rounded-full", bsvChain?.online ? "bg-green-400 animate-pulse" : "bg-zinc-500")} />
            <span className="text-xs font-bold text-green-400 uppercase tracking-wider">BSV Mainnet</span>
            <span className="text-[10px] text-muted-foreground">
              {READ_ONLY_PREVIEW ? "· live BSV statistics unavailable in preview" : "· Settlement Layer · WhatsOnChain live data"}
            </span>
          </div>
          {bsvChain?.explorerUrl && (
            <a href={bsvChain.explorerUrl} target="_blank" rel="noopener noreferrer"
              className="flex items-center gap-1 text-[10px] text-primary hover:underline">
              View block <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-3">
          {[
            { icon: Layers,   label: "Block Height",  value: bsvChain?.blockHeight ? `#${bsvChain.blockHeight.toLocaleString()}` : "—", color: "text-green-400" },
            { icon: Cpu,      label: "Hashrate",      value: fmtHashrate(bsvChain?.hashrateEHs ?? 0),                                 color: "text-sky-400"   },
            { icon: Gauge,    label: "Difficulty",    value: fmtDifficulty(bsvChain?.difficulty ?? 0),                                color: "text-yellow-400"},
            { icon: Zap,      label: "Fee Rate",      value: READ_ONLY_PREVIEW || bsvChain?.feeRateSatPerByte == null ? "—" : `${bsvChain.feeRateSatPerByte} sat/B`, color: "text-orange-400"},
            { icon: Waves,    label: "Mempool",       value: READ_ONLY_PREVIEW || bsvChain?.mempoolBytes == null ? "—" : fmtMempoolMb(bsvChain.mempoolBytes), color: "text-violet-400"},
            { icon: Activity, label: "Mempool TXs",   value: bsvChain?.mempoolTxCount ? bsvChain.mempoolTxCount.toLocaleString() : "—", color: "text-blue-400"},
          ].map(({ icon: Icon, label, value, color }) => (
            <div key={label} className="text-center">
              <Icon className={cn("w-4 h-4 mx-auto mb-1", color)} />
              <div className={cn("text-sm font-bold font-mono", color)}>{value}</div>
              <div className="text-[10px] text-muted-foreground mt-0.5">{label}</div>
            </div>
          ))}
        </div>
        {bsvChain?.medianTime ? (
          <div className="mt-2 pt-2 border-t border-border/30 text-[10px] text-muted-foreground flex flex-wrap gap-4">
            <span>Median block: <span className="text-foreground">{fmtBlockAge(bsvChain.medianTime)}</span></span>
            <span>Avg block time: <span className="text-foreground">~10 min</span></span>
            {bsvChain.bsvUsd > 0 && <span>BSV/USD: <span className="text-green-400 font-bold">${bsvChain.bsvUsd.toFixed(2)}</span></span>}
            <span>Best block hash: <a href={bsvChain.explorerUrl} target="_blank" rel="noopener noreferrer" className="text-primary font-mono hover:underline">{bsvChain.bestBlockHash.slice(0, 12)}…</a></span>
          </div>
        ) : null}
      </div>

      {/* ── Main view tabs ── */}
      <div className="flex items-center gap-2 mb-6">
        <button
          onClick={() => setView("exchanges")}
          className={cn("px-5 py-2 rounded-xl text-sm font-semibold border transition-all",
            view === "exchanges"
              ? "bg-primary/15 border-primary/40 text-primary"
              : "bg-card border-border text-muted-foreground hover:text-foreground"
          )}
        >
          Exchanges
        </button>
        <button
          onClick={() => { setView("coins"); setCoinPage(0); }}
          className={cn("px-5 py-2 rounded-xl text-sm font-semibold border transition-all flex items-center gap-2",
            view === "coins"
              ? "bg-primary/15 border-primary/40 text-primary"
              : "bg-card border-border text-muted-foreground hover:text-foreground"
          )}
        >
          All Coins
          {allCoins.length > 0 && (
            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-primary/20 text-primary">
              {allCoins.length.toLocaleString()}+
            </span>
          )}
        </button>
      </div>

      {/* ── Liquidity Pools Banner ── */}
      <div
        onClick={() => navigate("/liquidity")}
        className="cursor-pointer mb-6 rounded-2xl border border-primary/30 bg-gradient-to-r from-primary/10 via-primary/5 to-green-500/10 p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 hover:border-primary/60 transition-colors"
      >
        {/* Top / left: icon + text */}
        <div className="flex items-start gap-4">
          <div className="w-11 h-11 rounded-2xl bg-primary/15 flex items-center justify-center shrink-0 mt-0.5">
            <Droplets size={22} className="text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <span className="font-bold text-base leading-tight">Liquidity Pools</span>
              <span className="whitespace-nowrap text-[10px] px-2 py-0.5 bg-yellow-500/15 text-yellow-300 rounded-full font-bold">REWARDS NOT ACTIVE</span>
            </div>
            <p className="text-sm text-muted-foreground leading-snug">Liquidity routes are separate from order-book trading. OrahDEX AMM is configured on Sepolia testnet; LP farming and fee-rebate programs are not active.</p>
          </div>
        </div>

        {/* Bottom / right: stats + button */}
        <div className="flex items-center gap-4 sm:gap-5 sm:shrink-0">
          <div className="hidden lg:flex gap-6">
            {[["Sepolia", "OrahDEX AMM"], ["Not active", "LP rewards"], ["Not linked", "Order book"]].map(([v, l]) => (
              <div key={l} className="text-center">
                <div className="font-bold text-base">{v}</div>
                <div className="text-xs text-muted-foreground">{l}</div>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-primary text-primary-foreground font-bold text-sm hover:bg-primary/90 transition-colors sm:ml-auto whitespace-nowrap">
            <Zap size={14} /> Provide Liquidity
          </div>
        </div>
      </div>

      {/* ── Stats ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
        <div className="bg-gradient-to-br from-card to-secondary p-4 lg:p-5 rounded-2xl border border-border shadow-lg">
          <div className="flex items-center gap-2 text-muted-foreground text-xs mb-2">
            <TrendingUp className="w-4 h-4 text-green-500" />
            {exType === "cex" ? "CEX" : exType === "dex" ? "DEX" : "Total"} Volume 24h
          </div>
          {READ_ONLY_PREVIEW ? <div className="text-sm text-muted-foreground">Not available</div> : isLoading ? <div className="h-8 w-32 bg-muted animate-pulse rounded" /> : (
            <>
              <div className="text-xl lg:text-2xl font-mono font-bold">{fmtUsd(statVolumeUsd)}</div>
              <div className="text-xs text-muted-foreground mt-1">{fmtBtc(statVolumeBtc)}</div>
            </>
          )}
        </div>

        <div className="bg-gradient-to-br from-card to-secondary p-4 lg:p-5 rounded-2xl border border-border shadow-lg">
          <div className="flex items-center gap-2 text-muted-foreground text-xs mb-2">
            <Coins className="w-4 h-4 text-violet-400" />
            {exType === "cex" ? "CEX" : exType === "dex" ? "DEX" : "Combined"} Market Cap
          </div>
          {READ_ONLY_PREVIEW ? <div className="text-sm text-muted-foreground">Not available</div> : isLoading ? <div className="h-8 w-28 bg-muted animate-pulse rounded" /> : (
            <>
              <div className="text-xl lg:text-2xl font-mono font-bold">{fmtUsd(statMarketCap)}</div>
              <div className="text-xs text-muted-foreground mt-1 flex gap-2">
                {exType !== "dex"  && <span className="text-blue-400">CEX {fmtUsd(statCefiMc)}</span>}
                {exType !== "cex"  && <span className="text-violet-400">DEX {fmtUsd(statDefiMc)}</span>}
              </div>
            </>
          )}
        </div>

        <div className="bg-gradient-to-br from-card to-secondary p-4 lg:p-5 rounded-2xl border border-border shadow-lg">
          <div className="flex items-center gap-2 text-muted-foreground text-xs mb-2">
            <Globe className="w-4 h-4 text-blue-400" />
            {exType === "cex" ? "CEX" : exType === "dex" ? "DEX" : "Exchanges"} Tracked
          </div>
          {READ_ONLY_PREVIEW ? <div className="text-sm text-muted-foreground">Not available</div> : isLoading ? <div className="h-8 w-16 bg-muted animate-pulse rounded" /> : (
            <>
              <div className="text-xl lg:text-2xl font-mono font-bold">{statCount}</div>
              <div className="text-xs text-muted-foreground mt-1 flex gap-3">
                {exType !== "dex"  && <span className="text-blue-400">{statCexCount} CEX</span>}
                {exType !== "cex"  && <span className="text-violet-400">{statDexCount} DEX</span>}
              </div>
            </>
          )}
        </div>

        <div className="bg-gradient-to-br from-card to-secondary p-4 lg:p-5 rounded-2xl border border-border shadow-lg">
          <div className="flex items-center gap-2 text-muted-foreground text-xs mb-2">
            <ShieldCheck className="w-4 h-4 text-green-400" />
            BTC Price (live)
          </div>
          {READ_ONLY_PREVIEW ? <div className="text-sm text-muted-foreground">Not available</div> : isLoading ? <div className="h-8 w-24 bg-muted animate-pulse rounded" /> : (
            <>
              <div className="text-xl lg:text-2xl font-mono font-bold">${btcPrice.toLocaleString()}</div>
              <div className="text-xs text-muted-foreground mt-1">via sovereign engine</div>
            </>
          )}
        </div>
      </div>

      {/* ══════════════ ALL COINS VIEW ══════════════ */}
      {view === "coins" && (
        <div>
          {/* Source filter + Search */}
          <div className="flex flex-wrap items-center gap-3 mb-4">
            {/* Source tabs */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {(["all", "cg", "le", "ss"] as CoinSource[]).map(src => {
                const m = SOURCE_META[src];
                const isActive = coinSource === src;
                const count = src === "all"
                  ? allCoins.length
                  : allCoins.filter(c => (c.availableOn ?? [c.source]).includes(src)).length;
                return (
                  <button
                    key={src}
                    onClick={() => { setCoinSource(src); setCoinPage(0); }}
                    className={cn(
                      "px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all flex items-center gap-1.5",
                      isActive ? m.activeCls : cn("bg-card", m.cls)
                    )}
                  >
                    {m.label}
                    {count > 0 && (
                      <span className={cn(
                        "text-[9px] font-bold px-1 py-0.5 rounded-full",
                        isActive ? "bg-white/15" : "bg-muted/60"
                      )}>
                        {count.toLocaleString()}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="h-5 w-px bg-border hidden sm:block" />

            {/* Search */}
            <div className="relative flex-1 min-w-[160px] max-w-xs">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <input
                type="text"
                placeholder="Name or symbol…"
                value={coinSearch}
                onChange={e => { setCoinSearch(e.target.value); setCoinPage(0); }}
                className="w-full bg-card border border-border rounded-xl pl-9 pr-4 py-2 text-sm focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all"
              />
            </div>
            <div className="flex-1 min-w-[180px] max-w-sm">
              <div className="relative">
                {contractFetching
                  ? <RefreshCw className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-primary animate-spin" />
                  : contractResult?.found
                    ? <CheckCircle2 className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-green-400" />
                    : isContractAddr && contractResult && !contractResult.found
                      ? <AlertTriangle className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-amber-400" />
                      : <Link2 className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                }
                <input
                  type="text"
                  placeholder="Paste contract address 0x…"
                  value={contractSearch}
                  onChange={e => { setContractSearch(e.target.value); setCoinSearch(""); setCoinPage(0); }}
                  className={cn(
                    "w-full bg-card border rounded-xl pl-9 pr-8 py-2 text-sm font-mono focus:outline-none transition-all",
                    contractResult?.found
                      ? "border-green-500/50 focus:border-green-500 focus:ring-1 focus:ring-green-500/30"
                      : isContractAddr && contractResult && !contractResult.found
                        ? "border-amber-500/50 focus:border-amber-500 focus:ring-1 focus:ring-amber-500/30"
                        : "border-border focus:border-primary focus:ring-1 focus:ring-primary"
                  )}
                />
                {contractSearch && (
                  <button
                    onClick={() => { setContractSearch(""); setDebouncedContract(""); setCoinPage(0); }}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Resolved token card */}
              {contractResult?.found && (() => {
                const cr = contractResult;
                const listed = allCoins.find(c => c.symbol.toLowerCase() === cr.symbol.toLowerCase());
                const dsLink = `https://dexscreener.com/search?q=${cr.address}`;
                return (
                  <div
                    className={cn(
                      "mt-2 rounded-xl border p-3 flex items-center gap-3 cursor-pointer transition-colors",
                      listed
                        ? "border-primary/30 bg-primary/5 hover:bg-primary/10"
                        : "border-border bg-card hover:bg-secondary/60"
                    )}
                    onClick={() => {
                      if (listed) { setSelectedCoin(listed); setCoinDetailTab("overview"); }
                      else window.open(dsLink, "_blank", "noopener");
                    }}
                  >
                    {cr.imageUrl
                      ? <img src={cr.imageUrl} alt={cr.symbol} className="w-8 h-8 rounded-full object-cover shrink-0" onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
                      : <div className="w-8 h-8 rounded-full bg-secondary flex items-center justify-center shrink-0 text-xs font-bold">{cr.symbol.slice(0, 2)}</div>
                    }
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold leading-none">{cr.symbol} <span className="font-normal text-muted-foreground text-xs">· {cr.chain}</span></p>
                      <p className="text-[11px] text-muted-foreground mt-0.5 truncate">{cr.name}</p>
                      {cr.price != null && (
                        <p className="text-[11px] text-green-400 mt-0.5 font-mono">${cr.price < 0.0001 ? cr.price.toExponential(2) : cr.price.toLocaleString(undefined, { maximumFractionDigits: 6 })}</p>
                      )}
                    </div>
                    <div className="shrink-0 text-right">
                      {listed
                        ? <span className="text-[10px] text-primary font-semibold uppercase tracking-wider">Listed ↗</span>
                        : <span className="text-[10px] text-muted-foreground font-semibold uppercase tracking-wider flex items-center gap-1">DexScreener <ExternalLink className="w-3 h-3" /></span>
                      }
                      {cr.poolCount > 1 && <p className="text-[10px] text-muted-foreground mt-0.5">{cr.poolCount} pools</p>}
                    </div>
                  </div>
                );
              })()}

              {/* Not found hint */}
              {isContractAddr && contractResult && !contractResult.found && !contractFetching && (
                <p className="mt-1 text-[11px] text-amber-400/80 px-1">Token not found on any supported chain</p>
              )}
              {isContractAddr && !contractResult && !contractFetching && (
                <p className="mt-1 text-[11px] text-muted-foreground px-1">Searching across all EVM chains…</p>
              )}
            </div>
            <span className="text-xs text-muted-foreground">
              {coinsLoading ? "Loading…" : `${filteredCoins.length.toLocaleString()} coins · tap a row to see exchanges`}
            </span>
          </div>
        <p className="text-[11px] text-muted-foreground -mt-2 mb-3">
          Listings: <span className="text-orange-400">Market</span> = OrahDEX spot catalog,{" "}
          <span className="text-green-400">Swap</span> = LetsExchange,{" "}
          <span className="text-blue-400">Bridge</span> = SimpleSwap. Prices and statistics appear only when a live source provides them.
        </p>

          {/* Table */}
          <div className="bg-card border border-border rounded-2xl shadow-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-border bg-secondary/50 text-muted-foreground text-xs uppercase tracking-wider">
                    <th className="px-3 py-3 font-medium w-10 cursor-pointer hover:text-foreground select-none" onClick={() => toggleCoinSort("rank")}>
                      # {coinSort === "rank" ? (coinSortDir === "asc" ? <ChevronUp className="inline w-3 h-3" /> : <ChevronDown className="inline w-3 h-3" />) : ""}
                    </th>
                    <th className="px-3 py-3 font-medium cursor-pointer hover:text-foreground select-none" onClick={() => toggleCoinSort("base")}>
                      Coin {coinSort === "base" ? (coinSortDir === "asc" ? <ChevronUp className="inline w-3 h-3" /> : <ChevronDown className="inline w-3 h-3" />) : ""}
                    </th>
                    <th className="px-3 py-3 font-medium text-right cursor-pointer hover:text-foreground select-none" onClick={() => toggleCoinSort("price")}>
                      Price ({quoteCurrency}) {coinSort === "price" ? (coinSortDir === "asc" ? <ChevronUp className="inline w-3 h-3" /> : <ChevronDown className="inline w-3 h-3" />) : ""}
                    </th>
                    <th className="px-3 py-3 font-medium text-right cursor-pointer hover:text-foreground select-none" onClick={() => toggleCoinSort("chg")}>
                      24h% {coinSort === "chg" ? (coinSortDir === "asc" ? <ChevronUp className="inline w-3 h-3" /> : <ChevronDown className="inline w-3 h-3" />) : ""}
                    </th>
                    <th className="px-3 py-3 font-medium text-right cursor-pointer hover:text-foreground select-none hidden md:table-cell" onClick={() => toggleCoinSort("vol")}>
                      Volume 24h {coinSort === "vol" ? (coinSortDir === "asc" ? <ChevronUp className="inline w-3 h-3" /> : <ChevronDown className="inline w-3 h-3" />) : ""}
                    </th>
                    <th className="px-3 py-3 font-medium text-right hidden lg:table-cell">Mkt Cap</th>
                    <th className="px-3 py-3 font-medium text-center">Trade / View</th>
                  </tr>
                </thead>
                <tbody>
                  {coinsLoading && Array.from({ length: 20 }).map((_, i) => (
                    <tr key={i} className="border-b border-border/50">
                      {[1,2,3,4,5,6,7].map(j => (
                        <td key={j} className="px-3 py-3">
                          <div className="h-4 bg-muted animate-pulse rounded" />
                        </td>
                      ))}
                    </tr>
                  ))}

                  {!coinsLoading && pagedCoins.map((coin, idx) => {
                    const change = getCoinPercentChange(coin, coinChanges);
                    return (
                      <tr
                        key={coin.id}
                        className="border-b border-border/40 hover:bg-primary/5 transition-colors cursor-pointer group"
                        onClick={() => setSelectedCoin(coin)}
                      >
                        <td className="px-3 py-2.5 text-muted-foreground text-xs font-mono">{idx + 1}</td>

                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-2.5">
                            {coin.image
                              ? <img src={coin.image} alt={coin.symbol} className="w-7 h-7 rounded-full shrink-0 bg-secondary" onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
                              : <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center text-[10px] font-bold text-primary shrink-0">{coin.symbol[0]}</div>
                            }
                            <div>
                              <div className="flex items-center gap-1.5">
                                <p className="text-sm font-bold text-foreground leading-tight">{coin.name}</p>
                                {coin.source && COIN_SOURCE_BADGE[coin.source] && (
                                  <span
                                    title={COIN_SOURCE_BADGE[coin.source].description}
                                    className={cn("text-[9px] px-1 py-0.5 rounded border font-bold leading-none shrink-0", COIN_SOURCE_BADGE[coin.source].cls)}
                                  >
                                    {COIN_SOURCE_BADGE[coin.source].label}
                                  </span>
                                )}
                              </div>
                              <p className="text-[10px] text-muted-foreground font-semibold">{coin.symbol}</p>
                            </div>
                          </div>
                        </td>

                        <CoinPriceValue
                          symbol={coin.symbol}
                          name={coin.name}
                          priceSource={coin.priceSource}
                          allowFreeCryptoFallback={coinSymbolCounts.get(String(coin.symbol).trim().toUpperCase()) === 1}
                          price={coin.price}
                          changeMissing={change === null}
                          currencySymbol={qSym}
                          formatPrice={fmtPrice}
                          onResolved={rememberCoinMarketData}
                        />

                        <td className="px-3 py-2.5 text-right">
                          <MarketChangeValue
                            symbol={`${coin.symbol}/USDT`}
                            fallbackChange={change}
                            variant="badge"
                          />
                        </td>

                        <td className="px-3 py-2.5 text-right text-sm text-muted-foreground tabular-nums font-mono hidden md:table-cell">
                          {qSym}{fmtVol(coin.volume24h)}
                        </td>

                        <td className="px-3 py-2.5 text-right text-sm text-muted-foreground tabular-nums font-mono hidden lg:table-cell">
                          {qSym}{fmtVol(coin.marketCap)}
                        </td>

                        <td className="px-3 py-2.5 text-center">
                          <div className="flex items-center justify-center gap-1.5">
                            <button
                              onClick={e => { e.stopPropagation(); setVammCoin(coin); }}
                              title="VAMM Instant Swap — trade instantly via virtual bonding curve"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-500/10 hover:bg-yellow-500/20 text-yellow-400 border border-yellow-500/20 transition-colors"
                            >
                              <Zap className="w-3 h-3" /> VAMM
                            </button>
                            <button
                              onClick={e => { e.stopPropagation(); setSelectedCoin(coin); }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg bg-primary/10 hover:bg-primary/25 text-primary border border-primary/20 transition-colors group-hover:border-primary/40"
                            >
                              View <ArrowUpRight className="w-3 h-3" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}

                  {!coinsLoading && filteredCoins.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-12 text-center text-muted-foreground">
                        No coins found for "{coinSearch}"
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Footer: count + infinite-scroll sentinel */}
            {!coinsLoading && filteredCoins.length > 0 && (
              <div className="px-4 py-3 border-t border-border bg-secondary/20 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
                <span>Showing {pagedCoins.length} of {filteredCoins.length} coins</span>
                {pagedCoins.length < filteredCoins.length && (
                  <span className="text-muted-foreground/60 text-[11px]">Scroll to load more…</span>
                )}
              </div>
            )}
            {/* Sentinel — observed by IntersectionObserver to trigger next page */}
            {!coinsLoading && pagedCoins.length < filteredCoins.length && (
              <div ref={setSentinelRef} className="h-10" aria-hidden="true" />
            )}
          </div>

          {/* ── Coin detail sheet ── */}
          {selectedCoin && (
            <>
              <div className="fixed inset-0 z-40 bg-black/70 backdrop-blur-sm" onClick={() => setSelectedCoin(null)} />
              <div className="fixed inset-x-0 bottom-0 z-50 h-[93vh] flex flex-col bg-background rounded-t-2xl border-t border-border shadow-2xl overflow-hidden lg:inset-auto lg:top-1/2 lg:left-1/2 lg:-translate-x-1/2 lg:-translate-y-1/2 lg:w-[680px] lg:h-[86vh] lg:rounded-2xl lg:border">

                {/* ── Drag handle ── */}
                <div className="flex justify-center pt-2.5 pb-1 shrink-0">
                  <div className="w-10 h-1 rounded-full bg-muted-foreground/30" />
                </div>

                {/* ── Header ── */}
                <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border shrink-0">
                  <button onClick={() => setSelectedCoin(null)} className="p-2 rounded-xl bg-secondary border border-border active:opacity-60 shrink-0" aria-label="Back">
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                  {(coinDetail?.image ?? selectedCoin.image)
                    ? <img src={coinDetail?.image ?? selectedCoin.image!} alt={selectedCoin.symbol} className="w-9 h-9 rounded-full shrink-0 border border-border" />
                    : detailLoading
                      ? <div className="w-9 h-9 rounded-full bg-secondary border border-border animate-pulse shrink-0" />
                      : <div className="w-9 h-9 rounded-full bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0 text-sm font-black text-primary">{selectedCoin.symbol[0]}</div>
                  }
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold text-sm leading-tight truncate">{selectedCoin.name}</span>
                      <span className="text-[10px] font-mono bg-secondary border border-border px-1.5 py-0.5 rounded text-muted-foreground shrink-0">{selectedCoin.symbol}</span>
                      {selectedCoin.rank && <span className="text-[10px] text-muted-foreground shrink-0">#{selectedCoin.rank}</span>}
                    </div>
                    <div className="flex items-baseline gap-2 mt-0.5">
                      <span className="text-base font-bold font-mono tabular-nums">{qSym}{fmtPrice(selectedCoin.price)}</span>
                      <span className={cn("text-xs font-semibold", getCoinPercentChange(selectedCoin, coinChanges) === null ? "text-muted-foreground" : getCoinPercentChange(selectedCoin, coinChanges)! >= 0 ? "text-green-400" : "text-red-400")}>
                        {getCoinPercentChange(selectedCoin, coinChanges) === null
                          ? "24h change unavailable"
                          : `${getCoinPercentChange(selectedCoin, coinChanges)! >= 0 ? "▲ +" : "▼ "}${Math.abs(getCoinPercentChange(selectedCoin, coinChanges)!).toFixed(2)}%`}
                      </span>
                    </div>
                  </div>
                  <button onClick={() => setSelectedCoin(null)} className="p-2 rounded-xl bg-secondary border border-border active:opacity-60 shrink-0" aria-label="Close">
                    <X className="w-5 h-5" />
                  </button>
                </div>

                {/* ── Stats grid ── */}
                <div className="grid grid-cols-3 divide-x divide-border border-b border-border shrink-0">
                  {[
                    { label: "Mkt Cap",     val: selectedCoin.marketCap > 0 ? `${qSym}${fmtVol(selectedCoin.marketCap)}` : "—" },
                    { label: "24h Vol",     val: enrichedVol24h  > 0 ? `${qSym}${fmtVol(enrichedVol24h)}`    : "—" },
                    { label: "24h High",    val: enrichedHigh24h > 0 ? `${qSym}${fmtPrice(enrichedHigh24h)}` : "—" },
                    { label: "24h Low",     val: enrichedLow24h  > 0 ? `${qSym}${fmtPrice(enrichedLow24h)}`  : "—" },
                    { label: "Circulating", val: selectedCoin.circulatingSupply > 0 ? fmtVol(selectedCoin.circulatingSupply) : "—" },
                    { label: "Total Supply",val: (selectedCoin as any).totalSupply > 0 ? fmtVol((selectedCoin as any).totalSupply) : "∞" },
                    { label: "Rank",        val: selectedCoin.rank ? `#${selectedCoin.rank}` : "—" },
                    { label: "Source",      val: enrichedSrcLabel },
                    { label: "Price",       val: selectedCoin.price > 0 ? `${qSym}${fmtPrice(selectedCoin.price)}` : "—" },
                  ].map((s, i) => (
                    <div key={i} className={cn("px-3 py-2 bg-card", i >= 3 && "border-t border-border")}>
                      <p className="text-[10px] text-muted-foreground uppercase tracking-wider mb-0.5">{s.label}</p>
                      <p className="text-xs font-semibold tabular-nums font-mono truncate">{s.val}</p>
                    </div>
                  ))}
                </div>

                {/* ── Tab bar ── */}
                <div className="flex border-b border-border shrink-0 bg-card">
                  {(["overview", "markets", "trade"] as const).map(tab => (
                    <button
                      key={tab}
                      onClick={() => setCoinDetailTab(tab)}
                      className={cn(
                        "flex-1 py-2.5 text-sm font-semibold transition-colors capitalize",
                        coinDetailTab === tab
                          ? "text-primary border-b-2 border-primary bg-background"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {tab === "markets"
                        ? `Markets${!tickersLoading && tickersData ? ` · ${tickersData.tickers?.length ?? 0}` : ""}`
                        : tab.charAt(0).toUpperCase() + tab.slice(1)}
                    </button>
                  ))}
                </div>

                {/* ── Tab content ── */}
                <div className="flex-1 overflow-y-auto overscroll-contain">

                  {/* OVERVIEW */}
                  {coinDetailTab === "overview" && (
                    <div className="p-4 space-y-4">

                      {/* Price chart */}
                      {/* Timeframe selector */}
                      <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
                        {([
                          { id: "1h",  label: "1H"  },
                          { id: "4h",  label: "4H"  },
                          { id: "1d",  label: "1D"  },
                          { id: "3d",  label: "3D"  },
                          { id: "1w",  label: "1W"  },
                          { id: "1M",  label: "1M"  },
                          { id: "1Y",  label: "1Y"  },
                          { id: "All", label: "All" },
                        ] as const).map(tf => (
                          <button
                            key={tf.id}
                            onClick={() => setCoinDetailInterval(tf.id)}
                            className={cn(
                              "shrink-0 px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                              coinDetailInterval === tf.id
                                ? "bg-green-500/20 text-green-400 border border-green-500/40"
                                : "text-muted-foreground hover:text-foreground bg-secondary/40 hover:bg-secondary/80"
                            )}
                          >
                            {tf.label}
                          </button>
                        ))}
                      </div>
                      <div className="rounded-xl overflow-hidden border border-border bg-secondary/20" style={{ height: 260 }}>
                        <Suspense fallback={<div className="w-full h-full flex items-center justify-center text-muted-foreground text-xs">Loading chart…</div>}>
                          <Chart
                            key={selectedCoin.symbol}
                            symbol={`${selectedCoin.symbol}/USDT`}
                            interval={coinDetailInterval}
                            onIntervalChange={setCoinDetailInterval}
                            hideIntervalBar
                          />
                        </Suspense>
                      </div>

                      {/* 24h range bar */}
                      {enrichedHigh24h > 0 && enrichedLow24h > 0 && (
                        <div className="space-y-1.5">
                          <div className="flex justify-between text-[11px] text-muted-foreground">
                            <span>24h Low  {qSym}{fmtPrice(enrichedLow24h)}</span>
                            <span>24h High  {qSym}{fmtPrice(enrichedHigh24h)}</span>
                          </div>
                          <div className="h-1.5 bg-secondary rounded-full overflow-hidden">
                            <div
                              className="h-full bg-gradient-to-r from-red-500 via-yellow-400 to-green-500 rounded-full"
                              style={{ width: `${Math.min(100, Math.max(2, ((selectedCoin.price - enrichedLow24h) / Math.max(enrichedHigh24h - enrichedLow24h, 0.0001)) * 100))}%` }}
                            />
                          </div>
                        </div>
                      )}

                      {/* Contract address */}
                      {(() => {
                        const entry = KNOWN_CONTRACTS[selectedCoin.symbol.toUpperCase()];
                        if (!entry) return null;
                        return (
                          <div className="rounded-xl border border-border bg-card p-3 flex items-center gap-3">
                            <div className="shrink-0">
                              <span className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-400 border border-blue-500/20">{entry.chain}</span>
                            </div>
                            <p className="text-[11px] font-mono text-muted-foreground truncate flex-1">{entry.contract}</p>
                            <button
                              onClick={async () => {
                                await navigator.clipboard.writeText(entry.contract).catch(() => {});
                                setCopiedAddr(entry.contract);
                                setTimeout(() => setCopiedAddr(null), 2000);
                              }}
                              className="shrink-0 flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300 transition-colors"
                            >
                              {copiedAddr === entry.contract ? <Check size={12} /> : <Copy size={12} />}
                              {copiedAddr === entry.contract ? "Copied!" : "Copy"}
                            </button>
                          </div>
                        );
                      })()}

                      {/* Coin detail from CoinGecko API */}
                      {detailLoading && (
                        <div className="space-y-2">
                          <div className="h-3 rounded bg-muted animate-pulse w-3/4" />
                          <div className="h-3 rounded bg-muted animate-pulse w-full" />
                          <div className="h-3 rounded bg-muted animate-pulse w-5/6" />
                        </div>
                      )}
                      {coinDetail && !detailLoading && (
                        <div className="space-y-3">
                          {/* Description */}
                          {coinDetail.description && (
                            <div className="rounded-xl border border-border bg-card p-3">
                              <p className="text-[11px] text-muted-foreground uppercase tracking-wider font-semibold mb-1.5">About</p>
                              <p className="text-xs text-foreground/80 leading-relaxed line-clamp-4">{coinDetail.description}</p>
                            </div>
                          )}

                          {/* ATH / ATL */}
                          {(coinDetail.ath || coinDetail.atl) && (
                            <div className="rounded-xl border border-border bg-card p-3 grid grid-cols-2 gap-3">
                              {coinDetail.ath && (
                                <div>
                                  <p className="text-[10px] text-muted-foreground uppercase tracking-wider mb-0.5">All-Time High</p>
                                  <p className="text-sm font-bold text-green-400">{qSym}{fmtPrice(coinDetail.ath)}</p>
                                  {coinDetail.athDate && (
                                    <p className="text-[10px] text-muted-foreground">{new Date(coinDetail.athDate).toLocaleDateString()}</p>
                                  )}
                                </div>
                              )}
                              {coinDetail.atl && (
                                <div>
                                  <p className="text-[10px] text-muted-foreground uppercase tracking-wider mb-0.5">All-Time Low</p>
                                  <p className="text-sm font-bold text-red-400">{qSym}{fmtPrice(coinDetail.atl)}</p>
                                  {coinDetail.atlDate && (
                                    <p className="text-[10px] text-muted-foreground">{new Date(coinDetail.atlDate).toLocaleDateString()}</p>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          {/* Categories */}
                          {coinDetail.categories?.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {coinDetail.categories.map((cat: string) => (
                                <span key={cat} className="text-[10px] px-2 py-0.5 rounded-full bg-secondary border border-border text-muted-foreground font-medium">{cat}</span>
                              ))}
                            </div>
                          )}

                          {/* Social / official links */}
                          {(coinDetail.homepage || coinDetail.twitter || coinDetail.reddit || coinDetail.github) && (
                            <div>
                              <p className="text-[11px] text-muted-foreground uppercase tracking-wider font-semibold mb-2">Links</p>
                              <div className="flex flex-wrap gap-2">
                                {coinDetail.homepage && (
                                  <button type="button" onClick={() => window.open(coinDetail.homepage, "_blank", "noopener,noreferrer")}
                                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary border border-border text-xs font-medium active:opacity-70">
                                    <Globe size={12} className="text-blue-400" /> Website
                                  </button>
                                )}
                                {coinDetail.twitter && (
                                  <button type="button" onClick={() => window.open(coinDetail.twitter, "_blank", "noopener,noreferrer")}
                                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary border border-border text-xs font-medium active:opacity-70">
                                    <svg viewBox="0 0 24 24" className="w-3 h-3 fill-sky-400 shrink-0"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-4.714-6.231-5.401 6.231H2.748l7.73-8.835L1.254 2.25H8.08l4.253 5.622 5.911-5.622Zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
                                    Twitter
                                  </button>
                                )}
                                {coinDetail.reddit && (
                                  <button type="button" onClick={() => window.open(coinDetail.reddit, "_blank", "noopener,noreferrer")}
                                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary border border-border text-xs font-medium active:opacity-70">
                                    <svg viewBox="0 0 24 24" className="w-3 h-3 fill-orange-400 shrink-0"><path d="M12 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0zm5.01 4.744c.688 0 1.25.561 1.25 1.249a1.25 1.25 0 0 1-2.498.056l-2.597-.547-.8 3.747c1.824.07 3.48.632 4.674 1.488.308-.309.73-.491 1.207-.491.968 0 1.754.786 1.754 1.754 0 .716-.435 1.333-1.01 1.614a3.111 3.111 0 0 1 .042.52c0 2.694-3.13 4.87-7.004 4.87-3.874 0-7.004-2.176-7.004-4.87 0-.183.015-.366.043-.534A1.748 1.748 0 0 1 4.028 12c0-.968.786-1.754 1.754-1.754.463 0 .898.196 1.207.49 1.207-.883 2.878-1.43 4.744-1.487l.885-4.182a.342.342 0 0 1 .14-.197.35.35 0 0 1 .238-.042l2.906.617a1.214 1.214 0 0 1 1.108-.701zM9.25 12C8.561 12 8 12.562 8 13.25c0 .687.561 1.248 1.25 1.248.687 0 1.248-.561 1.248-1.249 0-.688-.561-1.249-1.249-1.249zm5.5 0c-.687 0-1.248.561-1.248 1.25 0 .687.561 1.248 1.249 1.248.688 0 1.249-.561 1.249-1.249 0-.687-.562-1.249-1.25-1.249zm-5.466 3.99a.327.327 0 0 0-.231.094.33.33 0 0 0 0 .463c.842.842 2.484.913 2.961.913.477 0 2.105-.056 2.961-.913a.361.361 0 0 0 .029-.463.33.33 0 0 0-.464 0c-.547.533-1.684.73-2.512.73-.828 0-1.979-.196-2.512-.73a.326.326 0 0 0-.232-.095z"/></svg>
                                    Reddit
                                  </button>
                                )}
                                {coinDetail.github && (
                                  <button type="button" onClick={() => window.open(coinDetail.github, "_blank", "noopener,noreferrer")}
                                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary border border-border text-xs font-medium active:opacity-70">
                                    <svg viewBox="0 0 24 24" className="w-3 h-3 fill-foreground shrink-0"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>
                                    GitHub
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* MARKETS */}
                  {coinDetailTab === "markets" && (() => {
                    const all: any[]  = (tickersData?.tickers ?? []).filter((t: any) => !t.isAnomaly && !t.isStale);
                    const cex   = all.filter((t: any) => !t.swapOnly);
                    const swaps = all.filter((t: any) => t.swapOnly);
                    return (
                      <div className="divide-y divide-border/40">
                        <div className="px-4 py-2 bg-secondary/30">
                          <p className="text-xs text-muted-foreground">
                            {tickersLoading ? "Loading markets…"
                              : cex.length > 0 ? `${cex.length} market${cex.length !== 1 ? "s" : ""} · ${selectedCoin.symbol}`
                              : swaps.length > 0 ? `Available on ${swaps.length} swap service${swaps.length !== 1 ? "s" : ""}`
                              : `No markets found for ${selectedCoin.symbol}`}
                          </p>
                        </div>

                        {tickersLoading && Array.from({ length: 4 }).map((_, i) => (
                          <div key={i} className="flex items-center gap-3 px-4 py-3">
                            <div className="w-8 h-8 rounded-full bg-muted animate-pulse shrink-0" />
                            <div className="flex-1 space-y-1.5">
                              <div className="h-3.5 bg-muted animate-pulse rounded w-32" />
                              <div className="h-3 bg-muted animate-pulse rounded w-20" />
                            </div>
                            <div className="h-4 bg-muted animate-pulse rounded w-20" />
                          </div>
                        ))}

                        {/* Order-book markets */}
                        {!tickersLoading && cex.map((t: any, i: number) => {
                          const tsColor = t.trustScore === "green" ? "bg-green-500" : t.trustScore === "yellow" ? "bg-yellow-400" : "bg-red-400";
                          return (
                            <a key={i} href={t.tradeUrl ?? "#"} target="_blank" rel="noopener noreferrer"
                              className="flex items-center gap-3 px-4 py-3 hover:bg-secondary/40 transition-colors"
                            >
                              {t.exchangeLogo
                                ? <img src={t.exchangeLogo} alt={t.exchangeName} className="w-8 h-8 rounded-full shrink-0 bg-secondary" onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
                                : <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center text-[11px] font-bold text-primary shrink-0">{t.exchangeName?.[0] ?? "?"}</div>
                              }
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <p className="text-sm font-semibold truncate">{t.exchangeName}</p>
                                  {t.trustScore && <span className={cn("w-2 h-2 rounded-full shrink-0", tsColor)} />}
                                </div>
                                <p className="text-xs text-muted-foreground">{t.base}/{t.target}</p>
                              </div>
                              <div className="text-right shrink-0">
                                <p className="text-sm font-mono font-semibold tabular-nums">{qSym}{fmtPrice(t.convertedLast || t.price)}</p>
                                <p className="text-[10px] text-muted-foreground tabular-nums">{qSym}{fmtVol(t.convertedVol)} vol</p>
                              </div>
                              <ExternalLink className="w-3.5 h-3.5 text-muted-foreground/50 shrink-0 ml-1" />
                            </a>
                          );
                        })}

                        {/* Swap services */}
                        {!tickersLoading && swaps.length > 0 && (
                          <>
                            {cex.length > 0 && (
                              <div className="px-4 py-1.5 bg-secondary/20">
                                <p className="text-[10px] text-muted-foreground uppercase tracking-wider font-semibold">Swap Services</p>
                              </div>
                            )}
                            {swaps.map((t: any, i: number) => (
                              <button key={i}
                                onClick={() => { setSelectedCoin(null); navigate("/swap"); }}
                                className="flex items-center gap-3 px-4 py-3 hover:bg-secondary/40 transition-colors w-full text-left"
                              >
                                <div className="w-8 h-8 rounded-full bg-green-500/10 border border-green-500/20 flex items-center justify-center shrink-0 text-[22px]">
                                  <OrahO online={true} />
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <p className="text-sm font-semibold truncate">{t.exchangeName}</p>
                                    <span className="text-[9px] font-bold uppercase tracking-wider px-1 py-0.5 rounded bg-violet-500/15 text-violet-400 border border-violet-500/20 shrink-0">SWAP</span>
                                  </div>
                                  <p className="text-xs text-muted-foreground">Instant swap · any pair</p>
                                </div>
                                <div className="text-right shrink-0">
                                  {t.price > 0
                                    ? <p className="text-sm font-mono font-semibold tabular-nums">{qSym}{fmtPrice(t.price)}</p>
                                    : <p className="text-xs text-muted-foreground">Market rate</p>
                                  }
                                </div>
                                <ArrowLeftRight className="w-3.5 h-3.5 text-primary/50 shrink-0 ml-1" />
                              </button>
                            ))}
                          </>
                        )}

                        {!tickersLoading && all.length === 0 && (
                          <div className="flex flex-col items-center justify-center h-40 gap-2 text-muted-foreground">
                            <Globe className="w-8 h-8 opacity-30" />
                            <p className="text-sm">No markets found</p>
                            <p className="text-xs opacity-60">Use the Trade tab to trade on OrahDEX</p>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* TRADE */}
                  {coinDetailTab === "trade" && (
                    <div className="p-4 space-y-3">
                      {/* Spot trading */}
                      <button
                        onClick={() => { setSelectedCoin(null); navigate(`/trade/${selectedCoin.symbol}-USDT`); }}
                        className="w-full rounded-2xl border border-primary/30 bg-primary/5 p-5 flex items-center gap-4 active:bg-primary/10 transition-colors text-left"
                      >
                        <div className="w-12 h-12 rounded-xl bg-primary/15 flex items-center justify-center shrink-0">
                          <BarChart2 className="w-6 h-6 text-primary" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-bold text-base">{selectedCoin.symbol}/USDT</p>
                          <p className="text-sm text-muted-foreground mt-0.5">Spot · Order Book · Limit &amp; Market orders</p>
                        </div>
                        <ArrowUpRight className="w-5 h-5 text-primary shrink-0" />
                      </button>

                      {/* Futures */}
                      <button
                        onClick={() => { setSelectedCoin(null); navigate(`/futures/${selectedCoin.symbol}-USDT`); }}
                        className="w-full rounded-2xl border border-border bg-card p-5 flex items-center gap-4 active:bg-secondary/60 transition-colors text-left"
                      >
                        <div className="w-12 h-12 rounded-xl bg-secondary flex items-center justify-center shrink-0">
                          <Zap className="w-6 h-6 text-yellow-400" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-bold text-base">{selectedCoin.symbol}/USDT Perp</p>
                          <p className="text-sm text-muted-foreground mt-0.5">Futures · Up to 100× leverage</p>
                        </div>
                        <ArrowUpRight className="w-5 h-5 text-muted-foreground shrink-0" />
                      </button>

                      {/* Current price snapshot */}
                      <div className="rounded-2xl border border-border bg-card p-4 grid grid-cols-2 gap-3">
                        <div>
                          <p className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">Current Price</p>
                          <p className="text-lg font-bold tabular-nums font-mono">{qSym}{fmtPrice(selectedCoin.price)}</p>
                        </div>
                        <div>
                          <p className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">24h Change</p>
                          <p className={cn("text-lg font-bold", getCoinPercentChange(selectedCoin, coinChanges) === null ? "text-muted-foreground" : getCoinPercentChange(selectedCoin, coinChanges)! >= 0 ? "text-green-400" : "text-red-400")}>
                            {getCoinPercentChange(selectedCoin, coinChanges) === null
                              ? "—"
                              : `${getCoinPercentChange(selectedCoin, coinChanges)! >= 0 ? "+" : ""}${getCoinPercentChange(selectedCoin, coinChanges)!.toFixed(2)}%`}
                          </p>
                        </div>
                        {enrichedVol24h > 0 && (
                          <div>
                            <p className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">24h Volume</p>
                            <p className="text-sm font-semibold tabular-nums">{qSym}{fmtVol(enrichedVol24h)}</p>
                          </div>
                        )}
                        {selectedCoin.marketCap > 0 && (
                          <div>
                            <p className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">Market Cap</p>
                            <p className="text-sm font-semibold tabular-nums">{qSym}{fmtVol(selectedCoin.marketCap)}</p>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                </div>

                {/* ── Footer CTA ── */}
                <div className="shrink-0 border-t border-border px-4 py-3 bg-card">
                  <button
                    onClick={() => { navigate(`/trade/${selectedCoin.symbol}-USDT`); setSelectedCoin(null); }}
                    className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-primary text-primary-foreground font-bold text-sm hover:bg-primary/90 transition-colors"
                  >
                    <Zap className="w-4 h-4" /> Trade {selectedCoin.symbol}/USDT on <OrahInline className="text-sm" />
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* ══════════════ EXCHANGES VIEW ══════════════ */}
      {view === "exchanges" && <>

      {/* ── Controls ── */}
      <div className="flex flex-wrap items-center gap-3 mb-5">
        {/* Type tabs */}
        <div className="flex items-center gap-2">
          {(["all", "cex", "dex"] as ExType[]).map(t => (
            <button key={t} onClick={() => setExType(t)} className={TAB_STYLE(exType === t, t)}>
              {t === "all" ? "All" : t.toUpperCase()}
            </button>
          ))}
        </div>

        {/* Divider */}
        <div className="h-6 w-px bg-border hidden sm:block" />

        {/* Search */}
        <div className="relative flex-1 min-w-[180px] max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <input
            type="text"
            placeholder="Search exchange, chain, country..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full bg-card border border-border rounded-xl pl-9 pr-4 py-2 text-sm focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all"
          />
        </div>

        {/* Refresh */}
        <button
          onClick={() => refetch()}
          className="flex items-center gap-2 px-4 py-2 bg-card border border-border rounded-xl text-sm text-muted-foreground hover:text-foreground hover:border-primary/40 transition-all"
        >
          <RefreshCw className={cn("w-4 h-4", isFetching && "animate-spin")} />
          Refresh
        </button>

        <span className="text-xs text-muted-foreground hidden xl:block ml-auto">
          Sovereign price engine · refreshes every 5 min
        </span>
      </div>

      {/* ── Table ── */}
      <div className="bg-card border border-border rounded-2xl shadow-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-border bg-secondary/50 text-muted-foreground text-xs uppercase tracking-wider select-none">
                {/* # Rank column */}
                <th
                  className="px-4 py-3 font-medium w-12 cursor-pointer hover:text-foreground transition-colors"
                  onClick={() => toggleExSort("rank")}
                >
                  <span className="flex items-center gap-1">
                    #
                    {sortBy === "rank"
                      ? exSortDir === "asc" ? <ChevronUp className="w-3 h-3 shrink-0" /> : <ChevronDown className="w-3 h-3 shrink-0" />
                      : <ArrowUpDown className="w-3 h-3 shrink-0 opacity-40" />}
                  </span>
                </th>
                {/* Exchange — sortable by name */}
                <th
                  className="px-4 py-3 font-medium cursor-pointer hover:text-foreground transition-colors"
                  onClick={() => toggleExSort("name")}
                >
                  <span className="flex items-center gap-1">
                    Exchange
                    {sortBy === "name"
                      ? exSortDir === "desc" ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronUp className="w-3 h-3 shrink-0" />
                      : <ArrowUpDown className="w-3 h-3 shrink-0 opacity-40" />}
                  </span>
                </th>
                {/* Type / Chain — not sortable */}
                <th className="px-4 py-3 font-medium">Type / Chain</th>
                {/* 24h Volume */}
                <th
                  className="px-4 py-3 font-medium text-right cursor-pointer hover:text-foreground transition-colors"
                  onClick={() => toggleExSort("volume")}
                >
                  <span className="flex items-center justify-end gap-1">
                    {sortBy === "volume"
                      ? exSortDir === "desc" ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronUp className="w-3 h-3 shrink-0" />
                      : <ArrowUpDown className="w-3 h-3 shrink-0 opacity-40" />}
                    24h Volume
                  </span>
                </th>
                {/* Market Cap */}
                <th
                  className="px-4 py-3 font-medium text-right cursor-pointer hover:text-foreground transition-colors"
                  onClick={() => toggleExSort("marketcap")}
                >
                  <span className="flex items-center justify-end gap-1">
                    {sortBy === "marketcap"
                      ? exSortDir === "desc" ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronUp className="w-3 h-3 shrink-0" />
                      : <ArrowUpDown className="w-3 h-3 shrink-0 opacity-40" />}
                    Market Cap
                  </span>
                </th>
                {/* Trust Score */}
                <th
                  className="px-4 py-3 font-medium cursor-pointer hover:text-foreground transition-colors"
                  onClick={() => toggleExSort("trust")}
                >
                  <span className="flex items-center gap-1">
                    Trust Score
                    {sortBy === "trust"
                      ? exSortDir === "desc" ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronUp className="w-3 h-3 shrink-0" />
                      : <ArrowUpDown className="w-3 h-3 shrink-0 opacity-40" />}
                  </span>
                </th>
                <th className="px-4 py-3 font-medium text-right">Trade</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && Array.from({ length: 14 }).map((_, i) => (
                <tr key={i} className="border-b border-border/50">
                  {Array.from({ length: 7 }).map((_, j) => (
                    <td key={j} className="px-4 py-3">
                      <div className="h-4 bg-muted animate-pulse rounded w-full" />
                    </td>
                  ))}
                </tr>
              ))}

              {!isLoading && filtered.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-12 text-center text-muted-foreground">
                    {READ_ONLY_PREVIEW ? "Exchange rankings are unavailable in this preview." : "No exchanges found matching your filters."}
                  </td>
                </tr>
              )}

              {!isLoading && filtered.map((ex, idx) => {
                return (
                <Fragment key={ex.id}>
                <tr
                  className={cn(
                    "border-b border-border/50 transition-colors group",
                    ex.type === "dex"
                      ? "hover:bg-violet-500/5"
                      : "hover:bg-blue-500/5"
                  )}
                >
                  <td className="px-4 py-3 text-muted-foreground text-sm font-mono">{ex.rank ?? idx + 1}</td>

                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      {ex.id === "orahdex" ? (
                        /* OrahDEX brand O logo */
                        <span className="inline-flex items-center justify-center shrink-0" style={{ width: 28, height: 28, fontSize: 28 }}>
                          <OrahO online={online} />
                        </span>
                      ) : ex.image ? (
                        <ExLogo src={ex.image} name={ex.name} type={ex.type} />
                      ) : (
                        <div className={cn(
                          "w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0",
                          ex.type === "dex" ? "bg-violet-500/20 text-violet-300" : "bg-blue-500/20 text-blue-300"
                        )}>
                          {ex.name?.[0] ?? "?"}
                        </div>
                      )}
                      <div>
                        <p className="text-sm font-semibold text-foreground leading-tight">{ex.name}</p>
                        {ex.yearEstablished && (
                          <p className="text-[10px] text-muted-foreground">Est. {ex.yearEstablished}</p>
                        )}
                      </div>
                      {ex.url && (
                        <a href={ex.url} target="_blank" rel="noopener noreferrer"
                          className="opacity-0 group-hover:opacity-100 transition-opacity">
                          <ExternalLink className="w-3.5 h-3.5 text-muted-foreground hover:text-primary" />
                        </a>
                      )}
                    </div>
                  </td>

                  <td className="px-4 py-3">
                    {ex.type === "dex" && ex.chain
                      ? <ChainBadge chain={ex.chain} />
                      : <CexBadge />
                    }
                  </td>

                  <td className="px-4 py-3 text-right font-mono text-sm font-semibold">
                    {ex.tradeVolume24hUsd >= 1000 ? fmtUsd(ex.tradeVolume24hUsd) : ex.tradeVolume24hUsd > 0 ? "$" + ex.tradeVolume24hUsd.toFixed(0) : "—"}
                  </td>

                  <td className="px-4 py-3 text-right font-mono text-sm">
                    {ex.marketCap > 0
                      ? <span className={ex.type === "dex" ? "text-violet-400 font-semibold" : "text-blue-400 font-semibold"}>{fmtUsd(ex.marketCap)}</span>
                      : <span className="text-muted-foreground text-xs">—</span>}
                  </td>

                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <TrustDots score={ex.trustScore} />
                      <span className={cn("text-xs font-bold", trustColor(ex.trustScore))}>
                        {ex.trustScore || "—"}
                      </span>
                    </div>
                  </td>

                  <td className="px-4 py-3 text-right">
                    <a
                      href={ex.url ?? "#"}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={cn(
                        "inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-all",
                        ex.type === "dex"
                          ? "bg-violet-500/10 hover:bg-violet-500/20 text-violet-400 border-violet-500/20"
                          : "bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border-blue-500/20"
                      )}
                    >
                      Visit <ArrowUpRight className="w-3 h-3" />
                    </a>
                  </td>
                </tr>
                </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {!isLoading && filtered.length > 0 && (
          <div className="px-4 py-3 border-t border-border bg-secondary/20 text-xs text-muted-foreground flex flex-wrap items-center justify-between gap-2">
            <span>
              Showing {filtered.length} of {statCount} exchanges
              {exType !== "all" && ` · ${exType.toUpperCase()} only`}
              {` · sorted by ${SORT_LABELS[sortBy]} (${exSortDir === "desc" ? "high → low" : "low → high"})`}
            </span>
          </div>
        )}
      </div>

      {/* close exchanges fragment */}
      </>}

      {/* VAMM Overlay Modal — triggered by ⚡ VAMM button on coin rows */}
      {vammCoin && (
        <VammSwapModal symbol={vammCoin.symbol} onClose={() => setVammCoin(null)} />
      )}

    </div>
  );
}
