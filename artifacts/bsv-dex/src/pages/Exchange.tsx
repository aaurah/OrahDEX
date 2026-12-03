/**
 * Exchange.tsx — Hybrid cross-chain trading page
 *
 * Provider quotes are displayed separately from resting OrahDEX orders. The
 * quote-sample panel never presents provider estimates as order-book depth.
 */

import {
  useState, useEffect, useRef, useCallback, useMemo,
} from "react";
import { useParams, useLocation, useSearch } from "wouter";
import {
  ArrowUpDown, ChevronDown, Loader2, Zap, RefreshCw, CheckCircle2,
  TrendingUp, TrendingDown, ArrowRight, Copy, Check, ExternalLink,
  Search, X, AlertTriangle, History, BarChart2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { VENUE_LABELS, VENUE_COLORS } from "@/lib/venues";
import { API_BASE } from "@/lib/api";
import { CoinLogo } from "@/components/CoinLogo";
import { useWalletStore } from "@/store/useWalletStore";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { useSEO } from "@/hooks/useSEO";
import { ProviderQuoteDepth } from "@/components/trading/ProviderQuoteDepth";

// ─── Types ─────────────────────────────────────────────────────────────────

interface Coin {
  symbol: string;
  name: string;
  network: string | null;
  networkName: string | null;
  image: string | null;
  hasExtraId: boolean;
  minAmount: string | null;
  maxAmount: string | null;
}

interface VenueQuote {
  venue: string;
  expectedOutput: number;
  minAmount: number | null;
  maxAmount: number | null;
  canExecute: boolean;
  score: number;
}

interface MultiQuoteResult {
  best: VenueQuote | null;
  all: VenueQuote[];
  inputUsdPrice: number;
  outputUsdPrice: number;
}

interface OrderResult {
  transaction_id: string;
  status: string;
  deposit: string;
  deposit_extra_id: string | null;
  deposit_amount: string;
  withdrawal_amount: string;
  withdrawal: string;
  coin_from: string;
  coin_to: string;
  coin_from_network: string;
  coin_to_network: string;
  best_venue?: string;
}

interface StatusResult {
  transaction_id: string;
  status: string;
  hash_in?: string | null;
  hash_out?: string | null;
  real_deposit_amount?: string;
  real_withdrawal_amount?: string;
}

interface HistoryEntry {
  transaction_id: string;
  coin_from: string;
  coin_to: string;
  network_from: string;
  network_to: string;
  deposit_amount: string;
  withdrawal_amount: string;
  withdrawal: string;
  deposit: string;
  status: string;
  venue?: string;
  createdAt: number;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

const COIN_CACHE_TTL = 30 * 60 * 1000;
let _coinsCache: Coin[] | null = null;
let _coinsCacheTs = 0;
let _coinsInflight: Promise<Coin[]> | null = null;

async function fetchCoins(): Promise<Coin[]> {
  if (_coinsCache && Date.now() - _coinsCacheTs < COIN_CACHE_TTL) {
    return _coinsCache;
  }
  if (_coinsInflight) return _coinsInflight;
  _coinsInflight = fetch(`${API_BASE}/universal-liquidity/assets`, { cache: "no-store" })
    .then(r => { if (!r.ok) throw new Error("Canonical asset catalog unavailable"); return r.json(); })
    .then((d: { assets?: Array<{
      symbol: string;
      name: string;
      displayNetwork: string;
      legacyNetworkAliases: string[];
    }> }) => {
      const coins = (Array.isArray(d.assets) ? d.assets : []).flatMap((asset) => {
        const network = asset.legacyNetworkAliases[0];
        if (!network) return [];
        return [{
          symbol: asset.symbol,
          name: asset.name,
          network,
          networkName: asset.displayNetwork,
          image: null,
          hasExtraId: false,
          minAmount: null,
          maxAmount: null,
        }];
      });
      if (!coins.length) throw new Error("Canonical asset catalog returned no usable assets");
      _coinsCache = coins;
      _coinsCacheTs = Date.now();
      _coinsInflight = null;
      return coins;
    })
    .catch(err => { _coinsInflight = null; throw err; });
  return _coinsInflight;
}

function exchangeHref(from: Coin, to: Coin): string {
  const params = new URLSearchParams({
    fromNetwork: from.network ?? "",
    toNetwork: to.network ?? "",
  });
  return `/exchange/${from.symbol}-${to.symbol}?${params.toString()}`;
}

const LS_HISTORY = "exchange_trade_history";

function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(LS_HISTORY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function saveHistory(entries: HistoryEntry[]) {
  try { localStorage.setItem(LS_HISTORY, JSON.stringify(entries.slice(0, 50))); } catch {}
}

function fmtNum(n: string | number | null | undefined, maxDec = 8): string {
  if (n == null || n === "") return "–";
  const v = parseFloat(String(n));
  if (!isFinite(v) || isNaN(v)) return "–";
  if (v === 0) return "0";
  const abs = Math.abs(v);
  const dec = abs >= 1000 ? 2 : abs >= 1 ? Math.min(maxDec, 4) : abs >= 0.01 ? Math.min(maxDec, 6) : Math.min(maxDec, 8);
  return v.toFixed(dec);
}

function fmtUsd(n: number): string {
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(2);
}

function timeAgo(ts: number): string {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function normalizeOrderResult(
  raw: any,
  ctx: {
    fromCoin: Coin;
    toCoin: Coin;
    amountIn: number;
    withdrawalAddress: string;
    venue?: string;
  },
): OrderResult {
  const d = raw && typeof raw === "object" ? raw as Record<string, any> : {};
  const transactionId = d.transaction_id ?? d.id;
  if (!transactionId) {
    throw new Error("Swap provider did not return a transaction id");
  }

  const bestVenue = String(
    d.best_venue ??
    d.source ??
    d.provider ??
    ctx.venue ??
    "letsexchange",
  ).toLowerCase();

  return {
    transaction_id: String(transactionId),
    status: String(d.status ?? "wait"),
    deposit: String(d.deposit ?? d.depositAddress ?? ""),
    deposit_extra_id: d.deposit_extra_id ?? d.depositExtraId ?? null,
    deposit_amount: String(d.deposit_amount ?? ctx.amountIn),
    withdrawal_amount: String(d.withdrawal_amount ?? d.estimatedAmount ?? "0"),
    withdrawal: String(d.withdrawal ?? ctx.withdrawalAddress),
    coin_from: String(d.coin_from ?? ctx.fromCoin.symbol),
    coin_to: String(d.coin_to ?? ctx.toCoin.symbol),
    coin_from_network: String(d.coin_from_network ?? (ctx.fromCoin.network ?? ctx.fromCoin.symbol)),
    coin_to_network: String(d.coin_to_network ?? (ctx.toCoin.network ?? ctx.toCoin.symbol)),
    best_venue: bestVenue,
  };
}

const STATUS_COLOR: Record<string, string> = {
  wait:       "text-yellow-400",
  confirming: "text-blue-400",
  exchanging: "text-violet-400",
  sending:    "text-cyan-400",
  finished:   "text-green-400",
  failed:     "text-red-400",
  refunded:   "text-orange-400",
  hold:       "text-yellow-300",
  overdue:    "text-red-300",
};

// ─── Coin Picker ────────────────────────────────────────────────────────────

function CoinPicker({
  coins, selected, onSelect, label,
}: {
  coins: Coin[];
  selected: Coin | null;
  onSelect: (c: Coin) => void;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    if (!q) return coins;
    return coins.filter(c =>
      c.symbol.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)
    );
  }, [coins, search]);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-2 bg-secondary/60 hover:bg-secondary border border-border/50 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors min-w-[130px]"
      >
        {selected ? (
          <>
            <CoinLogo symbol={selected.symbol} size={20} />
            <span>{selected.symbol}</span>
            {selected.network && (
              <span className="text-[10px] text-muted-foreground bg-muted/50 px-1.5 rounded">
                {selected.networkName ?? selected.network}
              </span>
            )}
          </>
        ) : (
          <span className="text-muted-foreground">{label}</span>
        )}
        <ChevronDown size={14} className="ml-auto text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute z-50 top-full mt-1 w-64 bg-card border border-border rounded-xl shadow-xl overflow-hidden">
          <div className="p-2 border-b border-border">
            <div className="flex items-center gap-2 bg-background rounded-lg px-2.5 py-1.5">
              <Search size={13} className="text-muted-foreground" />
              <input
                autoFocus
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search coin…"
                className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
              {search && <button onClick={() => setSearch("")}><X size={12} className="text-muted-foreground" /></button>}
            </div>
          </div>
          <div className="max-h-64 overflow-y-auto">
            {filtered.length === 0 ? (
              <p className="text-center text-xs text-muted-foreground py-6">No coins found</p>
            ) : filtered.map(c => (
              <button
                key={`${c.symbol}-${c.network}`}
                onClick={() => { onSelect(c); setOpen(false); setSearch(""); }}
                className={cn(
                  "w-full flex items-center gap-2.5 px-3 py-2 text-sm hover:bg-secondary/60 transition-colors text-left",
                  selected?.symbol === c.symbol && selected?.network === c.network && "bg-secondary/40"
                )}
              >
                <CoinLogo symbol={c.symbol} size={20} />
                <div className="flex-1 min-w-0">
                  <p className="font-medium">{c.symbol}</p>
                  <p className="text-[10px] text-muted-foreground truncate">
                    {c.name} · {c.networkName ?? c.network}
                  </p>
                </div>
                {c.network && (
                  <span className="text-[10px] text-muted-foreground bg-muted/50 px-1.5 py-0.5 rounded shrink-0">
                    {c.networkName ?? c.network}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Venue Comparison Bar ──────────────────────────────────────────────────

function VenueBar({ quotes, toCoin }: { quotes: VenueQuote[]; toCoin: Coin | null }) {
  if (!quotes.length || !toCoin) return null;
  const best = Math.max(...quotes.map(q => q.expectedOutput));
  return (
    <div className="space-y-1.5">
      {quotes.map(q => {
        const pct = best > 0 ? (q.expectedOutput / best) * 100 : 0;
        const isBest = q.expectedOutput === best;
        return (
          <div key={q.venue} className="flex items-center gap-2">
            <span className={cn("text-[11px] w-28 shrink-0", VENUE_COLORS[q.venue] ?? "text-muted-foreground")}>
              {VENUE_LABELS[q.venue] ?? q.venue}
            </span>
            <div className="flex-1 bg-secondary/40 rounded-full h-1.5 overflow-hidden">
              <div
                className={cn("h-full rounded-full transition-all", isBest ? "bg-primary" : "bg-muted-foreground/50")}
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="font-mono text-[11px] w-24 text-right">
              {fmtNum(q.expectedOutput)} {toCoin.symbol}
            </span>
            {isBest && <Zap size={11} className="text-primary shrink-0" />}
          </div>
        );
      })}
    </div>
  );
}

// ─── Status Tracker ────────────────────────────────────────────────────────

function StatusTracker({ txId, venue, onDone }: { txId: string; venue?: string; onDone?: () => void }) {
  const [status, setStatus] = useState<StatusResult | null>(null);
  const [copied, setCopied] = useState(false);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const poll = useCallback(async () => {
    try {
      const venueSuffix = venue && venue !== "letsexchange"
        ? `?venue=${encodeURIComponent(venue)}`
        : "";
      const r = await fetch(`${API_BASE}/letsexchange/status/${encodeURIComponent(txId)}${venueSuffix}`);
      if (!r.ok) return;
      const d: StatusResult = await r.json();
      setStatus(d);
      if (d.status === "finished" || d.status === "failed" || d.status === "refunded") {
        onDone?.();
        return;
      }
    } catch {}
    pollRef.current = setTimeout(poll, 12_000);
  }, [txId, venue, onDone]);

  useEffect(() => {
    poll();
    return () => { if (pollRef.current) clearTimeout(pollRef.current); };
  }, [poll]);

  const copy = (text: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const st = status?.status ?? "wait";
  const color = STATUS_COLOR[st] ?? "text-muted-foreground";

  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center justify-between">
        <span className="text-muted-foreground text-xs">Transaction ID</span>
        <button
          onClick={() => copy(txId)}
          className="flex items-center gap-1.5 font-mono text-xs hover:text-foreground text-muted-foreground transition-colors"
        >
          {txId.slice(0, 12)}…
          {copied ? <Check size={11} className="text-primary" /> : <Copy size={11} />}
        </button>
      </div>
      <div className="flex items-center justify-between">
        <span className="text-muted-foreground text-xs">Status</span>
        <span className={cn("text-xs font-medium capitalize", color)}>{st}</span>
      </div>
      {status?.hash_out && (
        <div className="flex items-center justify-between">
          <span className="text-muted-foreground text-xs">Output TX</span>
          <a
            href={`https://whatsonchain.com/tx/${status.hash_out}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 text-xs text-primary hover:underline"
          >
            {status.hash_out.slice(0, 10)}…
            <ExternalLink size={10} />
          </a>
        </div>
      )}
      {st !== "finished" && st !== "failed" && st !== "refunded" && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 size={11} className="animate-spin" />
          Polling every 12 seconds…
        </div>
      )}
      {st === "finished" && (
        <div className="flex items-center gap-2 text-xs text-green-400">
          <CheckCircle2 size={14} />
          Exchange complete — funds sent to your address
        </div>
      )}
    </div>
  );
}

// ─── Main Page ─────────────────────────────────────────────────────────────

export function ExchangePage() {
  const { pair } = useParams<{ pair?: string }>();
  const [, navigate] = useLocation();
  const search = useSearch();
  const { address } = useWalletStore();
  const { open: openWallet } = useWalletModalStore();

  useSEO({
    title: "Provider Quote Comparison — OrahDEX",
    description: "Compare read-only provider quote samples without mixing them into native orderbook liquidity.",
  });

  // ── Coins
  const [coins, setCoins] = useState<Coin[]>([]);
  const [coinsLoading, setCoinsLoading] = useState(true);

  useEffect(() => {
    setCoinsLoading(true);
    fetchCoins()
      .then(setCoins)
      .catch(() => {})
      .finally(() => setCoinsLoading(false));
  }, []);

  // ── Selected pair — initialise from URL param
  const [fromCoin, setFromCoin] = useState<Coin | null>(null);
  const [toCoin, setToCoin] = useState<Coin | null>(null);

  useEffect(() => {
    if (!coins.length) return;
    if (pair) {
      const [f, t] = pair.toUpperCase().split("-");
      const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
      const fromNetwork = params.get("fromNetwork");
      const toNetwork = params.get("toNetwork");
      const exactMatch = (symbol: string, network: string | null) => {
        const matches = coins.filter((coin) =>
          coin.symbol === symbol
          && (!network || coin.network?.toLowerCase() === network.toLowerCase())
        );
        return matches.length === 1 ? matches[0] : null;
      };
      const from = exactMatch(f, fromNetwork);
      const to = exactMatch(t, toNetwork);
      setFromCoin(from);
      setToCoin(to);
      if (from && to) {
        const canonicalHref = exchangeHref(from, to);
        if (`${window.location.pathname}${window.location.search}` !== canonicalHref) {
          navigate(canonicalHref, { replace: true });
        }
      }
    } else {
      // Defaults
      const eth = coins.find(c => c.symbol === "ETH" && c.network === "ETH") ?? coins.find(c => c.symbol === "ETH") ?? null;
      const bsv = coins.find(c => c.symbol === "BSV") ?? null;
      setFromCoin(eth);
      setToCoin(bsv);
      if (eth && bsv) navigate(exchangeHref(eth, bsv), { replace: true });
    }
  }, [coins, pair, search, navigate]);

  // ── Amount for read-only provider quote sampling
  const [amountIn, setAmountIn] = useState("0.01");
  // The legacy provider quote and execution flow is intentionally not invoked.
  const [quote] = useState<MultiQuoteResult | null>(null);
  const quoteLoading = false;
  const quoteError: string | null = null;

  // ── Swap direction
  const swapCoins = () => {
    setFromCoin(toCoin);
    setToCoin(fromCoin);
    if (fromCoin && toCoin) navigate(exchangeHref(toCoin, fromCoin), { replace: true });
  };
  const selectFromCoin = (coin: Coin) => {
    setFromCoin(coin);
    if (toCoin) navigate(exchangeHref(coin, toCoin), { replace: true });
  };
  const selectToCoin = (coin: Coin) => {
    setToCoin(coin);
    if (fromCoin) navigate(exchangeHref(fromCoin, coin), { replace: true });
  };

  const [withdrawalAddress, setWithdrawalAddress] = useState("");
  const [extraId, setExtraId] = useState("");
  const submitting = false;
  const submitError: string | null = null;
  const orderResult: OrderResult | null = null;
  const resetForm = () => setAmountIn("0.01");

  // ── History
  const history = useState<HistoryEntry[]>(() => loadHistory())[0];
  const amountNum = parseFloat(amountIn) || 0;
  const estimatedOut = 0;
  const rate = 0;

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-[1400px] mx-auto px-4 py-4">
        <header className="mb-4">
          <a href="/markets" className="mb-2 inline-block text-xs text-muted-foreground hover:text-foreground">
            ← Back to markets
          </a>
          <h1 className="text-lg font-semibold">Provider quote comparison</h1>
          <p className="mt-1 text-xs text-muted-foreground">
            Read-only provider samples are separate from native customer orders. Execution is currently disabled.
          </p>
        </header>
      </div>
      <div className="max-w-[1400px] mx-auto px-4 pb-4 gap-4 grid grid-cols-1 xl:grid-cols-[1fr_320px_340px]">

        {/* ── Left: Header + Order Book ── */}
        <div className="flex flex-col gap-3">

          {/* Pair header */}
          <div className="bg-card border border-border rounded-xl p-4">
            <div className="flex flex-wrap items-center gap-3">
              {/* From */}
              {coinsLoading ? (
                <div className="h-10 w-32 bg-secondary/60 rounded-xl animate-pulse" />
              ) : (
                <CoinPicker coins={coins} selected={fromCoin} onSelect={selectFromCoin} label="From coin" />
              )}

              <button
                onClick={swapCoins}
                className="w-8 h-8 flex items-center justify-center rounded-full bg-secondary/60 hover:bg-secondary border border-border/50 transition-colors shrink-0"
              >
                <ArrowUpDown size={14} />
              </button>

              {/* To */}
              {coinsLoading ? (
                <div className="h-10 w-32 bg-secondary/60 rounded-xl animate-pulse" />
              ) : (
                <CoinPicker coins={coins} selected={toCoin} onSelect={selectToCoin} label="To coin" />
              )}

            </div>
          </div>

          <div className="bg-card border border-border rounded-xl p-4">
            <label htmlFor="provider-sample-amount" className="mb-1.5 block text-xs text-muted-foreground">
              Quote amount · sample only
            </label>
            <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
              <input
                id="provider-sample-amount"
                type="text"
                inputMode="decimal"
                value={amountIn}
                onChange={(event) => setAmountIn(event.target.value)}
                className="min-w-0 flex-1 bg-transparent font-mono text-sm outline-none"
                aria-describedby="provider-sample-asset"
              />
              <span id="provider-sample-asset" className="shrink-0 text-xs text-muted-foreground">
                {fromCoin?.networkName ?? fromCoin?.network ?? "Select network"}
              </span>
            </div>
          </div>

          <ProviderQuoteDepth
            fromSymbol={fromCoin?.symbol ?? ""}
            fromNetwork={fromCoin?.network ?? null}
            toSymbol={toCoin?.symbol ?? ""}
            toNetwork={toCoin?.network ?? null}
            amount={amountIn}
          />

        </div>

        {/* ── Middle: Order Form ── */}
        <div className="bg-card border border-border rounded-xl overflow-hidden self-start">
          <div className="flex items-center gap-1.5 px-4 py-3 border-b border-border/50">
            <ArrowRight size={13} className="text-primary" />
            <span className="text-xs font-medium">Execution status</span>
          </div>

          <div className="p-4">
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-300">
                <AlertTriangle size={14} />
                Provider execution is disabled
              </div>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                This page compares read-only provider quote samples only. No order can be created until authorization,
                settlement, confirmation, refund and recovery are verified end to end.
              </p>
            </div>
            {/* Keep legacy execution disabled without defeating TypeScript's
                null checks inside this retained, non-executable reference UI. */}
            {Boolean(false) && (
              <div className="mt-3">
            {orderResult ? (
              /* ── Success: show deposit address + tracker ── */
              <div className="space-y-4">
                <div className="flex items-center gap-2 text-green-400 text-sm font-medium">
                  <CheckCircle2 size={16} />
                  Order created successfully
                </div>
                <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 space-y-2">
                  <p className="text-xs text-muted-foreground">Send exactly</p>
                  <p className="font-mono font-bold text-lg text-foreground">
                    {orderResult.deposit_amount} {orderResult.coin_from}
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">to deposit address</p>
                  <div className="flex items-center gap-2 bg-background rounded-lg p-2">
                    <p className="font-mono text-xs flex-1 break-all">{orderResult.deposit}</p>
                    <button
                      onClick={() => navigator.clipboard.writeText(orderResult.deposit)}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      <Copy size={12} />
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    You will receive ≈ <span className="text-foreground font-medium">{orderResult.withdrawal_amount} {orderResult.coin_to}</span>
                  </p>
                  {orderResult.best_venue && (
                    <p className={cn("text-[10px]", VENUE_COLORS[orderResult.best_venue] ?? "text-muted-foreground")}>
                      Routed via {VENUE_LABELS[orderResult.best_venue] ?? orderResult.best_venue}
                    </p>
                  )}
                </div>

                <StatusTracker txId={orderResult.transaction_id} venue={orderResult.best_venue} />

                <button
                  onClick={resetForm}
                  className="w-full py-2 rounded-xl text-sm text-muted-foreground hover:text-foreground border border-border hover:border-foreground/30 transition-colors"
                >
                  Start new exchange
                </button>
              </div>
            ) : (
              /* ── Order form ── */
              <div className="space-y-3">
                {/* Amount in */}
                <div>
                  <label className="text-xs text-muted-foreground mb-1.5 block">You send</label>
                  <div className="flex items-center gap-2 bg-background border border-border rounded-xl px-3 py-2.5">
                    <input
                      type="number"
                      value={amountIn}
                      onChange={e => setAmountIn(e.target.value)}
                      className="flex-1 bg-transparent text-sm font-mono outline-none"
                      placeholder="0.00"
                      min="0"
                      step="any"
                    />
                    {fromCoin && (
                      <div className="flex items-center gap-1.5 text-sm font-medium shrink-0">
                        <CoinLogo symbol={fromCoin.symbol} size={16} />
                        {fromCoin.symbol}
                      </div>
                    )}
                  </div>
                  {quote?.best && (
                    <p className="text-[10px] text-muted-foreground mt-1 pl-1">
                      ≈ {fmtUsd(amountNum * (quote.inputUsdPrice ?? 1))}
                    </p>
                  )}
                </div>

                {/* Arrow */}
                <div className="flex items-center justify-center">
                  <div className="w-px h-4 bg-border" />
                  <ArrowRight size={14} className="text-muted-foreground mx-2" />
                  <div className="w-px h-4 bg-border" />
                </div>

                {/* Estimated out */}
                <div>
                  <label className="text-xs text-muted-foreground mb-1.5 block">You receive (estimated)</label>
                  <div className="flex items-center gap-2 bg-background border border-border rounded-xl px-3 py-2.5">
                    {quoteLoading ? (
                      <div className="flex items-center gap-2 flex-1">
                        <Loader2 size={13} className="animate-spin text-muted-foreground" />
                        <span className="text-sm text-muted-foreground">Calculating…</span>
                      </div>
                    ) : (
                      <span className={cn(
                        "flex-1 text-sm font-mono font-medium",
                        estimatedOut > 0 ? "text-foreground" : "text-muted-foreground"
                      )}>
                        {estimatedOut > 0 ? fmtNum(estimatedOut) : "—"}
                      </span>
                    )}
                    {toCoin && (
                      <div className="flex items-center gap-1.5 text-sm font-medium shrink-0">
                        <CoinLogo symbol={toCoin.symbol} size={16} />
                        {toCoin.symbol}
                      </div>
                    )}
                  </div>
                  {quote?.best && estimatedOut > 0 && (
                    <p className="text-[10px] text-muted-foreground mt-1 pl-1">
                      ≈ {fmtUsd(estimatedOut * (quote.outputUsdPrice ?? 1))}
                      {" · "}
                      Provider fee breakdown unavailable
                    </p>
                  )}
                </div>

                {/* Withdrawal address */}
                <div>
                  <label className="text-xs text-muted-foreground mb-1.5 block">
                    Your {toCoin?.symbol ?? "destination"} address
                  </label>
                  <input
                    type="text"
                    value={withdrawalAddress}
                    onChange={e => setWithdrawalAddress(e.target.value)}
                    placeholder={`Enter ${toCoin?.symbol ?? "destination"} address`}
                    className="w-full bg-background border border-border rounded-xl px-3 py-2.5 text-xs font-mono outline-none focus:border-primary/60 transition-colors"
                  />
                </div>

                {/* Extra ID (for coins that need it, e.g. XRP tag, XMR payment ID) */}
                {(toCoin?.hasExtraId || fromCoin?.hasExtraId) && (
                  <div>
                    <label className="text-xs text-muted-foreground mb-1.5 block">
                      Memo / Tag / Extra ID (if required)
                    </label>
                    <input
                      type="text"
                      value={extraId}
                      onChange={e => setExtraId(e.target.value)}
                      placeholder="Optional extra ID"
                      className="w-full bg-background border border-border rounded-xl px-3 py-2.5 text-xs font-mono outline-none focus:border-primary/60 transition-colors"
                    />
                  </div>
                )}

                {/* Min/max */}
                {quote?.best && (
                  <div className="flex justify-between text-[10px] text-muted-foreground px-1">
                    <span>Min: {quote.best.minAmount != null ? `${fmtNum(quote.best.minAmount)} ${fromCoin?.symbol}` : "—"}</span>
                    <span>Max: {quote.best.maxAmount != null ? `${fmtNum(quote.best.maxAmount)} ${fromCoin?.symbol}` : "—"}</span>
                  </div>
                )}

                {/* Quote error */}
                {quoteError && (
                  <div className="flex items-center gap-2 text-xs text-yellow-400 bg-yellow-400/10 rounded-lg px-3 py-2">
                    <AlertTriangle size={12} />
                    {quoteError}
                  </div>
                )}

                {/* Submit error */}
                {submitError && (
                  <div className="flex items-center gap-2 text-xs text-red-400 bg-red-400/10 rounded-lg px-3 py-2">
                    <AlertTriangle size={12} />
                    {submitError}
                  </div>
                )}

                {/* Submit button */}
                {!address ? (
                  <button
                    onClick={() => openWallet()}
                    className="w-full py-3 rounded-xl text-sm font-semibold bg-gradient-to-r from-red-500 to-primary text-white shadow-md shadow-primary/20 hover:opacity-90 transition-opacity"
                  >
                    Connect Wallet
                  </button>
                ) : (
                  <button
                    onClick={() => {}}
                    disabled={submitting || !quote?.best || !fromCoin || !toCoin || quoteLoading}
                    className={cn(
                      "w-full py-3 rounded-xl text-sm font-semibold transition-all",
                      submitting || !quote?.best || !fromCoin || !toCoin
                        ? "bg-secondary text-muted-foreground cursor-not-allowed"
                        : "bg-gradient-to-r from-primary/80 to-primary text-white shadow-md shadow-primary/20 hover:opacity-90"
                    )}
                  >
                    {submitting ? (
                      <span className="flex items-center justify-center gap-2">
                        <Loader2 size={14} className="animate-spin" />
                        Creating exchange…
                      </span>
                    ) : (
                      <span className="flex items-center justify-center gap-2">
                        <Zap size={14} />
                        Exchange {fromCoin?.symbol ?? ""} → {toCoin?.symbol ?? ""}
                      </span>
                    )}
                  </button>
                )}

                {/* Best venue badge */}
                {quote?.best && (
                  <p className="text-center text-[10px] text-muted-foreground">
                    Best rate via{" "}
                    <span className={cn(VENUE_COLORS[quote.best.venue] ?? "text-primary")}>
                      {VENUE_LABELS[quote.best.venue] ?? quote.best.venue}
                    </span>
                    {" "}out of {quote.all.filter(q => q.canExecute).length} providers
                  </p>
                )}
              </div>
            )}
              </div>
            )}
          </div>
        </div>

        {/* ── Right: Recent history ── */}
        <div className="bg-card border border-border rounded-xl overflow-hidden self-start">
          <div className="flex items-center gap-1.5 px-4 py-3 border-b border-border/50">
            <History size={13} className="text-primary" />
            <span className="text-xs font-medium">Recent Exchanges</span>
          </div>
          <div className="divide-y divide-border/30">
            {history.length === 0 ? (
              <p className="text-center text-xs text-muted-foreground py-8">No exchanges yet</p>
            ) : history.slice(0, 15).map(h => (
              <div key={h.transaction_id} className="px-4 py-3 space-y-1">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <CoinLogo symbol={h.coin_from} size={14} />
                    <ArrowRight size={10} className="text-muted-foreground" />
                    <CoinLogo symbol={h.coin_to} size={14} />
                    <span className="text-xs font-medium ml-0.5">{h.coin_from} → {h.coin_to}</span>
                  </div>
                  <span className={cn("text-[10px] capitalize font-medium", STATUS_COLOR[h.status] ?? "text-muted-foreground")}>
                    {h.status}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                  <span className="font-mono">{fmtNum(h.deposit_amount)} → {fmtNum(h.withdrawal_amount)}</span>
                  <span>{timeAgo(h.createdAt)}</span>
                </div>
                {h.venue && (
                  <span className={cn("text-[10px]", VENUE_COLORS[h.venue] ?? "text-muted-foreground")}>
                    {VENUE_LABELS[h.venue] ?? h.venue}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>

      </div>
    </div>
  );
}
