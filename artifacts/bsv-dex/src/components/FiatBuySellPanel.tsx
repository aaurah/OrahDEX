import { useRememberedView } from "@/hooks/useRememberedView";
/**
 * FiatBuySellPanel — Custom OrahDEX-themed fiat on/off-ramp panel.
 *
 * Buy mode:  fiat → crypto  (Transak only; destination is the user's wallet)
 * Sell mode: crypto → fiat  (blocked until a verified pilot covers off-ramp providers)
 *
 * Same two-card layout as the Swap tab. No external iframes.
 */

import { useState, useRef, useEffect, useMemo } from "react";
import {
  ChevronDown, RefreshCw, CreditCard, Building2,
  Smartphone, Zap, ExternalLink, Search, X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { CoinLogo } from "@/components/CoinLogo";
import { useWalletStore } from "@/store/useWalletStore";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { TransakCheckoutAction } from "@/components/TransakCheckoutAction";
import { useAppKitAccount, useAppKitNetworkCore } from "@reown/appkit/react";
import { openReownModal, openReownOnRamp } from "@/lib/reown-appkit";
import { resolveAssetWalletAddress } from "@/lib/assetWalletAddress";
import { useTradingReadiness } from "@/hooks/useTradingReadiness";
import { isFiatSellAvailable } from "@/lib/fiatSellPolicy";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// ─── Types ─────────────────────────────────────────────────────────────────────

type PayMethod = "card" | "apple" | "google" | "bank";
type Mode = "buy" | "sell";
type ReownOnRampNamespace = "eip155" | "solana";

const FIAT_ONRAMP_EXECUTION_ENABLED = false;

const REOWN_ONRAMP_NETWORKS: Record<string, { namespace: ReownOnRampNamespace; chainId?: number }> = {
  Ethereum: { namespace: "eip155", chainId: 1 },
  Polygon: { namespace: "eip155", chainId: 137 },
  Arbitrum: { namespace: "eip155", chainId: 42161 },
  Optimism: { namespace: "eip155", chainId: 10 },
  "BNB Chain": { namespace: "eip155", chainId: 56 },
  Avalanche: { namespace: "eip155", chainId: 43114 },
  Solana: { namespace: "solana" },
};

// ─── Fiat currencies ───────────────────────────────────────────────────────────

const FIATS = [
  { code: "USD", symbol: "$",  name: "US Dollar"      },
  { code: "EUR", symbol: "€",  name: "Euro"           },
  { code: "GBP", symbol: "£",  name: "British Pound"  },
  { code: "CAD", symbol: "CA$",name: "Canadian Dollar" },
  { code: "AUD", symbol: "A$", name: "Australian Dollar"},
  { code: "JPY", symbol: "¥",  name: "Japanese Yen"   },
  { code: "CHF", symbol: "Fr", name: "Swiss Franc"    },
  { code: "SGD", symbol: "S$", name: "Singapore Dollar"},
  { code: "INR", symbol: "₹",  name: "Indian Rupee"   },
  { code: "BRL", symbol: "R$", name: "Brazilian Real" },
  { code: "MXN", symbol: "Mex$",name:"Mexican Peso"   },
  { code: "AED", symbol: "د.إ",name:"UAE Dirham"      },
];

// ─── Crypto coins ──────────────────────────────────────────────────────────────

const COINS = [
  { symbol: "BTC",  name: "Bitcoin",       network: "Bitcoin"   },
  { symbol: "ETH",  name: "Ethereum",      network: "Ethereum"  },
  { symbol: "BSV",  name: "Bitcoin SV",    network: "BSV"       },
  { symbol: "SOL",  name: "Solana",        network: "Solana"    },
  { symbol: "XRP",  name: "XRP",           network: "XRP Ledger"},
  { symbol: "BNB",  name: "BNB",           network: "BNB Chain" },
  { symbol: "ADA",  name: "Cardano",       network: "Cardano"   },
  { symbol: "DOGE", name: "Dogecoin",      network: "Dogecoin"  },
  { symbol: "AVAX", name: "Avalanche",     network: "Avalanche" },
  { symbol: "MATIC",name: "Polygon",       network: "Polygon"   },
  { symbol: "LINK", name: "Chainlink",     network: "Ethereum"  },
  { symbol: "DOT",  name: "Polkadot",      network: "Polkadot"  },
  { symbol: "UNI",  name: "Uniswap",       network: "Ethereum"  },
  { symbol: "ATOM", name: "Cosmos",        network: "Cosmos"    },
  { symbol: "LTC",  name: "Litecoin",      network: "Litecoin"  },
  { symbol: "BCH",  name: "Bitcoin Cash",  network: "BCH"       },
  { symbol: "NEAR", name: "NEAR Protocol", network: "NEAR"      },
  { symbol: "ARB",  name: "Arbitrum",      network: "Arbitrum"  },
  { symbol: "OP",   name: "Optimism",      network: "Optimism"  },
  { symbol: "APT",  name: "Aptos",         network: "Aptos"     },
  { symbol: "SUI",  name: "Sui",           network: "Sui"       },
  { symbol: "USDT", name: "Tether",        network: "Ethereum"  },
  { symbol: "USDC", name: "USD Coin",      network: "Ethereum"  },
];

// ─── Payment methods ───────────────────────────────────────────────────────────

const AppleIcon = () => (
  <svg viewBox="0 0 814 1000" className="w-3.5 h-3.5 fill-current" xmlns="http://www.w3.org/2000/svg">
    <path d="M788.1 340.9c-5.8 4.5-108.2 62.2-108.2 190.5 0 148.4 130.3 200.9 134.2 202.2-.6 3.2-20.7 71.9-68.7 141.9-42.8 61.6-87.5 123.1-155.5 123.1s-85.5-39.5-164-39.5c-76 0-103.7 40.8-165.9 40.8s-105-57.8-155.5-127.4C46 790.7 0 663 0 541.8c0-207.1 136-316.5 269.9-316.5 69.8 0 128.1 45.9 171.5 45.9 41.4 0 107.1-48.3 183.5-48.3 29.6 0 132.8 2.6 203.3 98.2zm-234-181.5c31.1-36.9 53.1-88.1 53.1-139.3 0-7.1-.6-14.3-1.9-20.1-50.6 1.9-110.8 33.7-147.1 75.8-28.5 32.4-55.1 83.6-55.1 135.5 0 7.8 1.3 15.6 1.9 18.1 3.2.6 8.4 1.3 13.6 1.3 45.4 0 102.5-30.4 135.5-71.3z"/>
  </svg>
);

const PAY_METHODS: { id: PayMethod; label: string; shortLabel: string; icon: React.ReactNode }[] = [
  { id: "card",   label: "Card",       shortLabel: "Card",       icon: <CreditCard className="w-3.5 h-3.5" /> },
  { id: "apple",  label: "Apple Pay",  shortLabel: "Apple Pay",  icon: <AppleIcon /> },
  { id: "google", label: "Google Pay", shortLabel: "Google Pay", icon: <span className="text-xs leading-none font-bold text-blue-400">G</span> },
  { id: "bank",   label: "Bank",       shortLabel: "Bank",       icon: <Building2 className="w-3.5 h-3.5" /> },
];

// ─── Providers ─────────────────────────────────────────────────────────────────

interface Provider {
  id: string; name: string; fee: string; minUSD: number; maxUSD: number;
  methods: PayMethod[]; coins: string[];
  buyUrl:  (coin: string, fiat: string, amt: string, method: PayMethod, addr: string) => string;
  sellUrl?: (coin: string, fiat: string, addr: string) => string;
}

interface FeaturedProvider extends Provider {
  badge: string;
  color: string;
  accentBg: string;
  accentBorder: string;
  kycLevel: "none" | "light" | "full";
  sellSupported: boolean;
  tagline: string;
}

const COINBASE_ONRAMP_ENABLED = false;

async function fetchCoinbaseToken(address?: string): Promise<string | null> {
  try {
    const r = await fetch("/api/coinbase/onramp-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(address ? { address } : {}),
    });
    const d = await r.json() as { token?: string };
    return d.token ?? null;
  } catch { return null; }
}

const PROVIDERS: Provider[] = [
  {
    id: "transak", name: "Transak", fee: "0.5–2%", minUSD: 1, maxUSD: 50000,
    methods: ["card", "google"],
    coins: ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","MATIC","LINK","DOT","UNI","ATOM","LTC","BCH","NEAR","ARB","OP","APT","SUI","INJ"],
    buyUrl: () => "",
  },
  {
    id: "moonpay", name: "MoonPay", fee: "1–4.5%", minUSD: 30, maxUSD: 50000,
    methods: ["card","apple","google","bank"],
    coins: ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","MATIC","LINK","DOT","LTC","BCH","UNI","NEAR","ARB","OP","SUI","BSV","USDT","USDC"],
    buyUrl:  (c,f,a,m,addr) => `https://buy.moonpay.com?${qs({ currencyCode:c.toLowerCase(), baseCurrencyCode:f.toLowerCase(), baseCurrencyAmount:a, paymentMethod:m==="card"?"credit_debit_card":m==="bank"?"sepa_bank_transfer":m, ...(addr?{walletAddress:addr}:{}) })}`,
    sellUrl: (c,f,addr)     => `https://sell.moonpay.com?${qs({ baseCurrencyCode:c.toLowerCase(), quoteCurrencyCode:f.toLowerCase(), ...(addr?{walletAddress:addr}:{}) })}`,
  },
  {
    id: "banxa", name: "Banxa", fee: "1–3%", minUSD: 50, maxUSD: 100000,
    methods: ["card","bank"],
    coins: ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","MATIC","LTC","BCH","DOT","LINK","USDT","USDC"],
    buyUrl:  (c,f,a,_m,addr) => `https://checkout.banxa.com?${qs({ coinType:c, fiatType:f, fiatAmount:a, ...(addr?{walletAddress:addr}:{}) })}`,
    sellUrl: (c,f,addr)      => `https://checkout.banxa.com?${qs({ coinType:c, fiatType:f, orderType:"SELL", ...(addr?{walletAddress:addr}:{}) })}`,
  },
  {
    id: "paybis", name: "Paybis", fee: "1.5–4%", minUSD: 50, maxUSD: 20000,
    methods: ["card","bank"],
    coins: ["BTC","ETH","XRP","BNB","LTC","BCH","DOGE","MATIC","DOT","USDT","USDC"],
    buyUrl:  (c,f,a) => `https://paybis.com/buy-cryptocurrency/?${qs({ from:f, to:c, amount:a })}`,
    sellUrl: (c,f)   => `https://paybis.com/sell-cryptocurrency/?${qs({ from:c, to:f })}`,
  },
  {
    id: "ramp", name: "Ramp Network", fee: "0.49–2.9%", minUSD: 5, maxUSD: 10000,
    methods: ["card","apple","google","bank"],
    coins: ["BTC","ETH","SOL","MATIC","AVAX","DOT","UNI","LINK","ARB","OP","APT","NEAR","DOGE","USDT","USDC"],
    buyUrl:  (c,f,a,_m,addr) => `https://app.ramp.network?${qs({ swapAsset:c, fiatCurrency:f, fiatValue:a, ...(addr?{userAddress:addr}:{}) })}`,
    sellUrl: (c,f,addr)      => `https://app.ramp.network?${qs({ swapAsset:c, fiatCurrency:f, userActionType:"offramp", ...(addr?{userAddress:addr}:{}) })}`,
  },
  {
    id: "onramper", name: "Onramper", fee: "0.5–2.5%", minUSD: 30, maxUSD: 50000,
    methods: ["card","apple","google","bank"],
    coins: ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","MATIC","LINK","DOT","UNI","ATOM","LTC","BCH","NEAR","ARB","OP","APT","SUI","USDT","USDC"],
    buyUrl:  (c,f,a,_m,addr) => `https://buy.onramper.com?${qs({ defaultCrypto:c, defaultFiat:f, defaultAmount:a, ...(addr?{wallets:`${c}:${addr}`}:{}) })}`,
  },
  {
    id: "guardarian", name: "Guardarian", fee: "0–3.5%", minUSD: 10, maxUSD: 30000,
    methods: ["card","bank","apple","google"],
    coins: ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","MATIC","LINK","DOT","UNI","ATOM","LTC","BCH","NEAR","ARB","OP","SUI","USDT","USDC"],
    buyUrl:  (c,f,a,_m,addr) => `https://guardarian.com/calculator/v1?${qs({ from_currency:f, to_currency:c, amount:a, ...(addr?{to_wallet_address:addr}:{}) })}`,
  },
  {
    id: "coinbase", name: "Coinbase", fee: "1.49–3.99%", minUSD: 2, maxUSD: 50000,
    methods: ["card","apple","google","bank"],
    coins: ["BTC","ETH","SOL","XRP","BNB","ADA","DOGE","AVAX","MATIC","LINK","DOT","UNI","ATOM","LTC","BCH","NEAR","ARB","OP","APT","SUI","USDT","USDC"],
    buyUrl:  (c,f,a,_m,addr) => `https://pay.coinbase.com/buy/select-asset?${qs({ defaultAsset:c, presetFiatAmount:a, fiatCurrency:f, defaultExperience:"buy", ...(addr ? {addresses:JSON.stringify({[c]:[addr]})} : {}) })}`,
    sellUrl: (c,f,_addr) => `https://pay.coinbase.com/sell/select-asset?${qs({ defaultAsset:c, fiatCurrency:f })}`,
  },
];

const FEATURED: FeaturedProvider[] = [
  {
    ...PROVIDERS.find(p => p.id === "transak")!,
    badge: "🔶", color: "text-orange-400",
    accentBg: "bg-orange-500/10", accentBorder: "border-orange-500/30",
    kycLevel: "light", sellSupported: false,
    tagline: "Wallet delivery · payment options depend on eligibility",
  },
  {
    ...PROVIDERS.find(p => p.id === "coinbase")!,
    badge: "🔵", color: "text-blue-400",
    accentBg: "bg-blue-500/10", accentBorder: "border-blue-500/30",
    kycLevel: "full", sellSupported: true,
    tagline: "Most trusted · Apple Pay · Card · Bank",
  },
  {
    ...PROVIDERS.find(p => p.id === "moonpay")!,
    badge: "🌙", color: "text-violet-400",
    accentBg: "bg-violet-500/10", accentBorder: "border-violet-500/30",
    kycLevel: "light", sellSupported: true,
    tagline: "Most popular · 160+ countries",
  },
  {
    ...PROVIDERS.find(p => p.id === "banxa")!,
    badge: "🏦", color: "text-emerald-400",
    accentBg: "bg-emerald-500/10", accentBorder: "border-emerald-500/30",
    kycLevel: "full", sellSupported: true,
    tagline: "Bank-grade · High limits",
  },
  {
    ...PROVIDERS.find(p => p.id === "paybis")!,
    badge: "💳", color: "text-pink-400",
    accentBg: "bg-pink-500/10", accentBorder: "border-pink-500/30",
    kycLevel: "light", sellSupported: true,
    tagline: "Fast card payments",
  },
];

const KYC_LABEL: Record<string, string>  = { none: "No KYC", light: "Light KYC", full: "Full KYC" };
const KYC_COLOR: Record<string, string>  = { none: "text-green-400", light: "text-yellow-400", full: "text-red-400" };

function qs(obj: Record<string,string>): string {
  return Object.entries(obj).map(([k,v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

const QUICK_AMOUNTS = [50, 100, 250, 500, 1000];

// ─── Approximate rates (coarse, for UI preview only — real rate shown by provider) ──

const APPROX_RATES: Record<string, Record<string, number>> = {
  BTC:   { USD: 95000,  EUR: 87000,  GBP: 74000  },
  ETH:   { USD: 3200,   EUR: 2950,   GBP: 2500   },
  BSV:   { USD: 55,     EUR: 50,     GBP: 43     },
  SOL:   { USD: 165,    EUR: 152,    GBP: 130    },
  XRP:   { USD: 0.55,   EUR: 0.50,   GBP: 0.43   },
  BNB:   { USD: 600,    EUR: 555,    GBP: 472    },
  ADA:   { USD: 0.45,   EUR: 0.41,   GBP: 0.35   },
  DOGE:  { USD: 0.18,   EUR: 0.17,   GBP: 0.14   },
  AVAX:  { USD: 28,     EUR: 26,     GBP: 22     },
  MATIC: { USD: 0.55,   EUR: 0.50,   GBP: 0.43   },
  LINK:  { USD: 14,     EUR: 13,     GBP: 11     },
  DOT:   { USD: 6.5,    EUR: 6.0,    GBP: 5.1    },
  ATOM:  { USD: 7.5,    EUR: 6.9,    GBP: 5.9    },
  LTC:   { USD: 90,     EUR: 83,     GBP: 70     },
  BCH:   { USD: 380,    EUR: 350,    GBP: 298    },
  NEAR:  { USD: 4.8,    EUR: 4.4,    GBP: 3.7    },
  ARB:   { USD: 0.55,   EUR: 0.51,   GBP: 0.43   },
  OP:    { USD: 1.4,    EUR: 1.3,    GBP: 1.1    },
  APT:   { USD: 8.5,    EUR: 7.8,    GBP: 6.6    },
  SUI:   { USD: 3.2,    EUR: 2.9,    GBP: 2.5    },
  USDT:  { USD: 1,      EUR: 0.92,   GBP: 0.78   },
  USDC:  { USD: 1,      EUR: 0.92,   GBP: 0.78   },
};

function estimateReceive(fiatAmt: number, fiat: string, coin: string): string | null {
  const rate = APPROX_RATES[coin]?.[fiat] ?? APPROX_RATES[coin]?.["USD"];
  if (!rate || !fiatAmt) return null;
  const receive = (fiatAmt * 0.98) / rate; // ~2% blended fee
  return receive < 0.0001
    ? receive.toExponential(4)
    : receive.toFixed(receive < 1 ? 6 : receive < 100 ? 4 : 2);
}

// ─── Small dropdown components ─────────────────────────────────────────────────

function FiatPicker({ selected, onChange }: { selected: typeof FIATS[0]; onChange: (f: typeof FIATS[0]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);
  return (
    <div className="relative shrink-0" ref={ref}>
      <button type="button" onClick={() => setOpen(v => !v)}
        className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-secondary border border-border/60 hover:border-border transition-colors">
        <span className="font-bold text-sm text-foreground">{selected.symbol}</span>
        <span className="font-bold text-sm text-foreground">{selected.code}</span>
        <ChevronDown className="w-3.5 h-3.5 text-muted-foreground/60" />
      </button>
      {open && (
        <div className="absolute right-0 z-50 top-full mt-1 w-52 bg-card border border-border/50 rounded-2xl shadow-2xl overflow-hidden" style={{ maxHeight: 280 }}>
          <div className="overflow-y-auto" style={{ maxHeight: 280 }}>
            {FIATS.map(f => (
              <button key={f.code} type="button" onClick={() => { onChange(f); setOpen(false); }}
                className={cn("w-full flex items-center justify-between px-4 py-2.5 text-sm hover:bg-muted/40 transition-colors text-left",
                  f.code === selected.code && "bg-muted/30")}>
                <span className="font-semibold text-foreground">{f.code}</span>
                <span className="text-xs text-muted-foreground">{f.symbol} · {f.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function CoinPicker({ selected, onChange }: { selected: typeof COINS[0]; onChange: (c: typeof COINS[0]) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) setTimeout(() => inputRef.current?.focus(), 40); else setQ(""); }, [open]);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);
  const filtered = useMemo(() => {
    if (!q.trim()) return COINS;
    const qq = q.toLowerCase();
    return COINS.filter(c => c.symbol.toLowerCase().includes(qq) || c.name.toLowerCase().includes(qq));
  }, [q]);
  return (
    <div className="relative shrink-0" ref={ref}>
      <button type="button" onClick={() => setOpen(v => !v)}
        className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-secondary border border-border/60 hover:border-border transition-colors">
        <CoinLogo symbol={selected.symbol} size={20} />
        <span className="font-bold text-sm text-foreground">{selected.symbol}</span>
        <ChevronDown className="w-3.5 h-3.5 text-muted-foreground/60" />
      </button>
      {open && (
        <div className="absolute right-0 z-50 top-full mt-1 w-64 bg-card border border-border/50 rounded-2xl shadow-2xl overflow-hidden flex flex-col" style={{ maxHeight: 320 }}>
          <div className="p-2.5 border-b border-border/40 flex items-center gap-2">
            <Search className="w-3.5 h-3.5 text-muted-foreground/60 shrink-0" />
            <input ref={inputRef} value={q} onChange={e => setQ(e.target.value)}
              placeholder="Search coin…"
              className="flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground/40 text-foreground" />
            {q && <button type="button" onClick={() => setQ("")}><X className="w-3.5 h-3.5 text-muted-foreground/60" /></button>}
          </div>
          <div className="overflow-y-auto flex-1 py-1">
            {filtered.map(c => (
              <button key={c.symbol} type="button" onClick={() => { onChange(c); setOpen(false); }}
                className={cn("w-full flex items-center gap-3 px-3 py-2.5 hover:bg-muted/30 transition-colors text-left",
                  c.symbol === selected.symbol && "bg-muted/30")}>
                <CoinLogo symbol={c.symbol} size={26} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-foreground leading-tight">{c.symbol}</p>
                  <p className="text-[10px] text-muted-foreground leading-tight">{c.name} · {c.network}</p>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Main panel ────────────────────────────────────────────────────────────────

export function FiatBuySellPanel() {
  const {
    address, network, chainId, provider: walletProvider,
    internalEvmAddress, internalBsvAddress, internalBchAddress,
    internalBtcAddress, internalSolAddress, internalXrpAddress,
    internalLtcAddress, internalDogeAddress,
  } = useWalletStore();
  const openWalletModal = useWalletModalStore(s => s.open);
  const reownEvmAccount = useAppKitAccount({ namespace: "eip155" });
  const reownBitcoinAccount = useAppKitAccount({ namespace: "bip122" });
  const reownSolanaAccount = useAppKitAccount({ namespace: "solana" });
  const reownEvmNetwork = useAppKitNetworkCore();

  const [mode, setMode]             = useRememberedView<Mode>("buy.mode", "buy", ["buy", "sell"]);
  const [fiatCode, setFiatCode]     = useRememberedView("buy.fiat", FIATS[0].code, FIATS.map(f => f.code));
  const [coinSymbol, setCoinSymbol] = useRememberedView("buy.coin", COINS[0].symbol, COINS.map(c => c.symbol));
  const fiat = FIATS.find(f => f.code === fiatCode) ?? FIATS[0];
  const coin = COINS.find(c => c.symbol === coinSymbol) ?? COINS[0];
  const setFiat = (next: typeof FIATS[number]) => setFiatCode(next.code);
  const setCoin = (next: typeof COINS[number]) => setCoinSymbol(next.symbol);
  const [amount, setAmount]         = useState("250");
  const [payMethod, setPayMethod]   = useRememberedView<PayMethod>("buy.method", "card", ["card", "apple", "google", "bank"]);
  const [selectedId, setSelectedId] = useRememberedView<string>("buy.provider", "transak", [...FEATURED.map(p => p.id), ...PROVIDERS.map(p => p.id)]);
  const [cbLoading, setCbLoading]   = useState(false);
  const [transakReview, setTransakReview] = useState(false);
  const [reownReview, setReownReview] = useState(false);
  const [reownLoading, setReownLoading] = useState(false);
  const [reownError, setReownError] = useState<string | null>(null);

  const numAmt  = parseFloat(amount) || 0;
  const receive = estimateReceive(numAmt, fiat.code, coin.symbol);
  const tradingReadinessQuery = useTradingReadiness(`${BASE}/api`, coin.symbol, {
    walletChainId: network === "evm" ? chainId : null,
    walletAddress: network === "evm" ? address : null,
    enabled: mode === "sell",
  });
  const fiatSellAvailable = isFiatSellAvailable({
    spotPilotAllowed: tradingReadinessQuery.data?.spotPilot?.allowed === true,
  });

  const reownTarget = REOWN_ONRAMP_NETWORKS[coin.network] ?? null;
  const reownDestinationAddress = reownTarget?.namespace === "solana"
    ? reownSolanaAccount.address ?? null
    : reownEvmAccount.address ?? null;
  const reownWalletConnected = reownTarget?.namespace === "solana"
    ? reownSolanaAccount.isConnected
    : reownEvmAccount.isConnected;
  const reownNetworkMatches = reownTarget?.namespace === "solana"
    ? reownSolanaAccount.isConnected
    : Boolean(reownTarget && Number(reownEvmNetwork.chainId) === reownTarget.chainId);
  const reownCanContinue = Boolean(
    mode === "buy" &&
    reownTarget &&
    reownDestinationAddress &&
    reownWalletConnected &&
    reownNetworkMatches &&
    numAmt > 0
  );

  // Transak remains the default purchase route; Reown opens AppKit's own on-ramp.
  const provider = useMemo(() => {
    if (mode === "buy") {
      if (selectedId === "reown") return null;
      return PROVIDERS.find(p => p.id === "transak" && p.methods.includes(payMethod) && p.coins.includes(coin.symbol)) ?? null;
    }
    return PROVIDERS.find(p => p.id === selectedId && p.id !== "transak" && p.methods.includes(payMethod) && p.coins.includes(coin.symbol))
      ?? PROVIDERS.find(p =>
      p.id !== "transak" &&
      p.methods.includes(payMethod) &&
      p.coins.includes(coin.symbol)
    ) ?? null;
  }, [selectedId, payMethod, coin.symbol, mode]);

  const selectedFeatured = useMemo(() =>
    FEATURED.find(p => p.id === selectedId) ?? FEATURED[0],
  [selectedId]);
  const visibleFeatured = mode === "buy"
    ? FEATURED.filter(provider => provider.id === "transak")
    : fiatSellAvailable
      ? FEATURED.filter(provider => provider.id !== "transak")
      : [];

  const canLaunch = mode === "buy"
    ? numAmt >= selectedFeatured.minUSD && numAmt <= selectedFeatured.maxUSD
    : fiatSellAvailable && numAmt > 0 && selectedFeatured.sellSupported;

  const selectedAssetWalletAddress = useMemo(() => resolveAssetWalletAddress(coin.symbol, {
    activeAddress: address,
    activeNetwork: network,
    provider: walletProvider,
    reownEvmAddress: reownEvmAccount.isConnected ? reownEvmAccount.address : null,
    reownBitcoinAddress: reownBitcoinAccount.isConnected ? reownBitcoinAccount.address : null,
    reownSolanaAddress: reownSolanaAccount.isConnected ? reownSolanaAccount.address : null,
    internalAddresses: {
      internalEvmAddress, internalBsvAddress, internalBchAddress,
      internalBtcAddress, internalSolAddress, internalXrpAddress,
      internalLtcAddress, internalDogeAddress,
    },
  }), [
    coin.symbol, address, network, walletProvider,
    reownEvmAccount.address, reownEvmAccount.isConnected,
    reownBitcoinAccount.address, reownBitcoinAccount.isConnected,
    reownSolanaAccount.address, reownSolanaAccount.isConnected,
    internalEvmAddress, internalBsvAddress, internalBchAddress,
    internalBtcAddress, internalSolAddress, internalXrpAddress,
    internalLtcAddress, internalDogeAddress,
  ]);
  const hasTransakDestinationAddress = Boolean(selectedAssetWalletAddress);
  const selectedProviderSupported =
    selectedId !== "reown" &&
    selectedFeatured.coins.includes(coin.symbol) &&
    selectedFeatured.methods.includes(payMethod) &&
    (mode === "buy" || (fiatSellAvailable && selectedFeatured.sellSupported)) &&
    (selectedFeatured.id !== "transak" || hasTransakDestinationAddress);

  function selectProvider(id: string) {
    setSelectedId(id);
    setTransakReview(false);
    setReownReview(false);
    setReownError(null);
    if (id === "transak" && payMethod !== "card" && payMethod !== "google") setPayMethod("card");
  }

  function selectMode(nextMode: Mode) {
    setMode(nextMode);
    setTransakReview(false);
    setReownReview(false);
    setReownError(null);
    if (nextMode === "buy") {
      setSelectedId("transak");
      if (payMethod !== "card" && payMethod !== "google") setPayMethod("card");
    } else if (selectedId === "transak") {
      setSelectedId("moonpay");
    }
  }

  async function handleLaunch() {
    if (mode === "buy" && !FIAT_ONRAMP_EXECUTION_ENABLED) return;
    if (mode === "sell" && !fiatSellAvailable) return;
    if (selectedId === "reown") {
      if (reownCanContinue) setReownReview(true);
      return;
    }
    if (selectedFeatured.id === "transak") {
      setTransakReview(true);
      return;
    }
    if (selectedFeatured.id === "coinbase" && !COINBASE_ONRAMP_ENABLED) return;
    const url = buildUrl(selectedFeatured);
    if (selectedFeatured.id === "coinbase") {
      setCbLoading(true);
      try {
        const token = await fetchCoinbaseToken(selectedAssetWalletAddress ?? undefined);
        if (!token) return;
        const sep = url.includes("?") ? "&" : "?";
        window.open(`${url}${sep}sessionToken=${token}`, "_blank", "noopener,noreferrer");
      } finally { setCbLoading(false); }
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  async function continueWithReown() {
    if (!FIAT_ONRAMP_EXECUTION_ENABLED || !reownTarget || !reownCanContinue) return;
    setReownLoading(true);
    setReownError(null);
    const opened = await openReownOnRamp(reownTarget.namespace);
    if (!opened) {
      setReownError("Reown's on-ramp could not be opened. Check your connection and try again.");
    }
    setReownLoading(false);
  }

  function connectReownWalletForSelectedAsset() {
    if (!reownTarget) return;
    void openReownModal(reownTarget.namespace).then((opened) => {
      if (!opened) setReownError("The Reown wallet connection window could not be opened. Try again.");
    });
  }

  function buildUrl(p: Provider) {
    const addr = selectedAssetWalletAddress ?? "";
    if (mode === "buy") return p.buyUrl(coin.symbol, fiat.code, String(numAmt), payMethod, addr);
    return p.sellUrl ? p.sellUrl(coin.symbol, fiat.code, addr)
      : p.buyUrl(coin.symbol, fiat.code, String(numAmt), payMethod, addr);
  }

  const launchUrl = useMemo(() => {
    if (!canLaunch) return "";
    return buildUrl(selectedFeatured);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFeatured, canLaunch, selectedAssetWalletAddress, mode, coin.symbol, fiat.code, numAmt, payMethod]);

  function connectWalletForSelectedAsset() {
    const family = coin.symbol === "BTC" ? "bip122"
      : coin.symbol === "SOL" ? "solana"
      : ["ETH", "BNB", "AVAX", "MATIC", "LINK", "UNI", "ARB", "OP", "USDT", "USDC"].includes(coin.symbol)
        ? "eip155"
        : null;
    if (family) {
      void openReownModal(family).then((opened) => {
        if (!opened) openWalletModal();
      });
    } else {
      openWalletModal();
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="rounded-xl border border-border/40 bg-muted/20 px-3 py-2 text-[10px] leading-relaxed text-muted-foreground" role="note">
        Fiat off-ramp links stay disabled unless the verified trading readiness response explicitly allows this wallet and the route is covered by the owner-only pilot.
      </p>

      {/* ── Buy / Sell toggle ── */}
      <div className="flex items-center gap-0.5 p-1 bg-muted/20 rounded-2xl border border-border/30">
        {(["buy","sell"] as Mode[]).map(m => (
          <button key={m} type="button" onClick={() => selectMode(m)}
            className={cn(
              "flex-1 py-2.5 rounded-xl text-sm font-semibold transition-all duration-150",
              mode === m
                ? "bg-card text-foreground shadow-sm border border-border/40"
                : "text-muted-foreground hover:text-foreground/80"
            )}>
            {m === "buy" ? "Buy Crypto" : "Sell Crypto"}
          </button>
        ))}
      </div>

      {/* ── Payment method pills ── */}
      {mode === "sell" && !fiatSellAvailable ? (
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 px-4 py-4 text-center text-sm text-amber-200" role="status" data-testid="status-fiat-sell-unavailable">
          Fiat selling is disabled. External off-ramp providers are not covered by the verified owner-only pilot; the trading kill switch or environment flags cannot enable this route.
        </div>
      ) : mode === "buy" && selectedId === "reown" ? (
        <p className="px-1 text-[10px] text-muted-foreground">
          Reown shows payment methods available for your region and selected asset.
        </p>
      ) : (
        <div className="flex items-center gap-1.5">
          {PAY_METHODS.filter(pm => mode === "sell" || pm.id === "card" || pm.id === "google").map(pm => (
            <button key={pm.id} type="button" onClick={() => setPayMethod(pm.id)}
              className={cn(
                "flex-1 flex items-center justify-center gap-1 py-2 rounded-xl border text-xs font-semibold transition-all",
                payMethod === pm.id
                  ? "bg-card border-border/60 text-foreground shadow-sm"
                  : "border-border/30 text-muted-foreground hover:text-foreground bg-muted/10"
              )}>
              {pm.icon}
              <span className="hidden sm:inline">{pm.shortLabel}</span>
            </button>
          ))}
        </div>
      )}

      {/* ── You Pay / You Send card ── */}
      <div className="rounded-2xl bg-secondary/60 border border-border/50 px-4 pt-3 pb-4">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs text-muted-foreground">{mode === "buy" ? "You Pay" : "You Send"}</span>
          {mode === "buy"
            ? <span className="text-xs text-muted-foreground">{fiat.name}</span>
            : <span className="text-xs text-muted-foreground">{coin.network}</span>
          }
        </div>
        <div className="flex items-center gap-2">
          {mode === "buy" ? (
            <>
              <input type="number" min="0" placeholder="0" value={amount}
                onChange={e => setAmount(e.target.value)}
                className="flex-1 bg-transparent text-[2.2rem] font-semibold text-foreground outline-none placeholder:text-muted-foreground/30 min-w-0 leading-none py-1" />
              <FiatPicker selected={fiat} onChange={setFiat} />
            </>
          ) : (
            <>
              <input type="number" min="0" placeholder="0" value={amount}
                onChange={e => setAmount(e.target.value)}
                className="flex-1 bg-transparent text-[2.2rem] font-semibold text-foreground outline-none placeholder:text-muted-foreground/30 min-w-0 leading-none py-1" />
              <CoinPicker selected={coin} onChange={setCoin} />
            </>
          )}
        </div>
        {/* Quick amounts (buy mode only) */}
        {mode === "buy" && (
          <div className="flex gap-1.5 mt-2.5">
            {QUICK_AMOUNTS.map(qa => (
              <button key={qa} type="button" onClick={() => setAmount(String(qa))}
                className={cn(
                  "flex-1 py-1 rounded-lg text-[10px] font-bold border transition-colors",
                  amount === String(qa)
                    ? "bg-primary/15 border-primary/40 text-primary"
                    : "bg-muted/30 border-border/30 text-muted-foreground hover:border-primary/30 hover:text-primary"
                )}>
                {fiat.symbol}{qa}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ── Swap icon ── */}
      <div className="flex justify-center">
        <button type="button" onClick={() => selectMode(mode === "buy" ? "sell" : "buy")}
          className="w-8 h-8 rounded-full bg-card border border-border/60 flex items-center justify-center shadow-sm hover:border-primary/50 hover:bg-primary/10 transition-all active:scale-95">
          <RefreshCw className="w-3.5 h-3.5 text-muted-foreground" />
        </button>
      </div>

      {/* ── You Get / You Receive card ── */}
      <div className="rounded-2xl bg-secondary/60 border border-border/50 px-4 pt-3 pb-4">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs text-muted-foreground">{mode === "buy" ? "You Get" : "You Receive"}</span>
          {mode === "buy"
            ? <span className="text-xs text-muted-foreground">{coin.network}</span>
            : <span className="text-xs text-muted-foreground">{fiat.name}</span>
          }
        </div>
        <div className="flex items-center gap-2">
          <div className="flex-1 text-[2.2rem] font-semibold leading-none py-1 tabular-nums">
            {mode === "buy" ? (
              receive && numAmt > 0
                ? <span className="text-emerald-400">≈{receive}</span>
                : <span className="text-muted-foreground/20">0.0</span>
            ) : (
              receive && numAmt > 0
                ? <span className="text-emerald-400">≈{fiat.symbol}{(numAmt * (APPROX_RATES[coin.symbol]?.[fiat.code] ?? APPROX_RATES[coin.symbol]?.["USD"] ?? 1) * 0.97).toLocaleString(undefined,{maximumFractionDigits:2})}</span>
                : <span className="text-muted-foreground/20">0.0</span>
            )}
          </div>
          {mode === "buy"
            ? <CoinPicker selected={coin} onChange={setCoin} />
            : <FiatPicker selected={fiat} onChange={setFiat} />
          }
        </div>
        {/* Rate / provider info */}
        {numAmt > 0 && receive && provider && (
          <div className="flex items-center gap-2 mt-2 flex-wrap">
            <span className="text-[11px] text-muted-foreground">
              {mode === "buy"
                ? `1 ${coin.symbol} ≈ ${fiat.symbol}${(APPROX_RATES[coin.symbol]?.[fiat.code] ?? 0).toLocaleString()}`
                : `1 ${coin.symbol} ≈ ${fiat.symbol}${(APPROX_RATES[coin.symbol]?.[fiat.code] ?? 0).toLocaleString()}`
              }
            </span>
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-border/40 bg-muted/30 text-[10px] font-semibold text-muted-foreground">
              via {provider.name} · {provider.fee}
            </span>
          </div>
        )}
      </div>

      {/* ── Note on estimated rate ── */}
      <p className="text-[10px] text-muted-foreground/40 text-center px-2">
        Estimate only · Final rate confirmed by provider · Provider terms apply
      </p>

      {/* ── Featured provider selector ── */}
      <div>
        <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider mb-2 px-0.5">
          {mode === "buy" ? "Choose provider" : "Choose provider"}
        </p>
        <div className={cn("grid gap-2", mode === "buy" ? "grid-cols-2" : "grid-cols-3")}>
          {visibleFeatured.map(fp => {
            const supported =
              fp.coins.includes(coin.symbol) &&
              (fp.id === "transak" || fp.methods.includes(payMethod)) &&
              (mode === "buy" || fp.sellSupported) &&
              (fp.id !== "transak" || hasTransakDestinationAddress) &&
              (fp.id !== "coinbase" || COINBASE_ONRAMP_ENABLED);
            const sel = selectedId === fp.id;
            return (
              <button
                key={fp.id}
                type="button"
                disabled={!supported}
                onClick={() => selectProvider(fp.id)}
                data-testid={`button-provider-${fp.id}`}
                className={cn(
                  "flex flex-col items-center gap-1.5 py-3 px-2 rounded-2xl border text-center transition-all",
                  sel
                    ? `${fp.accentBg} ${fp.accentBorder} shadow-sm`
                    : "bg-secondary/40 border-border/40 hover:border-border",
                  !supported && "opacity-30 cursor-not-allowed saturate-0"
                )}
              >
                <span className="text-2xl leading-none">{fp.badge}</span>
                <span className={cn("text-[11px] font-bold leading-tight", sel ? fp.color : "text-foreground")}>{fp.name}</span>
                <span className="text-[9px] text-muted-foreground leading-tight">{fp.fee}</span>
                <span className={cn("text-[9px] font-semibold", KYC_COLOR[fp.kycLevel])}>{KYC_LABEL[fp.kycLevel]}</span>
                {fp.id === "transak" && <span className="text-[8px] leading-tight text-orange-200/70">{fp.tagline}</span>}
              </button>
            );
          })}
          {mode === "buy" && (
            <button
              type="button"
              disabled={!reownTarget}
              onClick={() => selectProvider("reown")}
              data-testid="button-provider-reown"
              className={cn(
                "flex flex-col items-center gap-1.5 py-3 px-2 rounded-2xl border text-center transition-all",
                selectedId === "reown"
                  ? "bg-emerald-500/10 border-emerald-400/40 shadow-sm"
                  : "bg-secondary/40 border-border/40 hover:border-border",
                !reownTarget && "opacity-40 cursor-not-allowed saturate-0"
              )}
            >
              <span className="text-2xl leading-none font-black text-emerald-400">R</span>
              <span className={cn("text-[11px] font-bold leading-tight", selectedId === "reown" ? "text-emerald-300" : "text-foreground")}>Reown</span>
              <span className="text-[9px] text-muted-foreground leading-tight">
                {reownTarget ? "Fees shown at checkout" : `Not available for ${coin.network}`}
              </span>
              <span className="text-[9px] font-semibold text-amber-300">{reownTarget ? "Availability varies" : "Use a supported route"}</span>
            </button>
          )}
        </div>
        {selectedId === "transak" && selectedFeatured && !selectedFeatured.coins.includes(coin.symbol) && (
          <p className="text-[10px] text-yellow-400 mt-1.5 px-1">
            {selectedFeatured.name} doesn't support {coin.symbol} — choose another supported asset.
          </p>
        )}
        {selectedId === "transak" && selectedFeatured.coins.includes(coin.symbol) && !hasTransakDestinationAddress && (
          <p className="text-[10px] text-amber-300 mt-1.5 px-1" data-testid="status-transak-wallet-unavailable">
            Connect a wallet for {coin.network} to receive {coin.symbol}. The destination must be your connected wallet; no exchange deposit address or guessed cross-chain address will be used.
          </p>
        )}
        {selectedId === "transak" && coin.symbol === "BSV" && (
          <p className="text-[10px] text-amber-300 mt-1.5 px-1" data-testid="status-transak-asset-unavailable">
            Transak does not support BSV checkout in this flow.
          </p>
        )}
        {selectedId === "transak" && payMethod !== "card" && payMethod !== "google" && (
          <p className="text-[10px] text-amber-300 mt-1.5 px-1">
            Choose card or Google Pay here. Transak shows other eligible methods in its checkout.
          </p>
        )}
        {selectedId === "reown" && (
          <p className="text-[10px] text-muted-foreground mt-1.5 px-1" data-testid="status-reown-onramp">
            {!reownTarget
              ? `Reown's built-in on-ramp is unavailable for ${coin.network}. Choose Transak or another supported route.`
              : !reownWalletConnected || !reownDestinationAddress
                ? `Connect a Reown ${coin.network} wallet. Reown will send purchased crypto directly to that wallet.`
                : !reownNetworkMatches
                  ? `Your Reown wallet must be on ${coin.network}. OrahDEX will not switch networks automatically.`
                  : "Confirm the asset, network, fees, and payment options in Reown's checkout before paying."}
          </p>
        )}
      </div>

      {/* ── CTA button ── */}
      {mode === "buy" && !FIAT_ONRAMP_EXECUTION_ENABLED ? (
        <div
          className="w-full rounded-2xl border border-amber-500/25 bg-amber-500/5 px-4 py-4 text-center text-sm text-amber-200"
          role="status"
          data-testid="status-fiat-onramp-unavailable"
        >
          Fiat purchases are unavailable until provider delivery, refund, and recovery safeguards are verified. Quotes are informational only; no checkout will open.
        </div>
      ) : selectedId === "reown" && reownReview && mode === "buy" ? (
        <div className="space-y-3 rounded-2xl border border-emerald-400/20 bg-emerald-500/5 p-4" data-testid="panel-reown-review">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-foreground">Review Reown purchase</p>
              <p className="mt-1 text-xs text-muted-foreground">This is your requested purchase, not a final quote. Reown confirms availability and price at checkout.</p>
            </div>
            <button type="button" onClick={() => setReownReview(false)} className="text-xs font-semibold text-muted-foreground hover:text-foreground" data-testid="button-edit-reown-purchase">Edit</button>
          </div>
          <dl className="space-y-2 text-xs">
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">You pay</dt><dd className="font-semibold" data-testid="text-reown-amount">{fiat.code} {numAmt.toLocaleString()}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Requested asset</dt><dd className="font-semibold" data-testid="text-reown-asset">{coin.name} ({coin.symbol})</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Network</dt><dd className="font-semibold" data-testid="text-reown-network">{coin.network}</dd></div>
            <div className="space-y-1"><dt className="text-muted-foreground">Receiving wallet</dt><dd className="break-all font-mono text-[10px]" data-testid="text-reown-destination">{reownDestinationAddress}</dd></div>
          </dl>
          <p className="text-[11px] leading-relaxed text-muted-foreground" data-testid="text-reown-availability-note">
            Reown's provider and payment methods depend on your region and the asset. Check that the checkout shows the intended asset and network before paying. If it does not offer a suitable option, close it and choose Transak if eligible. OrahDEX does not receive these funds or provide a deposit address.
          </p>
          {reownError && <p className="text-xs text-amber-300" role="alert" data-testid="status-reown-onramp-error">{reownError}</p>}
          <button
            type="button"
            disabled={reownLoading || !reownCanContinue}
            onClick={() => void continueWithReown()}
            data-testid="button-reown-onramp-continue"
            className="w-full py-3 rounded-xl font-bold text-sm text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60"
          >
            {reownLoading ? "Opening Reown…" : "Continue to Reown"}
          </button>
        </div>
      ) : selectedId === "reown" && !reownTarget && mode === "buy" ? (
        <div className="w-full py-4 rounded-2xl text-sm text-center bg-muted/50 text-muted-foreground" data-testid="button-reown-onramp-unavailable">
          Reown on-ramp is not available for {coin.network}
        </div>
      ) : selectedId === "reown" && mode === "buy" && (!reownWalletConnected || !reownDestinationAddress) ? (
        <button
          type="button"
          onClick={connectReownWalletForSelectedAsset}
          data-testid="button-connect-reown-wallet"
          className="w-full py-4 rounded-2xl font-bold text-base transition-colors bg-emerald-500/10 text-emerald-200 border border-emerald-400/30 hover:bg-emerald-500/20"
        >
          Connect {coin.network} wallet with Reown
        </button>
      ) : selectedId === "reown" && mode === "buy" && !reownNetworkMatches ? (
        <div className="w-full py-4 rounded-2xl text-sm text-center bg-muted/50 text-muted-foreground" data-testid="button-reown-network-unavailable">
          Select {coin.network} manually in your connected wallet
        </div>
      ) : selectedId === "reown" && mode === "buy" && reownCanContinue ? (
        <button
          type="button"
          onClick={handleLaunch}
          data-testid="button-reown-onramp-review"
          className="w-full py-4 rounded-2xl font-bold text-base transition-all flex items-center justify-center gap-2 mt-0.5 hover:opacity-90 active:scale-[0.99] bg-emerald-600 text-white border border-emerald-400/40"
        >
          Review {coin.symbol} purchase with Reown
        </button>
      ) : selectedId === "transak" && transakReview && mode === "buy" ? (
        <div className="space-y-3 rounded-2xl border border-orange-400/20 bg-orange-500/5 p-4" data-testid="panel-transak-review">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-foreground">Review Transak purchase</p>
              <p className="mt-1 text-xs text-muted-foreground">Estimated amounts and fees are not final; Transak confirms the quote before payment.</p>
            </div>
            <button type="button" onClick={() => setTransakReview(false)} className="text-xs font-semibold text-muted-foreground hover:text-foreground" data-testid="button-edit-transak-purchase">Edit</button>
          </div>
          <dl className="space-y-2 text-xs">
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">You pay</dt><dd className="font-semibold" data-testid="text-transak-amount">{fiat.code} {numAmt.toLocaleString()}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Asset</dt><dd className="font-semibold" data-testid="text-transak-asset">{coin.name} ({coin.symbol})</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Network</dt><dd className="font-semibold" data-testid="text-transak-network">{coin.network}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Payment method</dt><dd className="font-semibold" data-testid="text-transak-payment-method">{payMethod === "google" ? "Google Pay" : "Card"}</dd></div>
            <div className="space-y-1"><dt className="text-muted-foreground">Destination wallet</dt><dd className="break-all font-mono text-[10px]" data-testid="text-transak-destination">{selectedAssetWalletAddress}</dd></div>
          </dl>
          <p className="text-[11px] leading-relaxed text-muted-foreground" data-testid="text-transak-apple-pay-eligibility">
            Payment options are confirmed by Transak for your account and region. Apple Pay is shown in Transak only when its eligibility checks and your device support it.
          </p>
          <TransakCheckoutAction
            purchase={{
              asset: coin.symbol,
              fiat: fiat.code,
              amount: numAmt,
              address: selectedAssetWalletAddress ?? "",
              paymentMethod: payMethod === "google" ? "google" : "card",
            }}
            label="Continue to Transak"
            disabled={!hasTransakDestinationAddress || !selectedProviderSupported}
            testId="button-transak-panel-checkout"
          />
        </div>
      ) : selectedId === "transak" &&
        coin.symbol !== "BSV" &&
        selectedFeatured.coins.includes(coin.symbol) &&
        !hasTransakDestinationAddress ? (
        <button
          type="button"
          onClick={connectWalletForSelectedAsset}
          data-testid="button-connect-transak-wallet"
          className="w-full py-4 rounded-2xl font-bold text-base transition-colors bg-orange-500/10 text-orange-200 border border-orange-400/30 hover:bg-orange-500/20"
        >
          Connect {coin.network} wallet
        </button>
      ) : selectedId === "coinbase" && !COINBASE_ONRAMP_ENABLED ? (
        <div className="w-full py-4 rounded-2xl text-sm text-center bg-muted/50 text-muted-foreground" role="status" data-testid="status-coinbase-onramp-unavailable">
          Coinbase checkout is unavailable until its destination is bound to an authenticated wallet.
        </div>
      ) : canLaunch && selectedProviderSupported ? (
        <button
          type="button"
          disabled={cbLoading}
          onClick={handleLaunch}
          className={cn(
            "w-full py-4 rounded-2xl font-bold text-base transition-all flex items-center justify-center gap-2 mt-0.5 hover:opacity-90 active:scale-[0.99] disabled:opacity-60",
            selectedFeatured.accentBg.replace("/10","/80"),
            "text-white border",
            selectedFeatured.accentBorder
          )}
        >
          {cbLoading ? (
            <><RefreshCw className="w-4 h-4 animate-spin" />Connecting to Coinbase…</>
          ) : (
            <>
              <span className="text-lg">{selectedFeatured.badge}</span>
              {mode === "buy"
                ? `Buy ${coin.symbol} via ${selectedFeatured.name}`
                : `Sell ${coin.symbol} via ${selectedFeatured.name}`}
              <ExternalLink className="w-4 h-4 opacity-70" />
            </>
          )}
        </button>
      ) : (
        <div className="w-full py-4 rounded-2xl font-bold text-base flex items-center justify-center gap-2 mt-0.5 bg-muted/50 text-muted-foreground/40 cursor-not-allowed">
          {selectedId === "transak" && !selectedFeatured.coins.includes(coin.symbol)
            ? `Transak does not support ${coin.symbol}`
            : selectedId === "transak" && !hasTransakDestinationAddress
              ? "Connect the matching wallet first"
            : !selectedProviderSupported
              ? "Choose a supported provider"
              : "Enter a supported amount"}
        </div>
      )}

      {/* ── Other providers row ── */}
      {mode === "sell" && fiatSellAvailable && <div className="flex items-center justify-between px-1">
        <span className="text-[10px] text-muted-foreground/50">Also available:</span>
        <div className="flex items-center gap-2">
          {PROVIDERS.filter(p =>
            !FEATURED.some(f => f.id === p.id) &&
            p.methods.includes(payMethod) &&
            p.coins.includes(coin.symbol)
          ).slice(0, 3).map(p => (
            <a
              key={p.id}
              href={canLaunch ? buildUrl(p) : "#"}
              target="_blank"
              rel="noopener noreferrer"
              onClick={e => !canLaunch && e.preventDefault()}
              className="text-[10px] text-muted-foreground/50 hover:text-primary transition-colors font-medium underline-offset-2 hover:underline"
            >
              {p.name}
            </a>
          ))}
        </div>
      </div>}

    </div>
  );
}
