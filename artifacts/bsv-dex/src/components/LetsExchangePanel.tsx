/**
 * LetsExchangePanel — Native 3-step cross-chain exchange
 *
 * Step 1: Choose amount + coins  (live rate, 10s countdown auto-refresh)
 * Step 2: Enter withdrawal address
 * Step 3: Deposit address + QR code + live status tracking
 *
 * API field mapping (per LetsExchange official docs):
 *   POST /v1/info    → from, to, network_from, network_to, amount → { amount, rate, rate_id, min_amount, max_amount }
 *   POST /v1/transaction → coin_from, coin_to, network_from, network_to, deposit_amount, withdrawal, withdrawal_extra_id, rate_id
 *                       → { transaction_id, deposit, deposit_extra_id, withdrawal_amount, status }
 *   GET  /v1/transaction/{id} → { transaction_id, status, deposit, withdrawal, withdrawal_amount, hash_in, hash_out }
 */

import {
  useState, useEffect, useRef, useMemo, useCallback,
} from "react";
import { QRCodeSVG } from "qrcode.react";
import {
  Search, Loader2, AlertTriangle, X, ChevronDown, ArrowUpDown,
  Zap, CheckCircle2, ChevronLeft, Copy, Check, RefreshCw,
  Clock, Lock, Wallet, Trash2, ArrowRight, History, ExternalLink,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { VENUE_COLORS, VENUE_LABELS } from "@/lib/venues";
import { CoinLogo } from "@/components/CoinLogo";
import { API_BASE } from "@/lib/api";
import { useAccount } from "wagmi";
import { formatUnits } from "viem";
import { useWalletStore } from "@/store/useWalletStore";
import { useEvmBalances } from "@/hooks/useEvmBalances";
import { fetchErc20BalanceRaw, sendEvmTransfer, sendErc20Transfer, switchEvmNetwork, waitForEvmTransaction } from "@/lib/reown";
import { fetchReownSwapCoins, type ReownSwapCoin } from "@/lib/reown-appkit";
import {
  mergeReownSwapCoins, coinSearchMatches, isSameCoinIdentity,
  hasSymbolCollision, swapQuoteEligibility, REOWN_TOKEN_WARNING, ZERO_ADDRESS,
} from "@/lib/reownSwapPairs.mjs";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";
import {
  buildProviderSwapCreateBody, providerSwapCreateProofContext,
  providerSwapStatusProofContext, providerSwapIntentStatusUrl,
  providerSwapErrorMessage, providerSwapFingerprint, PROVIDER_SWAP_DISCLOSURE,
  checkProviderSwapReadiness, resolveProviderSwapIdempotencyLocked, providerSwapExecutableVenue,
  markProviderSwapIdempotency, clearProviderSwapIdempotency,
  loadProviderSwapIdempotency, classifyProviderSwapCreateOutcome,
  validateProviderSwapCreatedResponse, validateProviderSwapAddress,
  providerSwapPrefillAddress, providerSwapMemoRequired,
  providerSwapCoinAssetIdentity, providerSwapFundingToken,
  evaluateHistoricalProviderSwapDeposit,
  PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE,
} from "@/lib/providerSwapFrontend";
import {
  resolveWalletIdentity, senderMatchesOwner, evaluateQuoteValidity,
  pickExactCoin, catalogBalanceMatch,
} from "@/lib/providerSwapIdentity.mjs";

// ─── EVM chain helpers ────────────────────────────────────────────────────────
// Maps LetsExchange / venue network codes → EVM chainId
const LE_NETWORK_CHAIN: Record<string, number> = {
  ETH: 1, ETHEREUM: 1,
  BNB: 56, BSC: 56,
  MATIC: 137, POL: 137, POLYGON: 137,
  AVAXC: 43114, AVAX: 43114, AVALANCHE: 43114,
  ARB: 42161, ARBITRUM: 42161,
  OP: 10, OPT: 10, OPTIMISM: 10,
  BASE: 8453,
  LINEA: 59144,
  SCROLL: 534352,
  ZKSYNC: 324, ZKSYNCERA: 324,
};
// Native token symbol per chainId
const CHAIN_NATIVE: Record<number, string> = {
  1: "ETH", 56: "BNB", 137: "POL", 42161: "ETH",
  10: "ETH", 8453: "ETH", 43114: "AVAX", 59144: "ETH",
  534352: "ETH", 324: "ETH",
};

function decimalToTokenUnits(value: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error("Token precision is unavailable or invalid.");
  }
  const match = value.trim().match(/^(\d+)(?:\.(\d*))?$/);
  if (!match) throw new Error("The deposit amount is invalid.");

  const whole = match[1];
  const fraction = match[2] ?? "";
  if (fraction.slice(decimals).replace(/0/g, "").length > 0) {
    throw new Error(`The deposit amount has more precision than this token supports (${decimals} decimals).`);
  }
  const paddedFraction = fraction.slice(0, decimals).padEnd(decimals, "0");
  const scale = 10n ** BigInt(decimals);
  return BigInt(whole) * scale + BigInt(paddedFraction || "0");
}

// ─── Types ───────────────────────────────────────────────────────────────────

interface LeCoin {
  assetId?: string;
  contractAddress?: string | null;
  identityStatus?: string;
  settlementVerified?: boolean;
  symbol: string; name: string; network: string|null; networkName: string|null;
  image: string|null; hasExtraId: boolean; minAmount: string|null; maxAmount: string|null;
  provider?: "letsexchange" | "simpleswap";
  providerTicker?: string;
  tokenAddress?: string;
  tokenDecimals?: number;
  chainId?: number;
  tokenSource?: "reown";
}

// Response from POST /v1/info (now hybrid — also includes best_venue)
interface Estimate {
  amount: string;           // output amount you'll receive
  rate: string;
  min_amount: string;
  max_amount: string;
  rate_id: string|null;     // use for fixed-rate transaction creation
  rate_id_expired_at: string|null;
  withdrawal_fee: string;
  deposit_min_amount?: string;
  deposit_max_amount?: string;
  best_venue?: string;      // winning venue from meta-router
  min_received?: string|null; // explicit min-received floor, when a venue supplies one
  minReceived?: string|null;
  venue_quotes?: VenueQuote[];
  venue_status?: { venue: string; hasQuote: boolean }[];
  stale?: boolean;          // true when rate is from DB cache (all live APIs failed)
}

interface VenueQuote {
  venue: string;
  rate: string|null;
  output: string;
  minAmount: string|null;
  maxAmount: string|null;
  canExecute: boolean;
}

// Response from POST /v1/transaction (normalised across all venues)
interface OrderResult {
  transaction_id: string;
  status: string;
  deposit: string;              // deposit address
  deposit_extra_id: string|null;
  deposit_amount: string;
  withdrawal_amount: string;
  withdrawal: string;           // recipient address
  coin_from: string;
  coin_to: string;
  coin_from_network: string;
  coin_to_network: string;
  rate?: string;
  best_venue?: string;          // venue that filled this exchange
  idempotency_key?: string;
  owner_wallet?: string;
  asset_from?: string | null;
  asset_to?: string | null;
  quote_expires_at?: number | null;
  checked_at?: number;
  refund_address?: string;
  min_received?: string | null;
  disclosure?: string;
}

// Response from GET /v1/transaction/{id}
interface StatusResult {
  transaction_id: string;
  status: string;
  deposit_amount?: string;
  withdrawal_amount?: string;
  hash_in?: string|null;
  hash_out?: string|null;
  real_deposit_amount?: string;
  real_withdrawal_amount?: string;
}

// History entry — persisted to localStorage
interface HistoryEntry {
  transaction_id: string;
  coin_from:       string;
  coin_to:         string;
  network_from:    string;
  network_to:      string;
  deposit_amount:  string;
  withdrawal_amount: string;
  withdrawal:      string;
  deposit:         string;
  deposit_extra_id: string | null;
  status:          string;
  rate?:           string;
  venue?:          string;
  idempotency_key?: string;
  owner_wallet?:   string;
  asset_from?:     string | null;
  asset_to?:       string | null;
  quote_expires_at?: number | null;
  createdAt:       number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const API = API_BASE;
const RATE_REFRESH = 60;
const LS_KEY = "le_swap_history";

// ─── Module-level coin cache ──────────────────────────────────────────────────
// All panel instances share one fetch so simultaneous mounts don't fire
// multiple requests. The result is kept for 30 min (matching backend TTL).

const COINS_CLIENT_TTL = 5 * 60 * 1000;

let _coinsCache: LeCoin[] | null = null;
let _coinsCacheTs = 0;
let _coinsInflight: Promise<LeCoin[]> | null = null;
const isLiveCatalog = (items: LeCoin[]) => items.some(coin => !!coin.network);

async function fetchCoins(): Promise<LeCoin[]> {
  if (_coinsCache && isLiveCatalog(_coinsCache) && Date.now() - _coinsCacheTs < COINS_CLIENT_TTL) return _coinsCache;
  if (_coinsInflight) return _coinsInflight;
  // FE-R08: canonical catalog only. The retired LetsExchange currencies
  // endpoint returns 410; depending on it (Promise.all + throw) broke the
  // whole picker even when SimpleSwap was healthy.
  _coinsInflight = fetch(`${API}/simpleswap/currencies`)
    .then(async (ssResponse) => {
      if (!ssResponse.ok) throw new Error("Canonical catalog currencies failed");
      const ssData = await ssResponse.json() as LeCoin[];
      const merged = new Map<string, LeCoin>();
      for (const coin of Array.isArray(ssData) ? ssData : []) {
        // CT-10 identity: assetId (ticker+network+contract), never
        // symbol::network — same-symbol distinct contracts stay separate.
        const key = coin.assetId
          ?? `simpleswap:${(coin.network ?? "").toLowerCase()}:${(coin.providerTicker ?? coin.symbol).toLowerCase()}${coin.contractAddress ? `:${coin.contractAddress}` : ""}`;
        if (!merged.has(key)) merged.set(key, { ...coin, provider: "simpleswap" });
      }
      return [...merged.values()];
    })
    .then((coins: LeCoin[]) => {
      if (isLiveCatalog(coins)) {
        _coinsCache = coins;
        _coinsCacheTs = Date.now();
      }
      _coinsInflight = null;
      return coins;
    })
    .catch(err => { _coinsInflight = null; throw err; });
  return _coinsInflight;
}

function mergeReownCoins(base: LeCoin[], reownCoins: ReownSwapCoin[]): LeCoin[] {
  // Identity is chain + contract: distinct contracts sharing a symbol
  // stay separate warned entries, never collapsed by name/symbol.
  return mergeReownSwapCoins(base as never[], reownCoins as never[]) as LeCoin[];
}

function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function saveHistory(entries: HistoryEntry[]) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(entries.slice(0, 50))); } catch {}
}

function addHistoryEntry(order: OrderResult) {
  const entries = loadHistory();
  const entry: HistoryEntry = {
    transaction_id:   order.transaction_id,
    coin_from:        order.coin_from,
    coin_to:          order.coin_to,
    network_from:     order.coin_from_network,
    network_to:       order.coin_to_network,
    deposit_amount:   order.deposit_amount,
    withdrawal_amount: order.withdrawal_amount,
    withdrawal:       order.withdrawal,
    deposit:          order.deposit,
    deposit_extra_id: order.deposit_extra_id,
    status:           order.status ?? "wait",
    rate:             order.rate,
    venue:            order.best_venue ?? "simpleswap",
    idempotency_key:  order.idempotency_key,
    owner_wallet:     order.owner_wallet,
    asset_from:       order.asset_from ?? null,
    asset_to:         order.asset_to ?? null,
    quote_expires_at: order.quote_expires_at ?? null,
    createdAt:        Date.now(),
  };
  // deduplicate by transaction_id
  const filtered = entries.filter(e => e.transaction_id !== entry.transaction_id);
  saveHistory([entry, ...filtered]);
}

function fmtNum(n: string|number|null|undefined, maxDec = 8): string {
  if (n == null || n === "") return "–";
  const v = parseFloat(String(n));
  if (!isFinite(v) || isNaN(v)) return "–";
  if (v === 0) return "0";
  const abs = Math.abs(v);
  // Choose decimal places by magnitude — never show more than maxDec
  const dec = abs >= 1000 ? 2
    : abs >= 1    ? Math.min(maxDec, 4)
    : abs >= 0.01 ? Math.min(maxDec, 6)
    : Math.min(maxDec, 8);
  return v.toFixed(dec).replace(/\.?0+$/, "");
}
function shortAddr(a: string) { return a.length <= 16 ? a : `${a.slice(0, 8)}…${a.slice(-6)}`; }

// Status labels — covers LetsExchange, ChangeNOW, StealthEX, SimpleSwap, Changelly
const STATUS_LABEL: Record<string, string> = {
  // waiting for deposit
  wait:         "Waiting for deposit",
  waiting:      "Waiting for deposit",
  pending:      "Pending",
  // confirming
  confirmation: "Confirming deposit",
  confirming:   "Confirming deposit",
  confirmed:    "Deposit confirmed",
  // in progress
  exchanging:   "Processing",
  exchange:     "Processing",
  // sending
  sending:      "Sending funds",
  send:         "Sending funds",
  // terminal — success
  finished:     "Complete",
  success:      "Complete",
  done:         "Complete",
  // terminal — failure
  failed:       "Failed",
  error:        "Failed",
  expired:      "Expired",
  overdue:      "Overdue",
  // terminal — refund
  refunded:     "Refunded",
  refund:       "Refunded",
};
const STATUS_COLOR: Record<string, string> = {
  wait:         "text-yellow-400",
  waiting:      "text-yellow-400",
  pending:      "text-yellow-400",
  confirmation: "text-blue-400",
  confirming:   "text-blue-400",
  confirmed:    "text-blue-400",
  exchanging:   "text-blue-400",
  exchange:     "text-blue-400",
  sending:      "text-blue-400",
  send:         "text-blue-400",
  finished:     "text-emerald-400",
  success:      "text-emerald-400",
  done:         "text-emerald-400",
  failed:       "text-red-400",
  error:        "text-red-400",
  expired:      "text-orange-400",
  overdue:      "text-orange-400",
  refunded:     "text-orange-400",
  refund:       "text-orange-400",
};
const DONE_STATUSES = new Set(["finished", "success", "done", "failed", "error", "overdue", "expired", "refunded", "refund"]);

// ─── CoinPicker ───────────────────────────────────────────────────────────────

function CoinPicker({ coins, selected, onChange, exclude, compact, onOpen, supplementalLoading }: {
  coins: LeCoin[]; selected: LeCoin|null; onChange: (c: LeCoin) => void; exclude?: LeCoin|null; compact?: boolean;
  onOpen?: () => void;
  supplementalLoading?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (open) setTimeout(() => inputRef.current?.focus(), 50); else setQ(""); }, [open]);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  const filtered = useMemo(() => {
    const qq = q.toLowerCase().trim();
    // Exclude only the identical chain+contract asset; the same symbol
    // on another chain/contract is a legitimate pair leg.
    const list = exclude ? coins.filter(c => !isSameCoinIdentity(c, exclude)) : coins;
    const matches = !qq ? list : list.filter(c => coinSearchMatches(c, qq));
    // Put a native-network entry (BTC on btc, ETH on eth) before a
    // networkless catalog fallback for the same symbol.
    return qq ? matches.sort((a, b) => {
      const aNative = a.network?.toUpperCase() === a.symbol;
      const bNative = b.network?.toUpperCase() === b.symbol;
      return Number(bNative) - Number(aNative);
    }) : matches;
  }, [coins, q, exclude]);
  const visibleCoins = useMemo(() => {
    if (q.trim()) return filtered.slice(0, 100);
    const reownCoins = filtered.filter(coin => coin.tokenSource === "reown").slice(0, 30);
    const otherCoins = filtered.filter(coin => coin.tokenSource !== "reown").slice(0, reownCoins.length ? 70 : 100);
    return [...otherCoins, ...reownCoins];
  }, [filtered, q]);
  const isSelectedCoin = (coin: LeCoin) =>
    selected?.symbol === coin.symbol &&
    selected?.network === coin.network &&
    selected?.provider === coin.provider &&
    selected?.tokenAddress === coin.tokenAddress;

  return (
    <div className="relative" ref={panelRef}>
      {compact ? (
        /* Compact pill trigger — coin logo + symbol + chevron */
        <button type="button" onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onOpen?.();
        }}
          className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-secondary border border-border/60 hover:border-border transition-colors shrink-0">
          {selected ? (
            <>
              <CoinLogo symbol={selected.symbol} imageUrl={selected.image ?? undefined} size={20} />
              <span className="font-bold text-sm text-foreground">{selected.symbol}</span>
            </>
          ) : (
            <span className="text-muted-foreground text-sm">Select</span>
          )}
          <ChevronDown className="w-3.5 h-3.5 text-muted-foreground/60" />
        </button>
      ) : (
        <button type="button" onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onOpen?.();
        }}
          className="flex items-center gap-2 w-full px-3 py-3 rounded-xl bg-muted/60 border border-border/40 hover:border-border/60 transition-colors text-left">
          {selected ? (
            <>
              <CoinLogo symbol={selected.symbol} imageUrl={selected.image ?? undefined} size={28} />
              <div className="flex-1 min-w-0">
                <p className="font-bold text-sm leading-tight">{selected.symbol}</p>
                <p className="text-[11px] text-muted-foreground leading-tight truncate">{selected.networkName ?? selected.network ?? selected.name}</p>
              </div>
            </>
          ) : (
            <span className="text-muted-foreground text-sm flex-1">Select coin</span>
          )}
          <ChevronDown className="w-4 h-4 text-muted-foreground/60 shrink-0" />
        </button>
      )}

      {open && (
        <div className={cn("absolute z-50 top-full mt-1 w-72 bg-card border border-border/50 rounded-2xl shadow-2xl overflow-hidden flex flex-col", compact ? "right-0" : "left-0")} style={{ maxHeight: 340 }}>
          <div className="p-2.5 border-b border-border/40 flex items-center gap-2">
            <Search className="w-3.5 h-3.5 text-muted-foreground/60 shrink-0" />
            <input ref={inputRef} placeholder={`Search ${coins.length.toLocaleString()} coins, chain or contract…`} value={q}
              onChange={e => setQ(e.target.value)}
              className="flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground/40 text-foreground" />
            {q && <button type="button" onClick={() => setQ("")}><X className="w-3.5 h-3.5 text-muted-foreground/60 hover:text-foreground" /></button>}
            <button type="button" onClick={() => setOpen(false)}><X className="w-3.5 h-3.5 text-muted-foreground/60 hover:text-foreground" /></button>
          </div>
          <div className="overflow-y-auto flex-1 py-1">
            {filtered.length === 0 ? <p className="text-xs text-muted-foreground/60 text-center py-6">No coins found</p> : (
              visibleCoins.map(c => (
                <button type="button" key={c.assetId ?? `${c.provider ?? c.tokenSource ?? "simpleswap"}::${c.providerTicker ?? c.symbol}::${c.network ?? ""}::${c.contractAddress ?? c.tokenAddress ?? ""}`}
                  onClick={() => { onChange(c); setOpen(false); }}
                  className={cn("w-full flex items-center gap-3 px-3 py-2.5 hover:bg-muted/30 transition-colors text-left",
                    isSelectedCoin(c) && "bg-muted/30")}>
                  <CoinLogo symbol={c.symbol} imageUrl={c.image ?? undefined} size={28} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold leading-tight text-foreground">{c.symbol}</p>
                    <p className="text-[10px] text-muted-foreground leading-tight truncate">
                      {c.name}{c.networkName ? ` · ${c.networkName}` : ""}
                      {c.tokenAddress ? ` · ${shortAddr(c.tokenAddress)}` : ""}
                    </p>
                    <p className="text-[9px] leading-tight">
                      {c.tokenSource === "reown"
                        ? <span className="text-amber-400">Reown list · unverified{hasSymbolCollision(c, coins) ? " · same symbol as another token — check contract" : ""}</span>
                        : <span className="text-muted-foreground/70">Provider catalog · quote comparison, execution gated</span>}
                    </p>
                    {c.tokenSource === "reown" && (
                      <p className="text-[10px] text-amber-400/80 leading-tight truncate">
                        Wallet token · Provider route not verified{c.tokenAddress ? ` · ${c.tokenAddress.slice(0, 6)}…${c.tokenAddress.slice(-4)}` : ""}
                      </p>
                    )}
                  </div>
                  {isSelectedCoin(c) && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                </button>
              ))
            )}
          </div>
          <div className="px-3 py-1.5 border-t border-border/40 text-[10px] text-muted-foreground/60 text-center">
            {visibleCoins.length.toLocaleString()} shown of {filtered.length.toLocaleString()} matches · {coins.length.toLocaleString()} coins
            {supplementalLoading ? " · loading Reown coins…" : ""}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── CopyButton ───────────────────────────────────────────────────────────────

function CopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { navigator.clipboard.writeText(text).catch(() => {}); setCopied(true); setTimeout(() => setCopied(false), 1500); };
  return (
    <button type="button" onClick={copy}
      className={cn("p-1.5 rounded-lg transition-colors", copied ? "text-emerald-400" : "text-muted-foreground hover:text-muted-foreground/80", className)}>
      {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
    </button>
  );
}

// ─── Countdown ────────────────────────────────────────────────────────────────

function Countdown({ seconds, onEnd }: { seconds: number; onEnd: () => void }) {
  const [t, setT] = useState(seconds);
  useEffect(() => {
    setT(seconds);
    const iv = setInterval(() => setT(p => { if (p <= 1) { clearInterval(iv); onEnd(); return 0; } return p - 1; }), 1000);
    return () => clearInterval(iv);
  }, [seconds, onEnd]);
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground/70">
      <RefreshCw className="w-3 h-3" /> {t}s
    </span>
  );
}

// ─── Step 1: Amount ───────────────────────────────────────────────────────────

function StepAmount({ coins, onContinue, initialFrom, initialTo, initialFromNetwork, initialToNetwork, walletAddress, forceVenue, onLoadReownCoins, reownCoinsLoading, executionReady }: {
  coins: LeCoin[];
  onContinue: (from: LeCoin, to: LeCoin, amount: string, estimate: Estimate|null) => void;
  initialFrom?: string;
  initialTo?: string;
  initialFromNetwork?: string;
  initialToNetwork?: string;
  walletAddress?: string | null;
  forceVenue?: string;
  onLoadReownCoins: () => void;
  reownCoinsLoading: boolean;
  executionReady: boolean;
}) {
  const [fromCoin, setFromCoin] = useState<LeCoin|null>(null);
  const [toCoin,   setToCoin]   = useState<LeCoin|null>(null);
  const [amount,   setAmount]   = useState("");
  const [estimate, setEstimate] = useState<Estimate|null>(null);
  const [selectedVenue, setSelectedVenue] = useState<string|null>(null);
  const [estLoading, setEstLoading] = useState(false);
  const [estError,   setEstError]   = useState<string|null>(null);
  const [quoteOnlyNotice, setQuoteOnlyNotice] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  // ── Smart router state ───────────────────────────────────────────────────
  const [routeSource,  setRouteSource]  = useState<"internal"|"letsexchange"|null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError,   setRouteError]   = useState(false);
  const routeTimerRef = useRef<ReturnType<typeof setTimeout>|null>(null);
  const routeControllerRef = useRef<AbortController|null>(null);
  const routeRequestIdRef = useRef(0);
  const estimateControllerRef = useRef<AbortController|null>(null);
  const estimateRequestIdRef = useRef(0);

  // Real on-chain EVM balance for the "from" coin
  // useAccount (wagmi) is the authoritative source for the connected chain ID,
  // covering WalletConnect, injected, and all external wallet providers.
  const { chainId: wagmiChainId, address: wagmiAddress } = useAccount();
  const { chainId: storeChainId, address: storeAddress, balance: nativeBal } = useWalletStore();
  const effectiveChainId = wagmiChainId ?? storeChainId ?? null;
  // High-1: one wallet identity. Distinct wagmi/store/prop addresses
  // fail closed (no balance, no MAX) until sources agree.
  const walletIdentity = resolveWalletIdentity({ wagmi: wagmiAddress, store: storeAddress, prop: walletAddress });
  const effectiveAddress = walletIdentity.address;

  const sourceChainId = fromCoin
    ? LE_NETWORK_CHAIN[String(fromCoin.network ?? fromCoin.providerTicker ?? fromCoin.symbol).toUpperCase()] ?? null
    : null;
  const activeWalletMatchesSource = sourceChainId !== null && effectiveChainId === sourceChainId;

  // Read the selected asset on its own network. EVM addresses are shared across
  // EVM chains, so the active wallet network should not hide its source-chain balance.
  const { balances: evmBalances, loading: evmBalancesLoading } = useEvmBalances(effectiveAddress, sourceChainId);

  // Reown-listed token balance is read by exact chain + contract, never
  // by symbol (a fake token must not inherit the real token's balance).
  const [reownTokenBal, setReownTokenBal] = useState<number|null>(null);
  const [reownTokenBalLoading, setReownTokenBalLoading] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setReownTokenBal(null);
    if (!fromCoin || fromCoin.tokenSource !== "reown" || !effectiveAddress ||
        sourceChainId === null || !fromCoin.tokenAddress ||
        fromCoin.tokenAddress.toLowerCase() === ZERO_ADDRESS ||
        !Number.isInteger(fromCoin.tokenDecimals)) {
      setReownTokenBalLoading(false);
      return;
    }
    setReownTokenBalLoading(true);
    fetchErc20BalanceRaw(effectiveAddress, fromCoin.tokenAddress, sourceChainId)
      .then(raw => { if (!cancelled) setReownTokenBal(Number(formatUnits(raw, fromCoin.tokenDecimals!))); })
      .catch(() => { if (!cancelled) setReownTokenBal(null); })
      .finally(() => { if (!cancelled) setReownTokenBalLoading(false); });
    return () => { cancelled = true; };
  }, [fromCoin, effectiveAddress, sourceChainId]);

  // Resolve the available balance: native token (e.g. ETH) or ERC-20 token
  const availBal = useMemo(() => {
    if (!fromCoin || !effectiveAddress || sourceChainId === null) return null;
    if (fromCoin.tokenSource === "reown" &&
        fromCoin.tokenAddress?.toLowerCase() !== ZERO_ADDRESS) {
      return reownTokenBal;
    }
    const sym = fromCoin.symbol.toUpperCase();
    // High-5: exact contract identity only, never symbol — a fake
    // same-symbol token must not inherit the real balance/MAX.
    if (evmBalances.length > 0) {
      const match = catalogBalanceMatch(evmBalances, fromCoin, {
        chainId: sourceChainId, nativeSymbol: CHAIN_NATIVE[sourceChainId] ?? null,
      });
      if (match) return Math.max(0, match.amount);
    }
    // Fallback: wallet store native balance string (e.g. "0.0121")
    if (activeWalletMatchesSource && nativeBal != null && nativeBal !== "") {
      const nativeSym = CHAIN_NATIVE[sourceChainId];
      if (sym === nativeSym) {
        const v = parseFloat(nativeBal);
        return isNaN(v) ? null : v;
      }
    }
    return null;
  }, [fromCoin, effectiveAddress, evmBalances, nativeBal, sourceChainId, activeWalletMatchesSource, reownTokenBal]);

  // Pre-select coins — use initialFrom/initialTo when provided, else BTC → BSV
  useEffect(() => {
    if (!coins.length) return;

    // High-4: exact chain from the header; symbol-only ambiguity
    // selects nothing instead of the first/native wrong-chain row.
    if (!fromCoin) {
      const c = initialFrom
        ? pickExactCoin(coins, initialFrom, initialFromNetwork ?? null)
        : pickExactCoin(coins, "BTC", "BTC");
      if (c) setFromCoin(c);
    }
    if (!toCoin) {
      const c = initialTo
        ? pickExactCoin(coins, initialTo, initialToNetwork ?? null)
        : pickExactCoin(coins, "BSV", "BSV") ?? pickExactCoin(coins, "ETH", "ETH");
      if (c) setToCoin(c);
    }
  }, [coins, initialFrom, initialTo, initialFromNetwork, initialToNetwork, fromCoin, toCoin]);

  useEffect(() => {
    setSelectedVenue(null);
    setQuoteOnlyNotice(false);
  }, [fromCoin?.symbol, fromCoin?.network, fromCoin?.provider, fromCoin?.tokenAddress, toCoin?.symbol, toCoin?.network, toCoin?.provider, toCoin?.tokenAddress, amount, forceVenue]);

  // Live rate fetch using correct API fields
  const fetchEstimate = useCallback(async () => {
    estimateControllerRef.current?.abort();
    estimateControllerRef.current = null;
    const requestId = ++estimateRequestIdRef.current;
    if (!fromCoin || !toCoin || !amount || parseFloat(amount) <= 0) {
      setEstimate(null);
      setEstError(null);
      setEstLoading(false);
      return;
    }
    const eligibility = swapQuoteEligibility(fromCoin, toCoin);
    if (!eligibility.quotable) {
      // A8 has no provider listing; Reown-listed contracts have no
      // verified provider route. Never price either by symbol.
      setEstimate(null);
      setEstLoading(false);
      setEstError(eligibility.reason);
      return;
    }
    const controller = new AbortController();
    estimateControllerRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    setEstLoading(true); setEstError(null);
    setEstimate(null);
    try {
      const simpleSwapSelected = fromCoin.provider === "simpleswap" || toCoin.provider === "simpleswap";
      const effectiveVenue = simpleSwapSelected ? "simpleswap" : forceVenue;
      const r = await fetch(`${API}/letsexchange/estimate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          from:         fromCoin.symbol,
          to:           toCoin.symbol,
          network_from: fromCoin.network,
          network_to:   toCoin.network,
          amount:       parseFloat(amount),
          float:        true,
          ...(effectiveVenue ? { force_venue: effectiveVenue } : {}),
          ...(fromCoin.providerTicker ? { provider_ticker_from: fromCoin.providerTicker } : {}),
          ...(toCoin.providerTicker ? { provider_ticker_to: toCoin.providerTicker } : {}),
        }),
      });
      const d = await r.json();
      if (requestId !== estimateRequestIdRef.current) return;
      if (!r.ok) {
        if (d.code === "LE_KEY_NOT_CONFIGURED") {
          setEstError("Cross-chain exchange is temporarily unavailable. Please try again later or contact support.");
        } else if (d.error === "below_minimum" && d.min_amount) {
          // Pair is supported but amount is below the minimum — surface the
          // minimum so the UI can show "Min: X" and let the user tap to fill it.
          setEstimate({
            amount:             "0",
            rate:               "0",
            min_amount:         d.min_amount,
            max_amount:         "",
            rate_id:            null,
            rate_id_expired_at: null,
            withdrawal_fee:     "0",
          } as Estimate);
          setEstError(null);
        } else {
          setEstError(d.error ?? "Rate unavailable");
        }
        if (d.error !== "below_minimum") setEstimate(null);
      } else { setEstimate(d as Estimate); }
    } catch (err) {
      if (requestId === estimateRequestIdRef.current) {
        setEstimate(null);
        setEstError((err as Error)?.name === "AbortError"
          ? "Quote timed out. Please try again."
          : "Network error");
      }
    } finally {
      window.clearTimeout(timeout);
      if (requestId === estimateRequestIdRef.current) {
        estimateControllerRef.current = null;
        setEstLoading(false);
      }
    }
  }, [fromCoin, toCoin, amount, forceVenue]);

  useEffect(() => {
    const debounce = window.setTimeout(() => { void fetchEstimate(); }, 350);
    return () => {
      window.clearTimeout(debounce);
      estimateRequestIdRef.current += 1;
      estimateControllerRef.current?.abort();
      estimateControllerRef.current = null;
    };
  }, [fetchEstimate, refreshKey]);

  // ── Debounced smart-route check ──────────────────────────────────────────
  useEffect(() => {
    if (routeTimerRef.current) clearTimeout(routeTimerRef.current);
    routeControllerRef.current?.abort();
    routeControllerRef.current = null;
    const requestId = ++routeRequestIdRef.current;
    const amt = parseFloat(amount);
    if (!fromCoin || !toCoin || !amount || !isFinite(amt) || amt <= 0) {
      setRouteSource(null); setRouteError(false); setRouteLoading(false); return;
    }
    setRouteLoading(true); setRouteError(false);
    routeTimerRef.current = setTimeout(async () => {
      const controller = new AbortController();
      routeControllerRef.current = controller;
      const timeout = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const r = await fetch(`${API}/swap/route`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({ assetIn: fromCoin.symbol, assetOut: toCoin.symbol, amountIn: amt }),
        });
        const d = await r.json();
        if (requestId !== routeRequestIdRef.current) return;
        if (r.ok && d.source) {
          setRouteSource(d.source as "internal"|"letsexchange");
          setRouteError(false);
        } else {
          setRouteSource(null); setRouteError(true);
        }
      } catch {
        if (requestId === routeRequestIdRef.current) {
          setRouteSource(null); setRouteError(true);
        }
      } finally {
        window.clearTimeout(timeout);
        if (requestId === routeRequestIdRef.current) {
          routeControllerRef.current = null;
          setRouteLoading(false);
        }
      }
    }, 600);
    return () => {
      if (routeTimerRef.current) clearTimeout(routeTimerRef.current);
      routeRequestIdRef.current += 1;
      routeControllerRef.current?.abort();
      routeControllerRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromCoin?.symbol, fromCoin?.network, fromCoin?.tokenAddress, toCoin?.symbol, toCoin?.network, toCoin?.tokenAddress, amount]);

  const sortedVenueQuotes = useMemo(
    () => [...(estimate?.venue_quotes ?? [])].sort(
      (a, b) => (parseFloat(b.output) || 0) - (parseFloat(a.output) || 0),
    ),
    [estimate?.venue_quotes],
  );
  const supplierRows = useMemo(() => {
    const quotesByVenue = new Map(sortedVenueQuotes.map(quote => [quote.venue, quote]));
    const venues = new Set([
      ...(estimate?.venue_status ?? []).map(status => status.venue),
      ...sortedVenueQuotes.map(quote => quote.venue),
    ]);
    return [...venues]
      .map(venue => ({ venue, quote: quotesByVenue.get(venue) ?? null }))
      .sort((a, b) => {
        if (a.quote && b.quote) return (parseFloat(b.quote.output) || 0) - (parseFloat(a.quote.output) || 0);
        if (a.quote) return -1;
        if (b.quote) return 1;
        return (VENUE_LABELS[a.venue] ?? a.venue).localeCompare(VENUE_LABELS[b.venue] ?? b.venue);
      });
  }, [estimate?.venue_status, sortedVenueQuotes]);
  const executableQuotes = sortedVenueQuotes.filter(
    quote => quote.canExecute && Number.isFinite(parseFloat(quote.output)) && parseFloat(quote.output) > 0,
  );
  // High-3: stale / quote-only / retired / expired estimates are not
  // valid quotes; a selected venue that stops executing never falls
  // back silently to another venue.
  const quoteValidity = evaluateQuoteValidity(estimate, { selectedVenue });
  const activeQuote = quoteValidity.valid ? quoteValidity.activeQuote : null;
  const bestOutputQuote = evaluateQuoteValidity(estimate).activeQuote;
  const activeEstimate: Estimate|null = estimate && activeQuote
    ? {
        ...estimate,
        amount: activeQuote.output,
        rate: activeQuote.rate ?? (
          parseFloat(amount) > 0
            ? String(parseFloat(activeQuote.output) / parseFloat(amount))
            : estimate.rate
        ),
        min_amount: activeQuote.minAmount ?? "",
        max_amount: activeQuote.maxAmount ?? "",
        best_venue: activeQuote.venue,
        rate_id: activeQuote.venue === "letsexchange" ? estimate.rate_id : null,
        rate_id_expired_at: activeQuote.venue === "letsexchange" ? estimate.rate_id_expired_at : null,
      }
    : estimate;

  // A live estimate with a positive output is proof the amount is accepted by at least one venue.
  const estimateValid = quoteValidity.valid && activeEstimate !== null && parseFloat(activeEstimate.amount) > 0;

  // Prefer the current quote's minimum; use catalog metadata when a quote omits it.
  const liveMinAmt = activeEstimate?.min_amount ? parseFloat(activeEstimate.min_amount) : null;
  const catalogMinAmt = fromCoin?.minAmount ? parseFloat(fromCoin.minAmount) : null;
  const minAmt = liveMinAmt !== null && Number.isFinite(liveMinAmt) && liveMinAmt > 0
    ? liveMinAmt
    : catalogMinAmt !== null && Number.isFinite(catalogMinAmt) && catalogMinAmt > 0
      ? catalogMinAmt
      : null;
  // Only use live max_amount from the estimate response.
  // Static coin-list maxAmount values are unreliable (e.g. 282994 ETH) and must not be shown.
  const maxAmtRaw = activeEstimate?.max_amount ? parseFloat(activeEstimate.max_amount) : null;
  // Hide max if it is astronomically large (> 10 000 of any coin) — it means "no real cap"
  const providerMaxAmt = (maxAmtRaw !== null && maxAmtRaw > 0 && maxAmtRaw < 10_000) ? maxAmtRaw : null;
  const maxCandidates = [providerMaxAmt, availBal].filter((value): value is number => value !== null);
  const maxAmt = maxCandidates.length ? Math.min(...maxCandidates) : null;
  const numAmt = amount !== "" ? parseFloat(amount) : null;

  // Quick-fill helpers; MAX is capped by both the provider limit and the
  // connected wallet's matching on-chain balance when that balance is known.
  const applyPct = (pct: number) => {
    if (availBal === null || availBal <= 0) return;
    const percentageAmount = (availBal * pct) / 100;
    const val = providerMaxAmt !== null ? Math.min(percentageAmount, providerMaxAmt) : percentageAmount;
    setAmount(val > 0 ? val.toFixed(18).replace(/\.?0+$/, "") : "");
    setEstimate(null);
  };
  const applyMin = () => {
    if (minAmt === null) return;
    setAmount(minAmt.toFixed(18).replace(/\.?0+$/, ""));
    setEstimate(null);
  };
  const applyMax = () => {
    if (maxAmt === null || maxAmt <= 0) return;
    setAmount(maxAmt.toFixed(18).replace(/\.?0+$/, ""));
    setEstimate(null);
  };

  // Suppress below/above errors while the estimate is loading — it may prove the amount valid
  // by routing to a venue with a lower minimum.
  const belowMin = !estLoading && !estimateValid && minAmt !== null && numAmt !== null && numAmt < minAmt;
  const aboveMax = !estLoading && maxAmt !== null && numAmt !== null && numAmt > maxAmt;
  const balanceTooLowForMin = availBal !== null && minAmt !== null && availBal < minAmt;

  // rate_id_expired_at from LE API is a Unix timestamp in seconds — multiply by 1000 to get ms
  const rateIdExpiresMs = activeEstimate?.rate_id_expired_at ? parseInt(activeEstimate.rate_id_expired_at) * 1000 : null;
  const rateSecondsLeft = rateIdExpiresMs ? Math.max(0, Math.round((rateIdExpiresMs - Date.now()) / 1000)) : RATE_REFRESH;

  // EX-02: a valid quote is comparison evidence only. Execution
  // additionally requires the server readiness gate; while gated the
  // panel is genuinely quote-only and never enters the address /
  // signing / deposit flow.
  const hasValidQuote = Boolean(fromCoin && toCoin && numAmt && numAmt > 0 && estimateValid && !estLoading && !belowMin && !aboveMax);
  const canCreateExchange = hasValidQuote && executionReady && quoteValidity.executable;
  const canContinue = hasValidQuote;

  return (
    <div className="flex flex-col gap-2">
      {walletIdentity.conflict && (
        <div className="rounded-xl bg-red-500/10 border border-red-500/30 p-3 text-xs text-red-300">
          Wallet identity mismatch: connected wallet sources disagree. Balances and swap creation are paused until they show the same wallet. No order was created.
        </div>
      )}

      {/* ── You Send card ── */}
      <div className="rounded-2xl bg-secondary/60 border border-border/50 px-4 pt-3 pb-4">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs text-muted-foreground">{executionReady ? "You Send" : "You would send (quote only)"}</span>
          {fromCoin && (
            <span className="text-xs text-muted-foreground truncate max-w-[140px]">
              {fromCoin.networkName ?? fromCoin.network ?? fromCoin.name}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <input type="number" min="0" placeholder="0.0" value={amount}
            onChange={e => setAmount(e.target.value)}
            className="flex-1 bg-transparent text-[2.2rem] font-semibold text-foreground outline-none placeholder:text-muted-foreground/30 min-w-0 leading-none py-1" />
          <CoinPicker compact coins={coins} selected={fromCoin} onChange={c => { setFromCoin(c); setEstimate(null); }} exclude={toCoin} onOpen={onLoadReownCoins} supplementalLoading={reownCoinsLoading} />
        </div>
        {/* Wallet balance and spend limits */}
        {fromCoin && (
          <div className="mt-3 pt-2 border-t border-border/40 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-muted-foreground">Available balance</span>
              <span className={cn("text-right", availBal !== null ? "text-foreground" : "text-muted-foreground/70")}>
                {!effectiveAddress ? "Connect wallet to view" :
                 sourceChainId === null ? `Connect a ${fromCoin.networkName ?? fromCoin.network ?? fromCoin.symbol} wallet` :
                 (evmBalancesLoading || reownTokenBalLoading) && availBal === null ? "Loading on-chain balance…" :
                 availBal !== null ? `${fmtNum(availBal, 8)} ${fromCoin.symbol} · ${activeWalletMatchesSource ? "on-chain" : `switch to ${fromCoin.networkName ?? fromCoin.network ?? fromCoin.symbol} to send`}` :
                 "Balance unavailable"}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {availBal !== null && availBal > 0 && ([25, 50, 75] as const).map(pct => (
                <button key={pct} type="button" onClick={() => applyPct(pct)}
                  className="flex-1 px-2 py-1 rounded-md text-[10px] font-bold border bg-muted/40 border-border/40 text-muted-foreground hover:border-primary/30 hover:text-primary transition-colors">
                  {pct}%
                </button>
              ))}
              <button type="button" disabled={minAmt === null} onClick={applyMin}
                title={minAmt === null ? "Minimum amount unavailable" : `Set minimum: ${fmtNum(minAmt)} ${fromCoin.symbol}`}
                className="flex-1 px-2 py-1 rounded-md text-[10px] font-bold border bg-muted/40 border-border/40 text-muted-foreground hover:border-primary/30 hover:text-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                MIN
              </button>
              <button type="button" disabled={maxAmt === null || maxAmt <= 0} onClick={applyMax}
                title={maxAmt === null ? "Maximum amount unavailable" : `Set maximum: ${fmtNum(maxAmt)} ${fromCoin.symbol}`}
                className="flex-1 px-2 py-1 rounded-md text-[10px] font-bold border bg-primary/10 border-primary/30 text-primary hover:bg-primary/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                MAX
              </button>
            </div>
            {(minAmt !== null || maxAmt !== null) && (
              <div className="flex items-center justify-between gap-2 text-[9px] text-muted-foreground/70">
                {minAmt !== null && <span>Min {fmtNum(minAmt, 8)} {fromCoin.symbol}</span>}
                {maxAmt !== null && <span className="text-right">Max {fmtNum(maxAmt, 8)} {fromCoin.symbol}</span>}
              </div>
            )}
            {balanceTooLowForMin && (
              <p className="text-[10px] leading-relaxed text-amber-400">
                Wallet balance is below the minimum swap amount ({fmtNum(minAmt)} {fromCoin.symbol}).
              </p>
            )}
            {sourceChainId !== null && availBal !== null && maxAmt !== null && numAmt !== null && numAmt > availBal && (
              <p className="text-[10px] text-amber-400">Amount exceeds your available on-chain balance.</p>
            )}
            {effectiveAddress && sourceChainId !== null && CHAIN_NATIVE[sourceChainId] === fromCoin.symbol.toUpperCase() && (
              <p className="text-[10px] text-muted-foreground/60">Leave enough {fromCoin.symbol} for the network fee when sending.</p>
            )}
          </div>
        )}
        {fromCoin?.tokenSource === "reown" && (
          <p className="mt-2 text-[10px] leading-relaxed text-amber-400">
            {REOWN_TOKEN_WARNING} Contract: <span className="font-mono">{fromCoin.tokenAddress}</span>
            {fromCoin.chainId ? ` · chain ${fromCoin.chainId}` : ""}
          </p>
        )}
        {/* Min/max hints */}
        {(belowMin || aboveMax) && fromCoin && (
          <div className="flex items-center gap-3 text-xs mt-1.5 text-red-400">
            {belowMin && minAmt !== null && (
              <button type="button" onClick={() => setAmount(fmtNum(minAmt, 8))}
                className="flex items-center gap-1 hover:opacity-70">
                Min: <span className="font-mono underline underline-offset-2">{fmtNum(minAmt)} {fromCoin.symbol}</span>
              </button>
            )}
            {aboveMax && maxAmt !== null && (
              <button type="button" onClick={() => setAmount(fmtNum(maxAmt, 8))}
                className="flex items-center gap-1 hover:opacity-70">
                Max: <span className="font-mono underline underline-offset-2">{fmtNum(maxAmt, 7)} {fromCoin.symbol}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* ── Swap icon ── */}
      <div className="flex justify-center">
        <button type="button"
          onClick={() => { const t = fromCoin; setFromCoin(toCoin); setToCoin(t); setEstimate(null); setAmount(""); }}
          className="w-8 h-8 rounded-full bg-card border border-border/60 flex items-center justify-center shadow-sm hover:border-primary/50 hover:bg-primary/10 transition-all active:scale-95">
          <RefreshCw className="w-3.5 h-3.5 text-muted-foreground" />
        </button>
      </div>

      {/* ── You Get card ── */}
      <div className="rounded-2xl bg-secondary/60 border border-border/50 px-4 pt-3 pb-4">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs text-muted-foreground">{executionReady ? "You Get" : "You would get (quoted)"}</span>
          <div className="flex items-center gap-2">
            {toCoin && (
              <span className="text-xs text-muted-foreground truncate max-w-[120px]">
                {toCoin.networkName ?? toCoin.network ?? toCoin.name}
              </span>
            )}
            {activeEstimate && (
              <Countdown key={`${refreshKey}-${activeEstimate.rate_id ?? ""}`}
                seconds={Math.min(rateSecondsLeft, RATE_REFRESH)}
                onEnd={() => setRefreshKey(k => k + 1)} />
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex-1 text-[2.2rem] font-semibold leading-none py-1 tabular-nums">
            {estLoading && !activeEstimate ? (
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground/40" />
            ) : activeEstimate ? (
              <span className={cn("text-emerald-400", estLoading && "opacity-60")}>
                ≈{fmtNum(activeEstimate.amount, 8)}
                {estLoading && <Loader2 className="w-3 h-3 animate-spin inline ml-1.5 text-muted-foreground/40" />}
              </span>
            ) : estError ? (
              <span className="text-red-400/70 text-sm">{estError.length < 40 ? estError : "No route"}</span>
            ) : (
              <span className="text-muted-foreground/20">0.0</span>
            )}
          </div>
          <CoinPicker compact coins={coins} selected={toCoin} onChange={c => { setToCoin(c); setEstimate(null); }} exclude={fromCoin} onOpen={onLoadReownCoins} supplementalLoading={reownCoinsLoading} />
        </div>
        {toCoin?.tokenSource === "reown" && (
          <p className="mt-2 text-[10px] leading-relaxed text-amber-400">
            {REOWN_TOKEN_WARNING} Contract: <span className="font-mono">{toCoin.tokenAddress}</span>
            {toCoin.chainId ? ` · chain ${toCoin.chainId}` : ""}
          </p>
        )}
        {/* Venue comparison — tap to lock a route */}
        {estimate?.venue_quotes && estimate.venue_quotes.length > 1 && fromCoin && toCoin && (() => {
          const qs = estimate.venue_quotes!;
          const bestVenue = estimate.best_venue;
          const activeVenue = selectedVenue ?? bestVenue;
          return (
            <div className="flex flex-col gap-1 mt-2">
              {qs.map(q => {
                const isBest = bestVenue === q.venue;
                const isActive = activeVenue === q.venue;
                return (
                  <button key={q.venue} type="button" disabled={!(parseFloat(q.output) > 0) || q.venue === "letsexchange"}
                    onClick={() => setSelectedVenue(isActive ? null : q.venue)}
                    className={cn(
                      "flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] transition-all text-left",
                      !(parseFloat(q.output) > 0) && "opacity-40 cursor-not-allowed",
                      isActive ? "border-emerald-500/40 bg-emerald-500/10" : "border-border/40 bg-muted/20 hover:border-border/70"
                    )}>
                    <span className={cn("font-semibold shrink-0", VENUE_COLORS[q.venue] ?? "text-muted-foreground")}>{VENUE_LABELS[q.venue] ?? q.venue}</span>
                    <span className="text-muted-foreground truncate">≈{fmtNum(q.output, 6)} {toCoin.symbol}</span>
                    {isBest && <span className="ml-auto shrink-0 text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-bold">HIGHEST QUOTED</span>}
                    {isActive && !isBest && <span className="ml-auto shrink-0 text-[9px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-400 font-bold">SELECTED</span>}
                  </button>
                );
              })}
              <p className="text-[9px] text-muted-foreground/40 px-1 pt-0.5">Select a provider quote for comparison. The highest displayed output is highlighted; execution availability is checked separately.</p>
            </div>
          );
        })()}
        {/* Rate + venue badge */}
        {activeEstimate && fromCoin && toCoin && (
          <div className="flex flex-col gap-1.5 mt-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px] text-muted-foreground">
                1 {fromCoin.symbol} ≈ <span className={cn("font-mono", activeEstimate.stale ? "text-amber-400/80" : "text-emerald-400/80")}>{fmtNum(activeEstimate.rate, 8)} {toCoin.symbol}</span>
              </span>
              {activeEstimate.stale ? (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold bg-amber-500/10 border-amber-500/30 text-amber-400">
                  <Clock className="w-2.5 h-2.5" /> Cached rate
                </span>
              ) : (
                <span className={cn(
                  "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold",
                  activeEstimate.best_venue === "changenow"  ? "bg-sky-500/10 border-sky-500/30 text-sky-400" :
                  activeEstimate.best_venue === "simpleswap" ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-400" :
                  activeEstimate.best_venue === "stealthex"  ? "bg-orange-500/10 border-orange-500/30 text-orange-400" :
                  "bg-violet-500/10 border-violet-500/30 text-violet-400"
                )}>
                  {activeQuote?.venue === bestOutputQuote?.venue ? "⚡ Highest quoted output · " : "✓ Selected · "}
                  {VENUE_LABELS[activeEstimate.best_venue ?? ""] ?? "OrahRouter"}
                </span>
              )}
              {activeEstimate.withdrawal_fee && parseFloat(activeEstimate.withdrawal_fee) > 0 && (
                <span className="text-[10px] text-muted-foreground/50 ml-auto">
                  Fee: <span className="font-mono">{fmtNum(activeEstimate.withdrawal_fee, 6)} {toCoin.symbol}</span>
                </span>
              )}
            </div>
            {activeEstimate.stale && (
              <div className="flex items-center gap-1.5 px-2 py-1 rounded-md bg-amber-500/8 border border-amber-500/20 text-[10px] text-amber-400/80">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                Live rates temporarily unavailable — cached reference only, not an executable quote.
              </div>
            )}
          </div>
        )}
        {supplierRows.length > 0 && fromCoin && toCoin && (
          <div className="mt-3 pt-3 border-t border-border/40">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-[11px] font-semibold text-foreground">Supplier comparison</span>
              <span className="text-[10px] text-muted-foreground/60">Highest quoted output highlighted</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {supplierRows.map(({ venue, quote }) => {
                if (!quote) {
                  return (
                    <div
                      key={venue}
                      className="w-full flex items-center justify-between gap-3 rounded-xl border border-border/30 bg-background/20 px-3 py-2 text-left opacity-55"
                    >
                      <span className={cn("text-xs font-semibold truncate", VENUE_COLORS[venue] ?? "text-foreground")}>
                        {VENUE_LABELS[venue] ?? venue}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">No live quote</span>
                    </div>
                  );
                }
                const output = parseFloat(quote.output);
                const canSelect = quote.venue !== "letsexchange" && Number.isFinite(output) && output > 0;
                const isBest = quote.venue === bestOutputQuote?.venue;
                const isSelected = quote.venue === activeQuote?.venue;
                const limitText = quote.minAmount
                  ? `Min ${fmtNum(quote.minAmount, 8)} ${fromCoin.symbol}`
                  : quote.maxAmount
                    ? `Max ${fmtNum(quote.maxAmount, 8)} ${fromCoin.symbol}`
                    : "Amount not supported";
                return (
                  <button
                    type="button"
                    key={venue}
                    disabled={!canSelect}
                    onClick={() => { setSelectedVenue(quote.venue); setQuoteOnlyNotice(false); }}
                    className={cn(
                      "w-full flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition-colors",
                      !canSelect && "opacity-45 cursor-not-allowed border-border/30",
                      canSelect && isSelected && "border-primary/60 bg-primary/8",
                      canSelect && !isSelected && "border-border/40 hover:border-primary/35 bg-background/30",
                    )}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className={cn("text-xs font-semibold truncate", VENUE_COLORS[quote.venue] ?? "text-foreground")}>
                        {VENUE_LABELS[quote.venue] ?? quote.venue}
                      </span>
                      {isBest && canSelect && (
                        <span className="shrink-0 rounded-md bg-emerald-500/10 border border-emerald-500/25 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-400">
                          Highest quoted
                        </span>
                      )}
                      {!canSelect && (
                        <span className="text-[9px] text-muted-foreground truncate">{limitText}</span>
                      )}
                      {canSelect && !quote.canExecute && (
                        <span className="text-[9px] text-amber-400 truncate">Quote only</span>
                      )}
                    </span>
                    <span className={cn("shrink-0 text-xs font-mono tabular-nums", canSelect ? "text-foreground" : "text-muted-foreground")}>
                      {canSelect ? `≈${fmtNum(output, 8)} ${toCoin.symbol}` : "Unavailable"}
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="mt-2 text-[10px] text-muted-foreground/60">
              Estimates can change and do not create an exchange order. Quote available for comparison. Provider execution is currently disabled unless readiness above says otherwise.
            </p>
          </div>
        )}
      </div>

      {/* Smart Router badge — very subtle */}
      {routeSource && !routeLoading && fromCoin && toCoin && numAmt && numAmt > 0 && (
        <div className={cn(
          "px-3 py-1.5 rounded-xl border text-[11px] flex items-center gap-1.5",
          routeSource === "internal"
            ? "bg-emerald-500/8 border-emerald-500/20 text-emerald-400/70"
            : "bg-blue-500/8 border-blue-500/20 text-blue-400/70"
        )}>
          {routeSource === "internal" ? <>⚡ Internal route indicated; execution availability not confirmed</> : <>🔄 Bridge route indicated; execution availability not confirmed</>}
        </div>
      )}

      {/* ── Quote / swap button (EX-01/EX-02) ── */}
      {quoteOnlyNotice && !canCreateExchange && hasValidQuote && fromCoin && toCoin && activeEstimate && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-[11px] leading-relaxed text-amber-200 space-y-1" role="status">
          <p className="font-semibold">Quote details · execution unavailable</p>
          <p>{amount} {fromCoin.symbol} ({fromCoin.networkName ?? fromCoin.network}) → ≈{fmtNum(activeEstimate.amount, 8)} {toCoin.symbol} ({toCoin.networkName ?? toCoin.network}) via {VENUE_LABELS[activeEstimate.best_venue ?? ""] ?? activeEstimate.best_venue ?? "provider"}.</p>
          <p>Rate: 1 {fromCoin.symbol} ≈ {fmtNum(activeEstimate.rate, 8)} {toCoin.symbol}{minAmt !== null ? ` · Min ${fmtNum(minAmt, 8)} ${fromCoin.symbol}` : ""}{providerMaxAmt !== null ? ` · Max ${fmtNum(providerMaxAmt, 8)} ${fromCoin.symbol}` : ""}. Estimates can change.</p>
          <p>Provider execution is currently disabled, so no exchange was created, no deposit address is shown and no signature was requested. Do not send funds.</p>
        </div>
      )}
        <button type="button" disabled={!canContinue}
          onClick={() => {
            if (!hasValidQuote || !fromCoin || !toCoin) return;
            if (!canCreateExchange) { setQuoteOnlyNotice(true); return; }
            onContinue(fromCoin, toCoin, amount, activeEstimate);
          }}
        className={cn(
          "w-full py-4 rounded-2xl font-bold text-base transition-all flex items-center justify-center gap-2 mt-1",
          canContinue && executionReady
            ? "bg-foreground text-background hover:opacity-90 active:scale-[0.99]"
            : canContinue
              ? "bg-transparent border border-amber-500/50 text-amber-300 hover:bg-amber-500/10 active:scale-[0.99]"
              : "bg-muted/50 text-muted-foreground/40 cursor-not-allowed"
        )}>
        {!fromCoin || !toCoin ? "Select coins" :
         !numAmt             ? "Enter amount" :
         estLoading          ? <><Loader2 className="w-4 h-4 animate-spin" /> Finding quotes…</> :
         estError            ? (estError.length < 48 ? estError : "No route available") :
         belowMin            ? `Below minimum (${fmtNum(minAmt)} ${fromCoin.symbol})` :
         aboveMax            ? `Above maximum (${fmtNum(maxAmt, 7)} ${fromCoin.symbol})` :
         estimateValid       ? (executionReady ? "Review swap" : "View quote details · Trading unavailable") :
                               "Enter amount"}
      </button>
    </div>
  );
}

// ─── Step 2: Address ──────────────────────────────────────────────────────────

function StepAddress({ fromCoin, toCoin, amount, estimate, onBack, onContinue, walletAddress, creating }: {
  fromCoin: LeCoin; toCoin: LeCoin; amount: string; estimate: Estimate|null;
  onBack: () => void;
  onContinue: (address: string, extraId: string, refund?: string, minReceived?: string) => void;
  walletAddress?: string | null;
  creating?: boolean;
}) {
  // FE-08: prefill recipient/refund from the connected EVM wallet only
  // when that side's network is EVM-compatible. The parent keys this
  // step by wallet, so a wallet switch remounts it and invalidates any
  // prior recipient/refund/confirmation state.
  const [address,    setAddress]    = useState(
    () => providerSwapPrefillAddress(walletAddress, toCoin.network ?? toCoin.symbol),
  );
  const [extraId] = useState(""); // memo destinations rejected above; never collected
  const [showRefund, setShowRefund] = useState(true);
  const [refund,     setRefund]     = useState(
    () => providerSwapPrefillAddress(walletAddress, fromCoin.network ?? fromCoin.symbol),
  );
  // PS-R10: explicit user-entered floor; never prefilled/derived.
  const [minReceived, setMinReceived] = useState("");

  // FE-09: memo/tag destinations are unsupported — reject before any
  // readiness check or signature, not after collecting a memo.
  const memoRequired = providerSwapMemoRequired(toCoin);
  const addrOk = validateProviderSwapAddress(address, toCoin.network ?? toCoin.symbol).ok;
  const refundOk = validateProviderSwapAddress(refund, fromCoin.network ?? fromCoin.symbol).ok;
  const extraOk = !memoRequired && !extraId.trim();
  const minReceivedOk = Number(minReceived) > 0 && Number.isFinite(Number(minReceived));

  // Only offer "Use connected wallet" when the receiving coin is on an EVM-compatible network.
  // EVM addresses (0x…) are invalid for BTC, BSV, XMR, SOL, etc.
  const showConnectedWallet = !!providerSwapPrefillAddress(walletAddress, toCoin.network ?? toCoin.symbol);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3 mb-1">
        <button type="button" onClick={onBack} className="p-1.5 rounded-xl hover:bg-muted/60 transition-colors text-muted-foreground hover:text-foreground">
          <ChevronLeft className="w-5 h-5" />
        </button>
        <div>
          <p className="text-xs text-muted-foreground">Step 2/3</p>
          <h2 className="text-lg font-bold text-foreground">Withdrawal Setup</h2>
        </div>
      </div>

      {/* Summary */}
      <div className="rounded-xl bg-muted/40 p-3 space-y-3">
        <div className="flex items-center gap-3">
          <CoinLogo symbol={fromCoin.symbol} size={32} />
          <div>
            <p className="text-sm font-bold">{fromCoin.symbol} <span className="text-muted-foreground font-normal text-xs">{fromCoin.networkName ?? fromCoin.network ?? ""}</span></p>
            <p className="text-xs text-muted-foreground">You send</p>
          </div>
          <p className="ml-auto font-bold text-base font-mono">{amount}</p>
        </div>
        <div className="h-px bg-muted/60" />
        <div className="flex items-center gap-3">
          <CoinLogo symbol={toCoin.symbol} size={32} />
          <div>
            <p className="text-sm font-bold">{toCoin.symbol} <span className="text-muted-foreground font-normal text-xs">{toCoin.networkName ?? toCoin.network ?? ""}</span></p>
            <p className="text-xs text-muted-foreground">You receive</p>
          </div>
          {estimate ? (
            <p className="ml-auto font-bold text-base text-emerald-400 font-mono">≈{fmtNum(estimate.amount, 8)}</p>
          ) : (
            <p className="ml-auto text-sm text-muted-foreground/60">Live rate</p>
          )}
        </div>
        {estimate?.rate_id && (
          <div className="flex items-center gap-1.5 pt-1">
            <Lock className="w-3 h-3 text-emerald-400" />
            <p className="text-xs text-emerald-400">Fixed-rate quote reference available. Final rate and execution remain subject to provider confirmation.</p>
          </div>
        )}
      </div>

      {/* Address */}
      <div className="space-y-2">
        <label className="text-sm font-semibold text-foreground">Your {toCoin.symbol} receiving address</label>
        <p className="text-xs text-muted-foreground">
          On the <span className="text-muted-foreground/80">{toCoin.networkName ?? toCoin.network ?? toCoin.symbol}</span> network
        </p>
        {/* Use connected wallet chip — only for EVM-compatible receiving coins */}
        {showConnectedWallet && (
          <button
            type="button"
            onClick={() => setAddress(walletAddress!)}
            className={cn(
              "flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all",
              address === walletAddress
                ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300"
                : "bg-muted/30 border-border/50 text-muted-foreground hover:bg-muted/60 hover:border-border/70 hover:text-foreground/80",
            )}
          >
            <Wallet className="w-3.5 h-3.5 shrink-0" />
            {address === walletAddress ? "✓ Using connected wallet" : `Use connected wallet: ${walletAddress!.slice(0, 6)}…${walletAddress!.slice(-4)}`}
          </button>
        )}
        <div className="relative">
          <input value={address} onChange={e => setAddress(e.target.value)}
            placeholder={`${toCoin.symbol} wallet address`}
            className="w-full bg-muted/40 border border-border/40 rounded-xl px-4 py-3 text-sm text-foreground outline-none placeholder:text-muted-foreground/40 focus:border-primary/40 transition-colors pr-12" />
          {address && <CopyButton text={address} className="absolute right-2 top-1/2 -translate-y-1/2" />}
        </div>
        <p className="text-[11px] text-yellow-400/70">
          ⚠ Verify the address matches the selected coin and network to avoid lost funds.
        </p>
      </div>

      {/* Memo/tag destinations are unsupported (FE-09) */}
      {memoRequired && (
        <p className="text-xs text-red-400">
          Memo/tag coins are not supported for provider swaps. Choose a destination coin without a memo/tag — no order was created.
        </p>
      )}

      {/* Optional refund address */}
      <button type="button" onClick={() => setShowRefund(v => !v)}
        className="text-xs text-muted-foreground hover:text-muted-foreground flex items-center gap-1 transition-colors w-fit">
        <ChevronDown className={cn("w-3 h-3 transition-transform", showRefund && "rotate-180")} />
        Refund address (required)
      </button>
      {showRefund && (
        <input value={refund} onChange={e => setRefund(e.target.value)}
          placeholder={`${fromCoin.symbol} refund address (required, if exchange fails)`}
          className="w-full bg-muted/40 border border-border/40 rounded-xl px-4 py-3 text-sm text-foreground outline-none placeholder:text-muted-foreground/40 focus:border-primary/40 transition-colors" />
      )}

      {!refundOk && refund.trim() && (
        <p className="text-[11px] text-red-400">Refund address must be valid for the {fromCoin.networkName ?? fromCoin.network ?? fromCoin.symbol} network.</p>
      )}
      <div className="space-y-2">
        <label className="text-sm font-semibold text-foreground">
          Minimum {toCoin.symbol} you will accept (required)
        </label>
        <input value={minReceived} onChange={e => setMinReceived(e.target.value)}
          inputMode="decimal" placeholder={estimate ? `Estimate ≈ ${fmtNum(estimate.amount, 8)} ${toCoin.symbol}` : `Minimum ${toCoin.symbol}`}
          className="w-full bg-muted/40 border border-border/40 rounded-xl px-4 py-3 text-sm text-foreground outline-none placeholder:text-muted-foreground/40 focus:border-primary/40 transition-colors" />
        <p className="text-[11px] text-muted-foreground">
          You sign this exact floor. It is never derived for you; if the fixed-rate
          provider output would be below it, no exchange is created.
        </p>
      </div>
      <p className="text-[11px] text-muted-foreground">{PROVIDER_SWAP_DISCLOSURE}</p>
      <button type="button" disabled={!addrOk || !extraOk || !refundOk || !minReceivedOk || creating}
        onClick={() => onContinue(address.trim(), extraId.trim(), refund.trim(), minReceived.trim())}
        className="w-full py-4 rounded-xl font-bold text-base transition-all bg-primary text-primary-foreground disabled:bg-muted/60 disabled:text-muted-foreground/60 disabled:cursor-not-allowed">
        {creating ? "Creating provider swap…" : "Create provider swap"}
      </button>
    </div>
  );
}

// ─── Step 3: Deposit + Tracking ───────────────────────────────────────────────

function StepDeposit({ order, fromCoin, toCoin, onBack, onReset }: {
  order: OrderResult; fromCoin: LeCoin; toCoin: LeCoin;
  onBack: () => void; onReset: () => void;
}) {
  const [status,         setStatus]         = useState<StatusResult|null>(null);
  const [statusError,    setStatusError]    = useState(false);
  const [notFoundCount,  setNotFoundCount]  = useState(0);
  const [effectiveVenue, setEffectiveVenue] = useState<string>(order.best_venue ?? "simpleswap");
  const [infoOpen,       setInfoOpen]       = useState(false);
  const [refreshKey,     setRefreshKey]     = useState(0);
  const [sendState,      setSendState]      = useState<"idle"|"switching"|"checking"|"sending"|"confirming"|"sent"|"unconfirmed"|"error">("idle");
  const [txHash,         setTxHash]         = useState<string|null>(null);
  const [sendError,      setSendError]      = useState<string|null>(null);
  const [sendDiagnostic, setSendDiagnostic] = useState<string|null>(null);
  const [sendInsufficientToken, setSendInsufficientToken] = useState(false);
  const [walletPromptDelayed, setWalletPromptDelayed] = useState(false);
  const [walletTokenBalance, setWalletTokenBalance] = useState<bigint|null>(null);
  const [walletTokenBalanceLoading, setWalletTokenBalanceLoading] = useState(false);
  const [walletTokenBalanceError, setWalletTokenBalanceError] = useState<string|null>(null);
  const tokenBalanceRequestRef = useRef(0);

  const { address: evmAddress, chainId: evmChainId } = useAccount();
  const { address: storeAddress, network: storeNetwork, provider: storeProvider } = useWalletStore();
  const [freshStatus, setFreshStatus] = useState<any | null>(null);

  // PS-R07: wallet funding binds the exact verified asset identity from
  // the created order. Custom/Reown/built-in symbol matches are never
  // trusted: only the registry chain+contract+decimals can fund.
  const venue = order.best_venue ?? "simpleswap";
  const identityMatches = !!order.asset_from
    && providerSwapCoinAssetIdentity(venue, fromCoin) === order.asset_from;
  const fundingToken = identityMatches
    ? providerSwapFundingToken(venue, fromCoin.symbol, fromCoin.network) : null;
  const chainId = fundingToken?.chainId ?? null;
  const isNative = fundingToken?.native ?? false;
  const erc20Entry = fundingToken && !fundingToken.native && fundingToken.contractAddress
    ? { symbol: fromCoin.symbol, name: fromCoin.name,
        address: fundingToken.contractAddress, decimals: fundingToken.decimals }
    : null;
  const isEvmDeposit = typeof order.deposit === "string" && /^0x[0-9a-fA-F]{40}$/.test(order.deposit);
  // FE-R07: copy/fund only on fresh owner/status/expiry evidence. The
  // validated created response is the initial evidence; a wallet switch
  // or expiry invalidates it until a signed status refresh re-verifies.
  const depositIdentity = resolveWalletIdentity({ wagmi: evmAddress, store: storeAddress });
  const connectedOwner = depositIdentity.address;
  const initialFresh = {
    transaction_id: order.transaction_id,
    idempotency_key: order.idempotency_key,
    owner_wallet: order.owner_wallet,
    intent_state: "created",
    status: order.status ?? "wait",
    funding_allowed: true,
    funding_expires_at: order.quote_expires_at ?? null,
    quote_expires_at: order.quote_expires_at ?? null,
    deposit: order.deposit,
    deposit_extra_id: order.deposit_extra_id,
    deposit_amount: order.deposit_amount,
    asset_from: order.asset_from ?? null,
    asset_to: order.asset_to ?? null,
    checked_at: order.checked_at ?? 0,
  };
  const fundingDecision = evaluateHistoricalProviderSwapDeposit(
    { transaction_id: order.transaction_id, idempotency_key: order.idempotency_key,
      owner_wallet: order.owner_wallet, deposit: order.deposit,
      deposit_amount: order.deposit_amount,
      asset_from: order.asset_from ?? null, asset_to: order.asset_to ?? null },
    freshStatus ?? initialFresh, connectedOwner);
  const fundingAllowed = fundingDecision.allowed;
  const canSendFromWallet = fundingAllowed && senderMatchesOwner(evmAddress, order.owner_wallet) && isEvmDeposit
    && chainId !== null && (isNative || erc20Entry !== null);
  const walletSendTokenMissing = fundingAllowed && senderMatchesOwner(evmAddress, order.owner_wallet) && isEvmDeposit
    && !fundingToken;

  const refreshWalletTokenBalance = useCallback(async () => {
    if (!evmAddress || chainId === null || !erc20Entry || isNative) return;
    const requestId = ++tokenBalanceRequestRef.current;
    setWalletTokenBalanceLoading(true);
    setWalletTokenBalanceError(null);
    try {
      const balance = await fetchErc20BalanceRaw(evmAddress, erc20Entry.address, chainId);
      if (requestId === tokenBalanceRequestRef.current) setWalletTokenBalance(balance);
    } catch (error) {
      if (requestId === tokenBalanceRequestRef.current) {
        setWalletTokenBalance(null);
        setWalletTokenBalanceError(error instanceof Error ? error.message : "Could not verify this token balance.");
      }
    } finally {
      if (requestId === tokenBalanceRequestRef.current) setWalletTokenBalanceLoading(false);
    }
  }, [evmAddress, chainId, erc20Entry?.address, isNative]);

  useEffect(() => {
    if (!canSendFromWallet || isNative || !erc20Entry || !evmAddress || chainId === null) {
      tokenBalanceRequestRef.current++;
      setWalletTokenBalance(null);
      setWalletTokenBalanceLoading(false);
      setWalletTokenBalanceError(null);
      return;
    }
    void refreshWalletTokenBalance();
    return () => { tokenBalanceRequestRef.current++; };
  }, [canSendFromWallet, isNative, erc20Entry?.address, evmAddress, chainId, refreshWalletTokenBalance]);

  let requiredErc20Amount: bigint|null = null;
  if (erc20Entry) {
    try { requiredErc20Amount = decimalToTokenUnits(order.deposit_amount, erc20Entry.decimals); } catch {}
  }
  const walletTokenBalanceTooLow = walletTokenBalance !== null
    && requiredErc20Amount !== null
    && walletTokenBalance < requiredErc20Amount;
  const walletTokenNeedsBuffer = sendInsufficientToken
    && walletTokenBalance !== null
    && requiredErc20Amount !== null
    && walletTokenBalance <= requiredErc20Amount;
  const walletTokenSendBlocked = walletTokenBalanceTooLow || walletTokenNeedsBuffer;
  const formattedWalletTokenBalance = walletTokenBalance !== null && erc20Entry
    ? formatUnits(walletTokenBalance, erc20Entry.decimals)
    : null;
  const formattedRequiredErc20Amount = requiredErc20Amount !== null && erc20Entry
    ? formatUnits(requiredErc20Amount, erc20Entry.decimals)
    : null;
  const exactDepositAmountDisplay = formattedRequiredErc20Amount
    ?? (typeof order.deposit_amount === "string" ? order.deposit_amount : String(order.deposit_amount));

  async function handleSwitchWalletNetwork() {
    if (!chainId) return;
    setSendState("switching");
    setSendError(null);
    setSendDiagnostic(null);
    setWalletPromptDelayed(false);
    const timer = window.setTimeout(() => setWalletPromptDelayed(true), 45_000);
    try {
      // Start the wallet network request directly from this button click.
      await switchEvmNetwork(chainId);
      setSendState("idle");
    } catch (err: any) {
      const msg: string = err?.shortMessage ?? err?.cause?.shortMessage ?? err?.message ?? "Network switch failed";
      setSendError(msg.slice(0, 240));
      setSendState("error");
    } finally {
      window.clearTimeout(timer);
      setWalletPromptDelayed(false);
    }
  }

  async function handleSendFromWallet() {
    if (!evmAddress || !chainId || !fundingAllowed || !senderMatchesOwner(evmAddress, order.owner_wallet)) return;
    setSendState("checking"); setSendError(null); setSendDiagnostic(null); setSendInsufficientToken(false); setTxHash(null);
    setWalletPromptDelayed(false);
    let walletPromptTimer: ReturnType<typeof setTimeout> | null = null;
    const onStage = () => {
      setSendState("sending");
      if (walletPromptTimer) clearTimeout(walletPromptTimer);
      walletPromptTimer = setTimeout(() => setWalletPromptDelayed(true), 45_000);
    };
    let hash: string;
    try {
      if (isNative) {
        // Native coin (ETH, BNB, AVAX…) — convert the exact provider amount to wei.
        const weiAmt = decimalToTokenUnits(order.deposit_amount, fundingToken?.decimals ?? 18);
        hash = await sendEvmTransfer({
          from: evmAddress,
          to: order.deposit,
          valueWei: weiAmt,
          targetChainId: chainId,
          onStage,
        });
      } else if (erc20Entry) {
        // ERC-20 token — preserve the provider's exact decimal amount.
        const rawAmt = decimalToTokenUnits(order.deposit_amount, erc20Entry.decimals);
        const currentBalance = await fetchErc20BalanceRaw(evmAddress, erc20Entry.address, chainId);
        setWalletTokenBalance(currentBalance);
        if (rawAmt > currentBalance) {
          throw new Error(
            `Insufficient ${fromCoin.symbol} on ${fromCoin.networkName ?? fromCoin.network}: ` +
            `this wallet has ${formatUnits(currentBalance, erc20Entry.decimals)}, but the exchange requires ${order.deposit_amount}.`,
          );
        }
        hash = await sendErc20Transfer({
          tokenAddress: erc20Entry.address,
          from: evmAddress,
          to: order.deposit,
          amount: rawAmt,
          targetChainId: chainId,
          onStage,
        });
      } else {
        throw new Error("Token not supported for wallet-send on this chain.");
      }
    } catch (err: any) {
      const msg: string = err?.shortMessage ?? err?.cause?.shortMessage ?? err?.message ?? "Transaction failed";
      const diagnostic = [
        err?.code != null ? `Code: ${String(err.code)}` : "",
        err?.details,
        err?.cause?.message,
        err?.message,
      ].filter((part, index, all): part is string =>
        typeof part === "string" && part.length > 0 && all.indexOf(part) === index,
      ).join("\n\n").slice(0, 2000);
      const insufficientToken = /transfer amount exceeds balance/i.test(`${msg}\n${diagnostic}`);
      setSendInsufficientToken(insufficientToken);
      let failureBalance = walletTokenBalance;
      if (insufficientToken && erc20Entry) {
        try {
          failureBalance = await fetchErc20BalanceRaw(evmAddress, erc20Entry.address, chainId);
          setWalletTokenBalance(failureBalance);
          setWalletTokenBalanceError(null);
        } catch {
          // Keep the last preflight result available if the follow-up read fails.
        }
      }
      const failureBalanceText = failureBalance !== null && erc20Entry
        ? formatUnits(failureBalance, erc20Entry.decimals)
        : "unavailable";
      setSendError(msg.toLowerCase().includes("reject")
        ? "Transaction rejected by wallet."
        : insufficientToken
          ? `The token rejected this transfer. Balance at check: ${failureBalanceText} ${fromCoin.symbol}; exact quote: ${exactDepositAmountDisplay} ${fromCoin.symbol}. No VVV was deposited. Add more VVV or create a smaller quote; a mined failed transaction may still cost gas.`
          : msg.slice(0, 240));
      setSendDiagnostic(diagnostic || null);
      setSendState("error");
      return;
    } finally {
      if (walletPromptTimer) clearTimeout(walletPromptTimer);
      setWalletPromptDelayed(false);
    }

    setTxHash(hash);
    setSendState("confirming");
    try {
      const receiptStatus = await waitForEvmTransaction(hash, chainId);
      if (receiptStatus === "reverted") {
        setSendError("Transaction confirmation could not be verified on the selected network: the token transfer reverted. Network fees may still have been charged.");
        setSendState("error");
        return;
      }
      setSendState("sent");
    } catch {
      setSendError("Transaction confirmation could not be verified on the selected network. Check your wallet or the explorer before retrying.");
      setSendState("unconfirmed");
    }
  }

  // Owner-proof status is single-use signed: refresh is manual only,
  // never auto-polled and never signed on load/refresh.
  const fetchStatus = useCallback(async () => {
    if (!order.idempotency_key || !order.owner_wallet) { setStatusError(true); return; }
    // FE-R07: only the connected owner wallet may refresh/fund.
    const owner = resolveWalletIdentity({ wagmi: evmAddress, store: storeAddress }).address;
    if (!owner || !senderMatchesOwner(owner, order.owner_wallet)) {
      setFreshStatus(null); setStatusError(true); return;
    }
    try {
      const authHeaders = await walletRequestAuthHeaders({
        address: owner,
        network: storeNetwork ?? "evm",
        provider: storeProvider ?? undefined,
        resource: "financial-action",
        method: "POST",
        context: providerSwapStatusProofContext(order.idempotency_key, order.transaction_id),
      });
      const r = await fetch(
        providerSwapIntentStatusUrl(API, order.idempotency_key, order.transaction_id, owner),
        { headers: authHeaders },
      );
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.transaction_id) {
        setFreshStatus(d);
        setStatus({ transaction_id: d.transaction_id, status: d.status ?? d.intent_state ?? "wait" });
        setStatusError(false);
      } else {
        setStatusError(true);
      }
    } catch { setStatusError(true); }
  }, [order.idempotency_key, order.owner_wallet, order.transaction_id, storeAddress, evmAddress, storeNetwork, storeProvider]);

  const prevConnectedOwnerRef = useRef(connectedOwner?.toLowerCase() ?? "");
  useEffect(() => {
    const current = connectedOwner?.toLowerCase() ?? "";
    if (prevConnectedOwnerRef.current && prevConnectedOwnerRef.current !== current) {
      setFreshStatus(null);
      setStatus(null);
    }
    prevConnectedOwnerRef.current = current;
  }, [connectedOwner]);

  const currentStatus = status?.status ?? order.status ?? "wait";
  const isDone = DONE_STATUSES.has(currentStatus);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3 mb-1">
        <button type="button" onClick={onBack} className="p-1.5 rounded-xl hover:bg-muted/60 transition-colors text-muted-foreground hover:text-foreground">
          <ChevronLeft className="w-5 h-5" />
        </button>
        <div>
          <div className="flex items-center gap-2">
            <p className="text-xs text-muted-foreground">Step 3/3</p>
            {!isDone && order.idempotency_key && (
              <button type="button" onClick={() => void fetchStatus()}
                className="text-[11px] font-semibold text-primary hover:opacity-80">
                Refresh status (sign once)
              </button>
            )}
          </div>
          <h2 className="text-lg font-bold text-foreground">Send by one transaction</h2>
        </div>
      </div>

      {/* Amount to send */}
      <div className="rounded-xl bg-muted/40 p-4">
        <p className="text-xs text-muted-foreground mb-1">Send exactly</p>
        <p className="text-2xl font-bold">
          <span className="text-emerald-400 font-mono">{exactDepositAmountDisplay}</span>
          <span className="text-foreground ml-2">{fromCoin.symbol}</span>
          <span className="text-muted-foreground text-base font-normal ml-2">({fromCoin.networkName ?? fromCoin.network ?? fromCoin.symbol})</span>
        </p>
        <p className="text-xs text-yellow-400/70 mt-1">Send only the exact amount — do not split across multiple transactions</p>
      </div>

      {/* Status */}
      <div className="rounded-xl bg-muted/40 p-3 flex items-center gap-3">
        {isDone ? (
          currentStatus === "finished"
            ? <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            : <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
        ) : (
          <Loader2 className="w-5 h-5 animate-spin text-blue-400 shrink-0" />
        )}
        <div className="flex-1 min-w-0">
          <p className={cn("font-semibold text-sm", STATUS_COLOR[currentStatus] ?? "text-white")}>
            {STATUS_LABEL[currentStatus] ?? currentStatus}
          </p>
          {(status?.withdrawal_amount ?? order.withdrawal_amount) && (
            <p className="text-xs text-muted-foreground mt-0.5">
              You receive: <span className="text-emerald-400 font-mono">{fmtNum(status?.real_withdrawal_amount ?? order.withdrawal_amount, 8)} {toCoin.symbol}</span>
            </p>
          )}
        </div>
        {statusError && <AlertTriangle className="w-4 h-4 text-yellow-400/50 shrink-0" />}
      </div>
      <p className="text-[11px] text-muted-foreground">{order.disclosure ?? PROVIDER_SWAP_DISCLOSURE}</p>

      {/* Support card — shown after 3+ consecutive "not found" responses */}
      {notFoundCount >= 3 && (
        <div className="rounded-xl border border-yellow-500/40 bg-yellow-500/5 p-4 space-y-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-semibold text-yellow-300">Exchange not found</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                If you already sent funds, contact the exchange provider with your order details below.
              </p>
            </div>
          </div>
          <div className="space-y-1.5 text-xs font-mono">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground w-20 shrink-0">Order ID</span>
              <span className="text-foreground break-all">{order.transaction_id}</span>
              <CopyButton text={order.transaction_id} />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground w-20 shrink-0">Pair</span>
              <span className="text-foreground">{order.coin_from} → {order.coin_to}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground w-20 shrink-0">Amount</span>
              <span className="text-foreground">{order.deposit_amount} {order.coin_from}</span>
            </div>
            {fundingAllowed && (
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground w-20 shrink-0">Deposit to</span>
                <span className="text-foreground break-all">{fundingDecision.deposit}</span>
                <CopyButton text={fundingDecision.deposit!} />
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2 pt-1">
            <a href="mailto:support@orahdex.com"
              className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 transition-colors">
              Contact OrahDEX Support <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </div>
      )}

      {/* Deposit address — FE-R07: only on fresh owner/status/expiry evidence */}
      {fundingAllowed ? (
        <>
          <div className="space-y-2">
            <p className="text-sm font-semibold text-foreground">Deposit address for {fromCoin.symbol}</p>
            <div className="rounded-xl bg-muted/40 border border-border/40 px-4 py-3 flex items-center gap-2">
              <CoinLogo symbol={fromCoin.symbol} size={20} />
              <p className="flex-1 min-w-0 text-sm text-foreground/80 font-mono break-all">{fundingDecision.deposit}</p>
              <CopyButton text={fundingDecision.deposit!} />
            </div>
            {fundingDecision.depositExtraId && (
              <div className="rounded-xl bg-yellow-500/10 border border-yellow-500/30 px-4 py-3 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-xs text-yellow-300 font-semibold">Memo / Tag required</p>
                  <p className="text-sm font-mono text-yellow-200">{fundingDecision.depositExtraId}</p>
                </div>
                <CopyButton text={fundingDecision.depositExtraId} />
              </div>
            )}
          </div>
          <div className="rounded-2xl bg-white p-4 flex flex-col items-center gap-2">
            <QRCodeSVG value={fundingDecision.deposit!} size={188} bgColor="#ffffff" fgColor="#000000" />
            <p className="text-[10px] text-black/40 font-mono truncate max-w-full">{shortAddr(fundingDecision.deposit!)}</p>
          </div>
        </>
      ) : (
        <div className="rounded-xl border border-yellow-500/30 bg-yellow-500/5 p-3">
          <p className="text-xs text-yellow-200">{fundingDecision.reason}</p>
        </div>
      )}

      {/* Send from Wallet — only shown when wallet is connected + EVM chain detected */}
      {canSendFromWallet && !isDone && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-emerald-400" />
            <p className="text-sm font-semibold text-emerald-300">Send from connected wallet</p>
          </div>
          <p className="text-xs text-muted-foreground">
            Send exactly <span className="text-foreground font-mono font-bold">{exactDepositAmountDisplay} {fromCoin.symbol}</span> directly from{" "}
            <span className="font-mono">{evmAddress?.slice(0,6)}…{evmAddress?.slice(-4)}</span>.
            Confirm the network, token, recipient, and amount in your wallet. Base transfers also need ETH for gas.
          </p>

          {erc20Entry && !isNative && (
            <div className="rounded-lg border border-border/50 bg-background/50 px-3 py-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-muted-foreground">Connected wallet balance</span>
                <span className="font-mono text-foreground text-right break-all">
                  {walletTokenBalanceLoading
                    ? "Checking…"
                    : formattedWalletTokenBalance !== null
                      ? `${formattedWalletTokenBalance} ${fromCoin.symbol}`
                      : "Not verified"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-muted-foreground">Exact amount required</span>
                <span className="font-mono text-foreground text-right break-all">
                  {formattedRequiredErc20Amount !== null
                    ? `${formattedRequiredErc20Amount} ${fromCoin.symbol}`
                    : `${order.deposit_amount} ${fromCoin.symbol}`}
                </span>
              </div>
              <p className="text-[10px] text-muted-foreground break-all">
                Token contract: {erc20Entry.address}
              </p>
              {walletTokenBalanceTooLow && formattedWalletTokenBalance !== null && (
                <p className="text-[11px] text-red-300">
                  This wallet has less than the exact quote amount. No transfer will be sent.
                </p>
              )}
              {walletTokenNeedsBuffer && formattedWalletTokenBalance !== null && (
                <p className="text-[11px] text-red-300">
                  The previous transfer was rejected. Add more {fromCoin.symbol} than the quote amount before retrying.
                </p>
              )}
              {walletTokenBalanceError && (
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] text-amber-300">{walletTokenBalanceError}</p>
                  <button
                    type="button"
                    onClick={() => void refreshWalletTokenBalance()}
                    data-testid="button-retry-token-balance"
                    className="shrink-0 text-[11px] font-semibold text-primary hover:text-primary/80"
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
          )}

          {sendState === "idle" && (
            evmChainId !== chainId ? (
              <button type="button" onClick={handleSwitchWalletNetwork}
                className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-sm transition-all active:scale-[0.98]">
                Switch wallet to {fromCoin.networkName ?? fromCoin.network}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSendFromWallet}
                disabled={!!erc20Entry && !isNative && (
                  walletTokenBalanceLoading || walletTokenBalance === null || walletTokenSendBlocked
                )}
                data-testid="button-send-from-wallet"
                className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:bg-muted/60 disabled:text-muted-foreground disabled:cursor-not-allowed text-black font-bold text-sm transition-all active:scale-[0.98]"
              >
                {walletTokenBalanceLoading && erc20Entry && !isNative
                  ? "Checking token balance…"
                  : walletTokenNeedsBuffer
                    ? `Add more ${fromCoin.symbol} to retry`
                    : walletTokenBalanceTooLow
                    ? `Insufficient ${fromCoin.symbol} balance`
                    : "Send " + order.deposit_amount + " " + fromCoin.symbol + " from Wallet"}
              </button>
            )
          )}

          {sendState === "checking" && (
            <button type="button" disabled
              className="w-full py-3 rounded-xl bg-muted/60 text-muted-foreground font-bold text-sm flex items-center justify-center gap-2 cursor-not-allowed">
              <Loader2 className="w-4 h-4 animate-spin" /> Checking token balance before sending…
            </button>
          )}

          {sendState === "sending" && (
            <div className="space-y-2">
              <button type="button" disabled
                className="w-full py-3 rounded-xl bg-muted/60 text-muted-foreground font-bold text-sm flex items-center justify-center gap-2 cursor-not-allowed">
                <Loader2 className="w-4 h-4 animate-spin" />
                {walletPromptDelayed ? "Wallet is still waiting…" : "Confirm transaction in your wallet…"}
              </button>
              {walletPromptDelayed && (
                <p className="text-[11px] text-amber-300/90">
                  Open your wallet app and approve or reject the request. Don’t send again while this request is pending.
                </p>
              )}
            </div>
          )}

          {sendState === "switching" && (
            <div className="space-y-2">
              <button type="button" disabled
                className="w-full py-3 rounded-xl bg-muted/60 text-muted-foreground font-bold text-sm flex items-center justify-center gap-2 cursor-not-allowed">
                <Loader2 className="w-4 h-4 animate-spin" />
                {walletPromptDelayed ? "Wallet network switch is still pending…" : `Approve network switch in your wallet…`}
              </button>
              {walletPromptDelayed && (
                <p className="text-[11px] text-amber-300/90">
                  Approve or reject the network switch in your wallet. Don’t retry while the wallet request is pending.
                </p>
              )}
            </div>
          )}

          {sendState === "confirming" && (
            <button type="button" disabled
              className="w-full py-3 rounded-xl bg-muted/60 text-muted-foreground font-bold text-sm flex items-center justify-center gap-2 cursor-not-allowed">
              <Loader2 className="w-4 h-4 animate-spin" /> Waiting for confirmation on the selected network…
            </button>
          )}

          {sendState === "sent" && txHash && (
            <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-3 space-y-1">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <p className="text-sm font-semibold text-emerald-300">Transfer confirmed on-chain</p>
              </div>
              <p className="text-xs text-muted-foreground">TX hash:</p>
              <div className="flex items-center gap-2">
                <p className="text-xs font-mono text-emerald-400 break-all">{txHash}</p>
                <CopyButton text={txHash} />
              </div>
              {chainId === 8453 && (
                <a href={`https://basescan.org/tx/${txHash}`} target="_blank" rel="noreferrer"
                  className="inline-flex items-center gap-1 pt-1 text-xs text-emerald-300 hover:text-emerald-200">
                  View on BaseScan <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          )}

          {sendState === "unconfirmed" && (
            <div className="rounded-xl bg-yellow-500/10 border border-yellow-500/30 p-3 space-y-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0" />
                <p className="text-sm font-semibold text-yellow-200">Transaction confirmation not verified</p>
              </div>
              <p className="text-xs text-yellow-100/80">{sendError}</p>
              {txHash && (
                <>
                  <div className="flex items-center gap-2">
                    <p className="text-xs font-mono text-yellow-100 break-all">{txHash}</p>
                    <CopyButton text={txHash} />
                  </div>
                  {chainId === 8453 && (
                    <a href={`https://basescan.org/tx/${txHash}`} target="_blank" rel="noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-yellow-200 hover:text-yellow-100">
                      Check BaseScan <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </>
              )}
              <button type="button" onClick={() => { setSendState("idle"); setSendError(null); setTxHash(null); }}
                className="block text-xs text-muted-foreground hover:text-foreground underline transition-colors">
                Retry only after confirming the wallet says failed
              </button>
            </div>
          )}

          {sendState === "error" && (
            <div className="rounded-xl bg-red-500/10 border border-red-500/30 p-3 space-y-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                <p className="text-sm text-red-300">{sendError ?? "Transaction failed"}</p>
              </div>
              {sendDiagnostic && (
                <details className="rounded-lg bg-black/20 p-2">
                  <summary className="cursor-pointer text-xs text-red-200/80">Technical details</summary>
                  <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all text-[10px] text-red-100/70">{sendDiagnostic}</pre>
                  <CopyButton text={sendDiagnostic} className="mt-2" />
                </details>
              )}
              {txHash && (
                <div className="flex items-center gap-2">
                  <p className="text-xs font-mono text-red-200 break-all">{txHash}</p>
                  <CopyButton text={txHash} />
                </div>
              )}
              <button type="button" onClick={() => {
                setSendState("idle");
                setSendError(null);
                setSendDiagnostic(null);
                setTxHash(null);
                if (sendInsufficientToken) void refreshWalletTokenBalance();
              }}
                className="text-xs text-muted-foreground hover:text-foreground underline transition-colors">
                {sendInsufficientToken ? "Refresh token balance before retrying" : "Retry after checking wallet status"}
              </button>
              {sendInsufficientToken && (
                <button type="button" onClick={onReset}
                  className="ml-3 text-xs text-emerald-300 hover:text-emerald-200 underline transition-colors">
                  Create a smaller quote
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {walletSendTokenMissing && !isDone && (
        <div className="rounded-xl border border-yellow-500/30 bg-yellow-500/5 p-3">
          <p className="text-xs text-yellow-200">
            Direct wallet send is unavailable because {fromCoin.symbol} on {fromCoin.networkName ?? fromCoin.network} has no verified chain/contract/decimals identity for provider funding. Custom or imported tokens are never substituted.
          </p>
        </div>
      )}

      {/* Rate + TX info */}
      <div className="rounded-xl bg-muted/40 p-3 space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">Exchange ID</span>
          <div className="flex items-center gap-1">
            <span className="text-xs text-emerald-400 font-mono">{shortAddr(order.transaction_id)}</span>
            <CopyButton text={order.transaction_id} />
          </div>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">Provider</span>
          <span className="text-xs text-foreground/70">{VENUE_LABELS[venue] ?? venue} (third-party provider, custodial deposit)</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">Rate</span>
          <span className="text-xs text-muted-foreground/80 font-mono">
            {order.rate ? `1 ${fromCoin.symbol} ≈ ${fmtNum(order.rate, 8)} ${toCoin.symbol}` : "Float"}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">You get</span>
          <span className="text-xs text-emerald-400 font-mono">{fmtNum(order.withdrawal_amount, 8)} {toCoin.symbol}</span>
        </div>
      </div>

      {/* Transaction info expandable */}
      <div className="rounded-xl bg-muted/40 border border-border/40 overflow-hidden">
        <button type="button" onClick={() => setInfoOpen(v => !v)}
          className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors">
          <span className="font-semibold text-sm flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 text-muted-foreground/60" /> Transaction info
          </span>
          <span className="text-muted-foreground text-lg">{infoOpen ? "−" : "+"}</span>
        </button>
        {infoOpen && (
          <div className="px-4 pb-4 space-y-2 border-t border-border/40 pt-3 text-xs">
            <div className="flex justify-between gap-2"><span className="text-muted-foreground">You send</span><span className="font-mono text-foreground">{fmtNum(order.deposit_amount, 8)} {fromCoin.symbol}</span></div>
            <div className="flex justify-between gap-2"><span className="text-muted-foreground">You receive</span><span className="font-mono text-emerald-400">≈{fmtNum(order.withdrawal_amount, 8)} {toCoin.symbol}</span></div>
            <div className="flex justify-between gap-2"><span className="text-muted-foreground">To address</span><span className="font-mono text-foreground/80 truncate ml-4 text-right">{shortAddr(order.withdrawal)}</span></div>
            <div className="flex justify-between gap-2"><span className="text-muted-foreground">Order ID</span><span className="font-mono text-emerald-400">{order.transaction_id}</span></div>
            {status?.hash_in && (
              <div className="flex justify-between gap-2"><span className="text-muted-foreground">Deposit TX</span><span className="font-mono text-muted-foreground/80 truncate ml-4">{shortAddr(status.hash_in)}</span></div>
            )}
            {status?.hash_out && (
              <div className="flex justify-between gap-2"><span className="text-muted-foreground">Withdrawal TX</span><span className="font-mono text-muted-foreground/80 truncate ml-4">{shortAddr(status.hash_out)}</span></div>
            )}
          </div>
        )}
      </div>

      {/* New exchange */}
      <div className="flex items-center justify-end">
        {isDone && (
          <button type="button" onClick={onReset}
            className="text-xs text-emerald-400 hover:text-emerald-300 transition-colors">
            New exchange →
          </button>
        )}
      </div>
    </div>
  );
}

// ─── HistoryView ─────────────────────────────────────────────────────────────

// Keep in sync with DONE_STATUSES above
const DONE_STATUSES_SET = new Set(["finished", "success", "done", "failed", "error", "overdue", "expired", "refunded", "refund"]);

function isPending(status: string) {
  return !DONE_STATUSES_SET.has(status.toLowerCase());
}

function HistoryView({ onClose }: { onClose: () => void }) {
  const [entries,      setEntries]      = useState<HistoryEntry[]>(() => loadHistory());
  const [expanded,     setExpanded]     = useState<string | null>(null);
  const [liveStatus,   setLiveStatus]   = useState<Record<string, any>>({});
  const [fetching,     setFetching]     = useState<Set<string>>(new Set());
  const [refreshedAt,  setRefreshedAt]  = useState<Record<string, number>>({});
  const [confirmClear, setConfirmClear] = useState(false);

  // Refs so callbacks always see current values without recreating
  const entriesRef    = useRef(entries);
  const liveStatusRef = useRef(liveStatus);
  const inFlightRef   = useRef(new Set<string>());   // replaces fetching-state guard
  entriesRef.current    = entries;
  liveStatusRef.current = liveStatus;

  const { address: storeAddress, network: storeNetwork, provider: storeProvider } = useWalletStore();
  const { address: wagmiAddress } = useAccount();
  // FE-R07: wallet switch invalidates all fresh deposit evidence.
  const prevHistoryOwnerRef = useRef(storeAddress?.toLowerCase() ?? "");
  useEffect(() => {
    const current = storeAddress?.toLowerCase() ?? "";
    if (prevHistoryOwnerRef.current && prevHistoryOwnerRef.current !== current) {
      setLiveStatus({});
    }
    prevHistoryOwnerRef.current = current;
  }, [storeAddress]);
  // Manual sign-to-refresh only: status proof is single-use, so history
  // never auto-polls (that would prompt a signature every poll) and
  // legacy entries without idempotency/owner cannot be refreshed.
  const fetchStatus = useCallback(async (id: string) => {
    if (inFlightRef.current.has(id)) return;
    const entry = entriesRef.current.find(e => e.transaction_id === id);
    if (!entry?.idempotency_key || !entry.owner_wallet) return;
    inFlightRef.current.add(id);
    setFetching(prev => new Set(prev).add(id));
    try {
      const owner = resolveWalletIdentity({ wagmi: wagmiAddress, store: storeAddress }).address;
      if (!owner || !senderMatchesOwner(owner, entry.owner_wallet)) throw new Error("owner mismatch");
      const authHeaders = await walletRequestAuthHeaders({
        address: owner,
        network: storeNetwork ?? "evm",
        provider: storeProvider ?? undefined,
        resource: "financial-action",
        method: "POST",
        context: providerSwapStatusProofContext(entry.idempotency_key, id),
      });
      const r = await fetch(
        providerSwapIntentStatusUrl(API, entry.idempotency_key, id, owner),
        { headers: authHeaders },
      );
      const d = await r.json().catch(() => ({}));
      if (r.ok && d.transaction_id) {
        const status = d.status ?? d.intent_state ?? entry.status;
        setLiveStatus(prev => ({ ...prev, [id]: { ...d, status } }));
        setRefreshedAt(prev => ({ ...prev, [id]: Date.now() }));
        setEntries(prev => {
          const updated = prev.map(e => e.transaction_id === id ? { ...e, status } : e);
          saveHistory(updated);
          return updated;
        });
      }
    } catch { /* non-fatal, foreground on manual refresh */ }
    inFlightRef.current.delete(id);
    setFetching(prev => { const set = new Set(prev); set.delete(id); return set; });
  }, [storeAddress, storeNetwork, storeProvider]);

  const handleClear = () => {
    saveHistory([]);
    setEntries([]);
    setLiveStatus({});
    setConfirmClear(false);
  };

  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 gap-3 text-muted-foreground/60">
        <History className="w-8 h-8" />
        <p className="text-sm">No swap history yet</p>
        <button type="button" onClick={onClose} className="text-xs text-emerald-400 hover:text-emerald-300 transition-colors mt-1">
          Browse swap quotes →
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      {/* Header row */}
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm font-bold text-foreground">{entries.length} swap{entries.length !== 1 ? "s" : ""}</p>
        {confirmClear ? (
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Clear all?</span>
            <button type="button" onClick={handleClear} className="text-xs text-red-400 hover:text-red-300 font-semibold transition-colors">Yes</button>
            <button type="button" onClick={() => setConfirmClear(false)} className="text-xs text-muted-foreground hover:text-muted-foreground transition-colors">No</button>
          </div>
        ) : (
          <button type="button" onClick={() => setConfirmClear(true)}
            className="flex items-center gap-1 text-xs text-muted-foreground/60 hover:text-muted-foreground/70 transition-colors">
            <Trash2 className="w-3.5 h-3.5" /> Clear
          </button>
        )}
      </div>

      {/* Entry list */}
      {entries.map(entry => {
        const live    = liveStatus[entry.transaction_id];
        const status  = live?.status ?? entry.status;
        const isOpen  = expanded === entry.transaction_id;
        const isFetching = fetching.has(entry.transaction_id);
        const isDone  = DONE_STATUSES.has(status);

        return (
          <div key={entry.transaction_id}
            className={cn("rounded-xl border transition-colors overflow-hidden",
              isOpen ? "border-border/60 bg-muted/40" : "border-border/40 bg-card hover:border-border/50")}>
            {/* Row header — always visible */}
            <button type="button"
              className="w-full flex items-center gap-3 px-3 py-3 text-left"
              onClick={() => setExpanded(isOpen ? null : entry.transaction_id)}>
              {/* Coin logos */}
              <div className="flex items-center -space-x-2 shrink-0">
                <CoinLogo symbol={entry.coin_from} size={24} />
                <CoinLogo symbol={entry.coin_to}   size={18} className="ring-1 ring-[#1a1a1a] rounded-full" />
              </div>
              {/* Pair + amounts */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  <span>{entry.coin_from}</span>
                  <ArrowRight className="w-3 h-3 text-muted-foreground/60 shrink-0" />
                  <span>{entry.coin_to}</span>
                </div>
                <p className="text-[11px] text-muted-foreground mt-0.5 font-mono">
                  {fmtNum(entry.deposit_amount, 6)} → ≈{fmtNum(live?.real_withdrawal_amount ?? entry.withdrawal_amount, 6)}
                </p>
              </div>
              {/* Status + date */}
              <div className="flex flex-col items-end gap-1 shrink-0">
                <div className="flex items-center gap-1.5">
                  {/* Pulsing dot — visible while auto-polling is active */}
                  {!isDone && (
                    <span className={cn(
                      "w-1.5 h-1.5 rounded-full shrink-0",
                      isFetching ? "bg-blue-400 animate-pulse" : "bg-yellow-400/60 animate-pulse"
                    )} />
                  )}
                  <span className={cn("text-[10px] font-bold uppercase tracking-wide",
                    STATUS_COLOR[status] ?? "text-muted-foreground/70")}>
                    {STATUS_LABEL[status] ?? status}
                  </span>
                </div>
                <span className="text-[10px] text-muted-foreground/60">
                  {new Date(entry.createdAt).toLocaleDateString()}
                </span>
              </div>
              <ChevronDown className={cn("w-4 h-4 text-muted-foreground/60 shrink-0 transition-transform", isOpen && "rotate-180")} />
            </button>

            {/* Expanded detail */}
            {isOpen && (
              <div className="px-3 pb-4 space-y-3 border-t border-border/40 pt-3">
                {/* Live status */}
                <div className="flex items-center gap-2.5">
                  {isDone
                    ? status === "finished"
                      ? <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      : <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                    : isFetching
                      ? <Loader2 className="w-4 h-4 animate-spin text-blue-400 shrink-0" />
                      : <RefreshCw className="w-4 h-4 text-blue-400 shrink-0" />
                  }
                  <span className={cn("text-sm font-semibold", STATUS_COLOR[status] ?? "text-white")}>
                    {STATUS_LABEL[status] ?? status}
                  </span>
                  {!isFetching && (
                    <button type="button" onClick={() => fetchStatus(entry.transaction_id)}
                      className="ml-auto p-1 rounded-lg text-muted-foreground/60 hover:text-muted-foreground transition-colors">
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <p className="text-[10px] text-muted-foreground/70">
                  {refreshedAt[entry.transaction_id]
                    ? `Status last refreshed ${new Date(refreshedAt[entry.transaction_id]).toLocaleString()} via sign-to-refresh.`
                    : "Last saved status — not refreshed this session, so it may be stale and no deposit instructions are shown from it. Refresh is manual owner sign-to-refresh only; no live polling."}
                </p>


                {/* Deposit address — FE-R07 fresh owner/status/expiry only */}
                {(() => {
                  const decision = evaluateHistoricalProviderSwapDeposit(entry, live, storeAddress);
                  return decision.allowed ? (
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground">Deposit address ({entry.coin_from})</p>
                      <div className="rounded-xl bg-background border border-border/40 px-3 py-2.5 flex items-center gap-2">
                        <CoinLogo symbol={entry.coin_from} size={16} />
                        <p className="flex-1 min-w-0 text-xs text-foreground/80 font-mono break-all">{decision.deposit}</p>
                        <CopyButton text={decision.deposit!} />
                      </div>
                      {decision.depositExtraId && (
                        <div className="rounded-xl bg-yellow-500/10 border border-yellow-500/20 px-3 py-2 flex items-center gap-2">
                          <AlertTriangle className="w-3.5 h-3.5 text-yellow-400 shrink-0" />
                          <div className="flex-1 min-w-0">
                            <p className="text-[10px] text-yellow-300 font-semibold">Memo / Tag</p>
                            <p className="text-xs font-mono text-yellow-200">{decision.depositExtraId}</p>
                          </div>
                          <CopyButton text={decision.depositExtraId} />
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-[11px] text-yellow-200">{decision.reason}</p>
                  );
                })()}

                {/* TX hashes */}
                {live?.hash_in && (
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Deposit TX</span>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-muted-foreground">{shortAddr(live.hash_in)}</span>
                      <CopyButton text={live.hash_in} />
                    </div>
                  </div>
                )}
                {live?.hash_out && (
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Withdrawal TX</span>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-muted-foreground">{shortAddr(live.hash_out)}</span>
                      <CopyButton text={live.hash_out} />
                    </div>
                  </div>
                )}

                {/* Summary */}
                <div className="rounded-xl bg-background p-3 space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Order ID</span>
                    <div className="flex items-center gap-1">
                      <span className="font-mono text-emerald-400">{shortAddr(entry.transaction_id)}</span>
                      <CopyButton text={entry.transaction_id} />
                    </div>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">You sent</span>
                    <span className="font-mono text-foreground">{fmtNum(entry.deposit_amount, 6)} {entry.coin_from}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">You receive</span>
                    <span className="font-mono text-emerald-400">
                      ≈{fmtNum(live?.real_withdrawal_amount ?? entry.withdrawal_amount, 6)} {entry.coin_to}
                    </span>
                  </div>
                  {entry.rate && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Rate</span>
                      <span className="font-mono text-muted-foreground">1 {entry.coin_from} ≈ {fmtNum(entry.rate, 6)} {entry.coin_to}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">To address</span>
                    <span className="font-mono text-muted-foreground truncate ml-4">{shortAddr(entry.withdrawal)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Date</span>
                    <span className="text-muted-foreground">{new Date(entry.createdAt).toLocaleString()}</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── Main Panel ───────────────────────────────────────────────────────────────

export function LetsExchangePanel({
  initialFrom,
  initialTo,
  initialFromNetwork,
  initialToNetwork,
  walletAddress,
  onConnectWallet,
  onExchangeCreated,
  forceVenue,
}: {
  initialFrom?: string;
  initialTo?: string;
  initialFromNetwork?: string;
  initialToNetwork?: string;
  walletAddress?: string | null;
  onConnectWallet?: () => void;
  onExchangeCreated?: (
    fill: { price: number; side: "buy" | "sell" },
    execution?: { id: string; walletAddress: string; provider: string },
  ) => void;
  forceVenue?: string;
} = {}) {
  const [coins,    setCoins]    = useState<LeCoin[]>([]);
  const [coinsErr, setCoinsErr] = useState(false);
  const [loading,  setLoading]  = useState(true);
  const [reownCoinsLoading, setReownCoinsLoading] = useState(false);
  const reownCoinsLoadStarted = useRef(false);

  const [step,       setStep]       = useState<1|2|3>(1);
  const [fromCoin,   setFromCoin]   = useState<LeCoin|null>(null);
  const [toCoin,     setToCoin]     = useState<LeCoin|null>(null);
  const [sendAmount, setSendAmount] = useState("");
  const [estimate,   setEstimate]   = useState<Estimate|null>(null);
  const [creating,   setCreating]   = useState(false);
  const [createError, setCreateError] = useState<string|null>(null);
  const [order,      setOrder]      = useState<OrderResult|null>(null);
  // EX-02: execution readiness from the server, fail-closed until the
  // pairs endpoint explicitly reports executionEnabled. Quote display
  // never implies execution readiness.
  const [executionReady, setExecutionReady] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // EX-RV01: only the latest revalidation may apply — a slow older
    // response must never resurrect readiness after a newer check.
    let seq = 0;
    const revalidate = () => {
      const mine = ++seq;
      // EX-02: stale readiness never survives returning to the page.
      setExecutionReady(false);
      void checkProviderSwapReadiness((url, init) => fetch(url, init), API)
        .then(r => { if (!cancelled && mine === seq) setExecutionReady(r.ready); })
        .catch(() => { if (!cancelled && mine === seq) setExecutionReady(false); });
    };
    revalidate();
    const onVisibility = () => { if (document.visibilityState === "visible") revalidate(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", revalidate);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", revalidate);
    };
  }, []);

  const loadReownCoins = useCallback(() => {
    if (reownCoinsLoadStarted.current) return;
    reownCoinsLoadStarted.current = true;
    setReownCoinsLoading(true);
    void fetchReownSwapCoins()
      .then(tokens => setCoins(current => mergeReownCoins(current, tokens)))
      .catch(error => {
        reownCoinsLoadStarted.current = false;
        console.warn("[OrahDEX] Could not load Reown swap coins:", error);
      })
      .finally(() => setReownCoinsLoading(false));
  }, []);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    const MAX_RETRIES = 4;

    function load() {
      attempts++;
      fetchCoins()
        .then(d => {
          if (cancelled) return;
          setCoins(d);
          setLoading(false);
          if (d.length > 0 && !isLiveCatalog(d) && attempts <= MAX_RETRIES) {
            retryTimer = setTimeout(() => {
              if (cancelled) return;
              load();
            }, 5000);
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (attempts < MAX_RETRIES) {
            // Retry after a short back-off (e.g. momentary 429 from logo storm)
            retryTimer = setTimeout(() => { if (!cancelled) load(); }, 3000);
          } else {
            setCoinsErr(true);
            setLoading(false);
          }
        });
    }
    load();
    return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer); };
  }, []);

  const handleAmountContinue = (from: LeCoin, to: LeCoin, amt: string, est: Estimate|null) => {
    setFromCoin(from); setToCoin(to); setSendAmount(amt); setEstimate(est);
    setCreateError(null);
    setStep(2);
  };

  const idempotencyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  // Synchronous in-flight guard (FE-05): set before any await so a
  // double click / double tap can never start a second create.
  const createInFlightRef = useRef(false);
  const { address: storeAddress, network: storeNetwork, provider: storeProvider } = useWalletStore();
  const { address: wagmiAddress } = useAccount();
  const mainIdentity = resolveWalletIdentity({ wagmi: wagmiAddress, store: storeAddress, prop: walletAddress });

  // FE-05: surface a restored unknown-outcome record on reload. Read
  // only — never sign or submit on load.
  useEffect(() => {
    try {
      const restored = loadProviderSwapIdempotency(localStorage);
      if (restored?.state === "submitted-unknown") {
        setCreateError(PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE);
      }
    } catch {
      // FE-R06: corrupted/unavailable recovery storage fails closed.
      setCreateError("Provider swap recovery storage is unavailable or corrupted. Nothing was signed or submitted.");
    }
  }, []);

  // FE-08: a wallet switch invalidates in-memory confirmation state.
  // The persisted record is keyed by a fingerprint that includes the
  // owner, so another wallet can never reuse it; it is not deleted, so
  // unknown-outcome recovery for the original wallet survives.
  const ownerIdentity = mainIdentity.address ?? "";
  const prevOwnerRef = useRef(ownerIdentity);
  useEffect(() => {
    if (prevOwnerRef.current && prevOwnerRef.current !== ownerIdentity) {
      idempotencyRef.current = null;
      setCreateError(null);
    }
    prevOwnerRef.current = ownerIdentity;
  }, [ownerIdentity]);

  const handleAddressContinue = async (address: string, extraId: string, refund?: string, minReceivedInput?: string) => {
    if (createInFlightRef.current) return;
    createInFlightRef.current = true;
    let submitted = false;
    let fingerprint = "";
    let idempotencyKey = "";
    try {
      if (!fromCoin || !toCoin) return;
      if (!swapQuoteEligibility(fromCoin, toCoin).quotable) {
        setCreateError("This pair has no verified provider route. No order was created.");
        return;
      }
      // High-1: create owner must be the one agreed wallet identity;
      // a stale store/prop address can never become the owner while
      // wagmi shows a different live sender.
      const ownerWallet = mainIdentity.address;
      if (!ownerWallet) {
        setCreateError(mainIdentity.conflict
          ? "Wallet identity mismatch: connected wallet sources disagree. No order was created."
          : "Connect your allowlisted EVM wallet to create a provider swap. No order was created.");
        return;
      }
      // FE-09: memo/tag destinations rejected before readiness/sign.
      if (extraId.trim() || providerSwapMemoRequired(toCoin)) {
        setCreateError("Memo/tag coins are not supported for provider swaps. No order was created.");
        return;
      }
      // FE-08: recipient + mandatory refund format for their networks.
      const recipientCheck = validateProviderSwapAddress(address, toCoin.network ?? toCoin.symbol);
      if (!recipientCheck.ok) {
        setCreateError(`${recipientCheck.error} No order was created.`);
        return;
      }
      const refundCheck = validateProviderSwapAddress(refund ?? "", fromCoin.network ?? fromCoin.symbol);
      if (!refund || !refundCheck.ok) {
        setCreateError(`Refund address is required and must be valid for the source network. No order was created.`);
        return;
      }
      setCreating(true); setCreateError(null);

      // FE-R05: quote-only venue never silently substitutes another venue.
      const venue = providerSwapExecutableVenue(estimate?.best_venue);
      if (!venue) {
        setCreateError("Selected venue is quote-only and cannot execute this swap. Choose an executable venue quote and review it before continuing. No order was created.");
        return;
      }
      // PS-R10: explicit user-entered floor only; estimate floors and
      // server-derived defaults are never substituted.
      const minReceived = String(minReceivedInput ?? "").trim();
      if (!(Number(minReceived) > 0) || !Number.isFinite(Number(minReceived))) {
        setCreateError("Enter the minimum amount you will accept. No order was created.");
        return;
      }
      // PS-R07: exact verified asset identities; fake/custom/Reown
      // contract, chain or decimals substitution fails closed pre-sign.
      const assetFrom = providerSwapCoinAssetIdentity(venue, fromCoin);
      const assetTo = providerSwapCoinAssetIdentity(venue, toCoin);
      if (!assetFrom || !assetTo) {
        setCreateError("This coin's chain/contract/decimals do not match a verified provider asset. No order was created.");
        return;
      }
      const inputBase = {
        ownerWallet,
        coinFrom: fromCoin.symbol,
        coinTo: toCoin.symbol,
        networkFrom: fromCoin.network,
        networkTo: toCoin.network,
        amount: sendAmount,
        recipient: address,
        refundAddress: refund.trim(),
        venue,
        minReceived,
        assetFrom,
        assetTo,
      };

      // FE-07: readiness before signing. Fail closed: zero signature,
      // zero create POST while gated or when readiness cannot be read.
      const readiness = await checkProviderSwapReadiness((url, init) => fetch(url, init), API);
      if (!readiness.ready) {
        setCreateError(readiness.message);
        return;
      }

      // FE-05: persist {fingerprint,key,state} before submit; reloads
      // and unknown outcomes reuse the same key for the same intent.
      fingerprint = providerSwapFingerprint(inputBase);
      const resolved = await resolveProviderSwapIdempotencyLocked(
        localStorage, fingerprint, () => `pswap-${crypto.randomUUID()}`,
        typeof navigator !== "undefined" ? (navigator as any).locks ?? null : null,
      );
      idempotencyKey = resolved.key;
      idempotencyRef.current = { fingerprint, key: idempotencyKey };
      const input = { ...inputBase, idempotencyKey };
      const body = buildProviderSwapCreateBody(input);

      // FE-02: sign exactly once, only after readiness passed.
      const authHeaders = await walletRequestAuthHeaders({
        address: ownerWallet,
        network: storeNetwork ?? "evm",
        provider: storeProvider ?? undefined,
        resource: "financial-action",
        method: "POST",
        context: providerSwapCreateProofContext(input),
      });
      submitted = true;
      const r = await fetch(`${API}/provider-swap/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (classifyProviderSwapCreateOutcome(r.status, d) === "definite-rejection") {
          // FE-R06: clear only on journal definite terminal state. A
          // storage failure keeps the key (unknown), never mints fresh.
          try {
            clearProviderSwapIdempotency(localStorage, fingerprint, idempotencyKey);
            idempotencyRef.current = null;
            setCreateError(providerSwapErrorMessage(r.status, d));
          } catch {
            setCreateError(PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE);
          }
        } else {
          try { markProviderSwapIdempotency(localStorage, fingerprint, idempotencyKey, "submitted-unknown"); } catch { /* key kept in memory; outcome still unknown */ }
          setCreateError(PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE);
        }
        return;
      }
      // FE-06: validate against the signed intent before showing any
      // deposit address/QR. Invalid: preserve the key for recovery.
      const validation = validateProviderSwapCreatedResponse(input, d);
      if (!validation.ok) {
        try { markProviderSwapIdempotency(localStorage, fingerprint, idempotencyKey, "submitted-unknown"); } catch { /* preserve in memory */ }
        setCreateError(validation.error);
        return;
      }
      try { markProviderSwapIdempotency(localStorage, fingerprint, idempotencyKey, "resolved"); } catch { /* created order still shown; key retained */ }
      const newOrder = {
        ...(d as OrderResult),
        idempotency_key: input.idempotencyKey,
        owner_wallet: ownerWallet.toLowerCase(),
        checked_at: Date.now(),
      };
      addHistoryEntry(newOrder);
      setOrder(newOrder);
      setStep(3);
      if (estimate && fromCoin && toCoin) {
        const rateNum = parseFloat(estimate.amount) / parseFloat(sendAmount || "1");
        onExchangeCreated?.(
          { price: isFinite(rateNum) ? rateNum : 0, side: "buy" },
          { id: newOrder.transaction_id, walletAddress: newOrder.withdrawal, provider: newOrder.best_venue ?? venue },
        );
      }
    } catch (err: any) {
      if (submitted && fingerprint && idempotencyKey) {
        // Network error/timeout after submit: outcome unknown, key kept.
        try { markProviderSwapIdempotency(localStorage, fingerprint, idempotencyKey, "submitted-unknown"); } catch { /* preserve in memory */ }
        setCreateError(PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE);
      } else {
        setCreateError(err?.message ?? "Could not create the swap. No order was created.");
      }
    } finally {
      createInFlightRef.current = false;
      setCreating(false);
    }
  };

  const handleReset = () => {
    setStep(1); setOrder(null); setEstimate(null);
    setSendAmount(""); setFromCoin(null); setToCoin(null);
    setCreateError(null);
  };

  if (loading) {
    return (
      <div className="rounded-2xl border border-border bg-card p-6 flex items-center justify-center gap-3 text-muted-foreground">
        <Loader2 className="w-5 h-5 animate-spin text-primary" /> <span className="text-sm">Loading coins…</span>
      </div>
    );
  }
  if (coinsErr || (!loading && coins.length === 0)) {
    return (
      <div className="rounded-2xl border border-border bg-card p-4 text-sm text-muted-foreground flex items-center gap-2">
        <AlertTriangle className="w-4 h-4 shrink-0 text-yellow-400/70" /> Cross-chain swap unavailable.
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-border bg-card shadow-xl">
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <div className="flex items-center gap-2 text-sm font-bold text-foreground">
          <Zap className="w-4 h-4 text-yellow-400" />
          Cross-Chain Exchange
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setShowHistory(v => !v)}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-muted/30 border border-border/50 text-[11px] text-muted-foreground font-semibold hover:bg-muted/60 hover:text-foreground/80 transition-colors">
            <History className="w-3 h-3" /> History
          </button>
          {/* Wallet connection status */}
          {walletAddress ? (
            <div className="flex flex-col items-end gap-0.5">
              <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-emerald-500/15 border border-emerald-500/25 text-[11px] text-emerald-400 font-semibold">
                <Wallet className="w-3 h-3" />
                {walletAddress.slice(0, 6)}…{walletAddress.slice(-4)}
              </div>
              <span className="text-[9px] text-muted-foreground/70">
                {executionReady ? "Wallet connected" : "Wallet connected; execution remains disabled"}
              </span>
            </div>
          ) : onConnectWallet ? (
            <button
              type="button"
              onClick={onConnectWallet}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-muted/30 border border-border/50 text-[11px] text-muted-foreground font-semibold hover:bg-muted/60 hover:text-foreground/80 transition-colors"
            >
              <Wallet className="w-3 h-3" />
              Connect Wallet
            </button>
          ) : null}
        </div>
      </div>

      <div className="px-4 pb-4 pt-2">
        {(
          <>
            <div className="mb-4 rounded-xl bg-amber-500/10 border border-amber-500/30 p-3 text-xs text-amber-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{executionReady
                ? "Provider swap execution is enabled for allowlisted routes only; readiness is rechecked before any signature. "
                : "Exchange creation is currently unavailable. Provider swap execution is gated OFF — quote comparison only; a provider-supported route is not execution authorisation, and no signature or deposit address is issued while disabled. "} Reown swap token pairs are listed here by chain + contract for search and balance checks; Reown-listed tokens are unverified and get no quote until a verified provider route binds that exact contract. A8 is not provider-listed, so ETH ⇄ A8 has no provider liquidity here — use the Trade tab A8/ETH orderbook (pilot restrictions apply). LetsExchange ceased operations on 1 Oct 2026 and is closed — not a live venue. Existing orders are saved in History above after reload; status refreshes only when you sign once as the owner wallet. {PROVIDER_SWAP_DISCLOSURE}</span>
            </div>
            {createError && (
              <div className="mb-4 rounded-xl bg-red-500/10 border border-red-500/30 p-3 text-xs text-red-400 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{createError}</span>
              </div>
            )}
            {creating && (
              <div className="mb-4 rounded-xl bg-muted/30 p-3 flex items-center gap-3 text-sm text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" /> Creating exchange order…
              </div>
            )}

            {showHistory && <div className="mb-4"><HistoryView onClose={() => setShowHistory(false)} /></div>}
            {step === 1 && <StepAmount coins={coins} onContinue={handleAmountContinue} initialFrom={initialFrom} initialTo={initialTo} initialFromNetwork={initialFromNetwork} initialToNetwork={initialToNetwork} walletAddress={walletAddress} forceVenue={forceVenue} onLoadReownCoins={loadReownCoins} reownCoinsLoading={reownCoinsLoading} executionReady={executionReady} />}
            {step === 2 && fromCoin && toCoin && (
              <StepAddress key={`${fromCoin.symbol}-${toCoin.symbol}-${ownerIdentity}`}
                fromCoin={fromCoin} toCoin={toCoin} amount={sendAmount} estimate={estimate}
                onBack={() => setStep(1)} onContinue={handleAddressContinue}
                walletAddress={mainIdentity.address} creating={creating} />
            )}
            {step === 3 && order && fromCoin && toCoin && (
              <StepDeposit order={order} fromCoin={fromCoin} toCoin={toCoin}
                onBack={() => setStep(2)} onReset={() => { handleReset(); }} />
            )}
          </>
        )}
      </div>
    </div>
  );
}
