import { useState, useEffect, useCallback, useRef } from "react";
import { ChevronDown, ArrowRight, ArrowUpDown, RefreshCw, Zap, Clock, AlertCircle, CheckCircle2, Copy, ExternalLink, Loader2 } from "lucide-react";
import { API_BASE } from "@/lib/api";
import { useEvmBalances } from "@/hooks/useEvmBalances";

const BRIDGE_TRANSACTION_EXECUTION_ENABLED = false;
import { useWalletStore } from "@/store/useWalletStore";

// ── Types ─────────────────────────────────────────────────────────────────────

interface Chain {
  id: number;
  name: string;
  nativeSymbol: string;
  color: string;
}

interface Token {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  isNative?: boolean;
}

interface BridgeQuote {
  providerId: string;
  fromChainId: number;
  toChainId: number;
  fromTokenAddress: string;
  toTokenAddress: string;
  amountIn: string;
  amountOut: string;
  fee: string;
  estimatedTimeSeconds: number;
  slippageBps: number;
  score: number;
  amountInHuman: string;
  amountOutHuman: string;
  feeHuman: string;
  routeMeta?: Record<string, unknown>;
}

interface BuiltTx {
  to: string;
  data: string;
  value: string;
  chainId: number;
}

// ── Provider display helpers ──────────────────────────────────────────────────

const BRIDGE_COLORS: Record<string, string> = {
  "across":   "#4ade80",
  "stargate": "#facc15",
  "hop":      "#f97316",
  "connext":  "#a78bfa",
  "cbridge":  "#38bdf8",
  "synapse":  "#e879f9",
  "socket":   "#60a5fa",
};

function bridgeColor(name: string): string {
  const slug = name.toLowerCase().replace(/\s+/g, "").replace(/[^a-z]/g, "");
  for (const [key, color] of Object.entries(BRIDGE_COLORS)) {
    if (slug.includes(key)) return color;
  }
  const h = [...name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 0);
  const hue = Math.abs(h) % 360;
  return `hsl(${hue},70%,60%)`;
}

function providerMeta(id: string, routeMeta?: Record<string, unknown>) {
  const bridgeName = (routeMeta?.["bridgeName"] as string | undefined)
    ?? id.split(":")[1]?.split("-").map(w => w[0]?.toUpperCase() + w.slice(1)).join(" ")
    ?? id;
  return { label: bridgeName, color: bridgeColor(bridgeName), tag: "" };
}

function computeTags(quotes: BridgeQuote[]): Map<string, string> {
  const tags = new Map<string, string>();
  if (quotes.length < 2) return tags;
  const fastest  = quotes.reduce((a, b) => a.estimatedTimeSeconds < b.estimatedTimeSeconds ? a : b);
  tags.set(fastest.providerId, "Fastest");
  const byFee    = [...quotes].sort((a, b) => (BigInt(a.fee) < BigInt(b.fee) ? -1 : 1));
  const cheapest = byFee[0];
  if (cheapest && !tags.has(cheapest.providerId)) tags.set(cheapest.providerId, "Cheapest");
  return tags;
}

function fmtTime(seconds: number): string {
  if (seconds < 60) return `~${seconds}s`;
  return `~${Math.round(seconds / 60)}m`;
}

function fmtScore(score: number): string {
  return `${Math.round(score * 100)}`;
}

function trimAmount(s: string): string {
  if (!s.includes(".")) return s;
  return s.replace(/\.?0+$/, "");
}

// ── Chain badge ───────────────────────────────────────────────────────────────

const CHAIN_COLORS: Record<number, string> = {
  1: "#627EEA", 8453: "#0052FF", 42161: "#28A0F0",
  10: "#FF0420", 137: "#8247E5", 56: "#F0B90B", 43114: "#E84142",
};

const EXPLORER_TX: Record<number, string> = {
  1:     "https://etherscan.io/tx/",
  8453:  "https://basescan.org/tx/",
  42161: "https://arbiscan.io/tx/",
  10:    "https://optimistic.etherscan.io/tx/",
  137:   "https://polygonscan.com/tx/",
  56:    "https://bscscan.com/tx/",
  43114: "https://snowtrace.io/tx/",
};

function ChainBadge({ chain }: { chain: Chain }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full"
      style={{ background: CHAIN_COLORS[chain.id] + "22", color: CHAIN_COLORS[chain.id] ?? "#9ca3af" }}
    >
      <span
        className="w-2 h-2 rounded-full flex-shrink-0"
        style={{ background: CHAIN_COLORS[chain.id] ?? "#9ca3af" }}
      />
      {chain.name}
    </span>
  );
}

// ── Dropdown components ───────────────────────────────────────────────────────

function ChainDropdown({
  chains,
  selected,
  onSelect,
  label,
  excludeId,
}: {
  chains: Chain[];
  selected: Chain | null;
  onSelect: (c: Chain) => void;
  label: string;
  excludeId?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-2 bg-secondary/60 border border-border/50 rounded-xl px-3 py-2 text-sm font-medium text-foreground hover:border-primary/40 transition-colors w-full"
      >
        {selected ? (
          <>
            <span
              className="w-2.5 h-2.5 rounded-full flex-shrink-0"
              style={{ background: CHAIN_COLORS[selected.id] ?? "#9ca3af" }}
            />
            <span>{selected.name}</span>
          </>
        ) : (
          <span className="text-muted-foreground">{label}</span>
        )}
        <ChevronDown size={14} className="ml-auto text-muted-foreground" />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-0 right-0 bg-card border border-border/50 rounded-xl shadow-2xl overflow-hidden">
          {chains
            .filter(c => c.id !== excludeId)
            .map(c => (
              <button
                key={c.id}
                onClick={() => { onSelect(c); setOpen(false); }}
                className="flex items-center gap-2.5 w-full px-3 py-2.5 text-sm text-foreground hover:bg-secondary/60 transition-colors text-left"
              >
                <span
                  className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                  style={{ background: CHAIN_COLORS[c.id] ?? "#9ca3af" }}
                />
                {c.name}
                <span className="ml-auto text-xs text-muted-foreground">{c.nativeSymbol}</span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

function TokenDropdown({
  tokens,
  selected,
  onSelect,
  label,
}: {
  tokens: Token[];
  selected: Token | null;
  onSelect: (t: Token) => void;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-2 bg-secondary border border-border/50 rounded-xl px-3 py-2 text-sm font-semibold text-foreground hover:border-primary/40 transition-colors min-w-[110px]"
      >
        {selected ? (
          <>
            <span className="text-primary font-bold">{selected.symbol}</span>
          </>
        ) : (
          <span className="text-muted-foreground font-normal">{label}</span>
        )}
        <ChevronDown size={14} className="ml-auto text-muted-foreground" />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 right-0 min-w-[160px] bg-card border border-border/50 rounded-xl shadow-2xl overflow-hidden">
          {tokens.map(t => (
            <button
              key={t.address}
              onClick={() => { onSelect(t); setOpen(false); }}
              className="flex items-center gap-2.5 w-full px-3 py-2.5 text-sm text-foreground hover:bg-secondary/60 transition-colors text-left"
            >
              <span className="font-semibold text-primary">{t.symbol}</span>
              <span className="text-xs text-muted-foreground ml-auto">{t.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Quote row ─────────────────────────────────────────────────────────────────

function QuoteRow({
  quote,
  isBest,
  isSelected,
  onSelect,
  toToken,
  tag,
}: {
  quote: BridgeQuote;
  isBest: boolean;
  isSelected: boolean;
  onSelect: () => void;
  toToken: Token | null;
  tag?: string;
}) {
  const meta = providerMeta(quote.providerId, quote.routeMeta);

  return (
    <button
      onClick={onSelect}
      className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl border transition-all text-left ${
        isSelected
          ? "border-primary/60 bg-primary/5"
          : "border-border/50 bg-card hover:border-primary/30"
      }`}
    >
      {/* Provider */}
      <div className="flex flex-col min-w-[90px]">
        <span className="text-sm font-semibold text-foreground">{meta.label}</span>
        {tag && (
          <span
            className="text-[10px] font-medium px-1.5 py-0.5 rounded-full w-fit mt-0.5"
            style={{ background: meta.color + "22", color: meta.color }}
          >
            {tag}
          </span>
        )}
      </div>

      {/* Amount out */}
      <div className="flex-1 text-right">
        <div className="text-sm font-bold text-foreground">
          {trimAmount(quote.amountOutHuman)}
          <span className="text-muted-foreground font-normal ml-1">{toToken?.symbol}</span>
        </div>
        <div className="text-[11px] text-muted-foreground/60 mt-0.5">
          Fee: {trimAmount(quote.feeHuman)} · {fmtTime(quote.estimatedTimeSeconds)}
        </div>
      </div>

      {/* Score */}
      <div className="flex flex-col items-center min-w-[44px]">
        <span
          className="text-[11px] font-bold"
          style={{ color: meta.color }}
        >
          {fmtScore(quote.score)}
        </span>
        <span className="text-[9px] text-muted-foreground/60 uppercase tracking-wide">score</span>
      </div>

      {/* Best / selected indicator */}
      <div className="w-4 flex-shrink-0">
        {isSelected && <CheckCircle2 size={16} className="text-primary" />}
        {isBest && !isSelected && (
          <Zap size={14} className="text-yellow-400" />
        )}
      </div>
    </button>
  );
}

// ── Built-tx JSON viewer ──────────────────────────────────────────────────────

function TxViewer({ tx, warning, bridgeName }: { tx: BuiltTx; warning?: string; bridgeName?: string }) {
  const [copied, setCopied] = useState(false);
  const selector = tx.data.length >= 10 ? tx.data.slice(0, 10) : "None";
  const dataPreview = tx.data.length > 1_000 ? `${tx.data.slice(0, 1_000)}…` : tx.data;
  const json = JSON.stringify(tx, null, 2);

  function copy() {
    navigator.clipboard.writeText(json);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="bg-background border border-border/50 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-border/50">
        <span className="text-xs font-semibold text-primary uppercase tracking-wide">
          Transaction Payload{bridgeName ? ` · via ${bridgeName}` : ""}
        </span>
        <button
          onClick={copy}
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          <Copy size={12} />
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      {warning && (
        <div className="flex items-center gap-2 px-4 py-2 bg-yellow-500/10 border-b border-border/50">
          <AlertCircle size={13} className="text-yellow-400 flex-shrink-0" />
          <span className="text-[11px] text-yellow-300">{warning}</span>
        </div>
      )}
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-2 p-4 text-xs">
        <dt className="text-muted-foreground">Network</dt><dd>{tx.chainId}</dd>
        <dt className="text-muted-foreground">Contract target</dt><dd className="break-all font-mono">{tx.to}</dd>
        <dt className="text-muted-foreground">Native value</dt><dd className="break-all font-mono">{tx.value || "0"}</dd>
        <dt className="text-muted-foreground">Method selector</dt><dd className="font-mono">{selector}</dd>
        <dt className="text-muted-foreground">Calldata size</dt><dd>{Math.max(0, Math.floor((tx.data.length - 2) / 2))} bytes</dd>
      </dl>
      <details className="border-t border-border/50 px-4 py-3">
        <summary className="cursor-pointer text-xs text-muted-foreground">Bounded transaction data</summary>
        <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all text-[10px] text-primary font-mono">{dataPreview}</pre>
      </details>
    </div>
  );
}

// ── Main panel ────────────────────────────────────────────────────────────────

export function BridgeAggPanel({ walletAddress }: { walletAddress?: string }) {
  const storeAddress = useWalletStore(s => s.address);
  const walletProvider = useWalletStore(s => s.provider);
  const effectiveWallet = walletAddress ?? storeAddress ?? undefined;

  const [chains, setChains] = useState<Chain[]>([]);
  const [fromChain, setFromChain] = useState<Chain | null>(null);
  const [toChain, setToChain]     = useState<Chain | null>(null);
  const [fromTokens, setFromTokens] = useState<Token[]>([]);
  const [toTokens, setToTokens]     = useState<Token[]>([]);
  const [fromToken, setFromToken] = useState<Token | null>(null);
  const [toToken, setToToken]     = useState<Token | null>(null);
  const [amount, setAmount]       = useState("");
  const [quotes, setQuotes]       = useState<BridgeQuote[]>([]);
  const [selectedQuote, setSelectedQuote] = useState<BridgeQuote | null>(null);
  const [loadingQuotes, setLoadingQuotes] = useState(false);
  const [quoteError, setQuoteError]       = useState<string | null>(null);
  const [quotesWallet, setQuotesWallet] = useState<string | undefined>(undefined);
  const [builtTx, setBuiltTx]       = useState<{ tx: BuiltTx; warning?: string; bridgeName?: string } | null>(null);
  const [reviewAccepted, setReviewAccepted] = useState(false);
  const [buildingTx, setBuildingTx] = useState(false);
  const [buildTxError, setBuildTxError] = useState<string | null>(null);
  const [quoteAttempted, setQuoteAttempted] = useState(false);
  const [showQuoteDetails, setShowQuoteDetails] = useState(false);
  const [providerStatus, setProviderStatus] = useState<{ configured: boolean; reason: string } | null>(null);

  // Execute state
  const [executing,      setExecuting]      = useState(false);
  const [executeTxHash,  setExecuteTxHash]  = useState<string | null>(null);
  const [executeError,   setExecuteError]   = useState<string | null>(null);
  const [executeDone,    setExecuteDone]    = useState(false);

  async function handleExecute() {
    if (!BRIDGE_TRANSACTION_EXECUTION_ENABLED) {
      setExecuteError("Bridge transaction execution is unavailable. Quotes are display-only.");
      return;
    }
    if (!builtTx || !reviewAccepted || quotesWallet !== effectiveWallet) return;
    if (!effectiveWallet) {
      setExecuteError("Connect your wallet before executing this bridge.");
      return;
    }
    setExecuting(true);
    setExecuteError(null);
    setExecuteTxHash(null);
    try {
      const targetHex = "0x" + builtTx.tx.chainId.toString(16);
      let provider: any;

      if (walletProvider === "reown") {
        // WalletConnect/Reown wallets do not inject window.ethereum in mobile
        // browsers. Resolve the active AppKit connector for this exact account.
        const [{ getAppKitWagmiConfig }, { getAccount, getConnections, switchChain }] = await Promise.all([
          import("@/lib/reown-appkit"),
          import("@wagmi/core"),
        ]);
        const config = getAppKitWagmiConfig();
        const connection = getConnections(config).find(conn =>
          conn.accounts.some(account => account.toLowerCase() === effectiveWallet.toLowerCase())
        );
        if (!connection) {
          throw new Error("The connected WalletConnect session is unavailable. Reconnect your wallet and try again.");
        }
        provider = await connection.connector.getProvider();
        if (!provider?.request) throw new Error("The connected wallet cannot send bridge transactions.");
        if (getAccount(config).chainId !== builtTx.tx.chainId) {
          // Use wagmi's chain switch so WalletConnect receives the session update.
          await switchChain(config, { chainId: builtTx.tx.chainId });
        }
      } else {
        // Injected wallets such as MetaMask and Coinbase Wallet.
        provider = (window as any).ethereum;
        if (!provider?.request) {
          throw new Error("The connected wallet provider is unavailable. Reconnect your wallet and try again.");
        }
        const currentChain: string = await provider.request({ method: "eth_chainId" });
        if (currentChain.toLowerCase() !== targetHex.toLowerCase()) {
          await provider.request({
            method: "wallet_switchEthereumChain",
            params: [{ chainId: targetHex }],
          });
        }
      }

      // Never sign from a different account than the one shown as connected.
      let accounts: string[] = await provider.request({ method: "eth_accounts" });
      let from = accounts.find(account => account.toLowerCase() === effectiveWallet.toLowerCase());
      if (!from && walletProvider !== "reown") {
        accounts = await provider.request({ method: "eth_requestAccounts" });
        from = accounts.find(account => account.toLowerCase() === effectiveWallet.toLowerCase());
      }
      if (!from) throw new Error("The connected wallet account is not available in its transaction provider. Reconnect the same account and try again.");

      // M10: simulate first; a reverting/unexpected call never reaches signing.
      await provider.request({
        method: "eth_call",
        params: [{
          from, to: builtTx.tx.to, data: builtTx.tx.data,
          value: builtTx.tx.value && builtTx.tx.value !== "0"
                   ? "0x" + BigInt(builtTx.tx.value).toString(16) : "0x0",
        }, "latest"],
      });
      const txHash: string = await provider.request({
        method: "eth_sendTransaction",
        params: [{
          from,
          to:    builtTx.tx.to,
          data:  builtTx.tx.data,
          value: builtTx.tx.value && builtTx.tx.value !== "0"
                   ? "0x" + BigInt(builtTx.tx.value).toString(16)
                   : "0x0",
        }],
      });
      setExecuteTxHash(txHash);
      setExecuteDone(true);
    } catch (e: any) {
      const msg: string = e?.message ?? "Transaction failed";
      const isReject = /reject|cancel|denied|user refused/i.test(msg);
      if (!isReject) setExecuteError(msg.slice(0, 240));
    } finally {
      setExecuting(false);
    }
  }

  function resetExecute() {
    setExecuteDone(false);
    setExecuteTxHash(null);
    setExecuteError(null);
    setBuiltTx(null);
    setQuotes([]);
    setSelectedQuote(null);
    setBuildTxError(null);
  }

  // Wallet balance for the from-token
  const { balances: evmBals, loading: evmBalsLoading } = useEvmBalances(
    walletAddress ?? null,
    fromChain?.id ?? null,
  );
  const fromTokenBal = fromToken
    ? (evmBals.find(t => fromToken.isNative
        ? !!t.isNative && (t.chainId === undefined || t.chainId === fromChain?.id)
        : t.contractAddress?.toLowerCase() === fromToken.address.toLowerCase()
          && t.decimals === fromToken.decimals
          && (t.chainId === undefined || t.chainId === fromChain?.id))?.amount ?? 0)
    : 0;

  // Load chains on mount
  useEffect(() => {
    fetch(`${API_BASE}/bridge-agg/chains`)
      .then(r => r.json())
      .then(d => {
        setProviderStatus(d.providerStatus ?? null);
        setChains(d.chains ?? []);
        if (d.chains?.length >= 2) {
          setFromChain(d.chains[0]);
          setToChain(d.chains[2]); // Arbitrum
        }
      })
      .catch(() => {});
  }, []);

  // Load tokens when chains change
  useEffect(() => {
    if (!fromChain) return;
    fetch(`${API_BASE}/bridge-agg/tokens/${fromChain.id}`)
      .then(r => r.json())
      .then(d => {
        setFromTokens(d.tokens ?? []);
        setFromToken(d.tokens?.[0] ?? null);
      })
      .catch(() => {});
  }, [fromChain]);

  useEffect(() => {
    if (!toChain) return;
    fetch(`${API_BASE}/bridge-agg/tokens/${toChain.id}`)
      .then(r => r.json())
      .then(d => {
        setToTokens(d.tokens ?? []);
        setToToken(d.tokens?.[0] ?? null);
      })
      .catch(() => {});
  }, [toChain]);

  // Fetch quotes
  const fetchQuotes = useCallback(async () => {
    if (!effectiveWallet || !fromChain || !toChain || !fromToken || !toToken || !amount || parseFloat(amount) <= 0) return;
    setLoadingQuotes(true);
    setQuoteError(null);
    setQuotes([]);
    setSelectedQuote(null);
    setQuotesWallet(undefined);
    setBuiltTx(null);
    setReviewAccepted(false);
    try {
      const res = await fetch(`${API_BASE}/bridge-agg/quote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromChainId: fromChain.id,
          toChainId: toChain.id,
          fromTokenAddress: fromToken.address,
          toTokenAddress: toToken.address,
          amountIn: amount,
          userAddress: effectiveWallet,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Failed to fetch quotes");
      const currentWallet = walletAddress ?? useWalletStore.getState().address ?? undefined;
      if (currentWallet?.toLowerCase() !== effectiveWallet.toLowerCase()) return;
      setQuotes(data.quotes ?? []);
      setSelectedQuote(data.bestQuote ?? data.quotes?.[0] ?? null);
      setQuoteAttempted(true);
      if (!(data.quotes?.length) && data.providerError) setQuoteError(data.providerError);
      setQuotesWallet(effectiveWallet);
    } catch (e: unknown) {
      setQuoteError(e instanceof Error ? e.message : "Failed to fetch quotes");
    } finally {
      setLoadingQuotes(false);
    }
  }, [fromChain, toChain, fromToken, toToken, amount, effectiveWallet]);

  async function buildTx() {
    if (!BRIDGE_TRANSACTION_EXECUTION_ENABLED) {
      setBuildTxError("Bridge transaction execution is unavailable. Quotes are display-only.");
      return;
    }
    if (!selectedQuote || !fromChain || !toChain || !fromToken || !toToken ||
        !effectiveWallet || quotesWallet !== effectiveWallet) return;
    setBuildingTx(true);
    setBuiltTx(null);
    setReviewAccepted(false);
    setBuildTxError(null);
    try {
      const res = await fetch(`${API_BASE}/bridge-agg/build-tx`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: selectedQuote.providerId,
          fromChainId: fromChain.id,
          toChainId: toChain.id,
          fromTokenAddress: fromToken.address,
          toTokenAddress: toToken.address,
          amountIn: amount,
          userAddress: effectiveWallet,
          quote: selectedQuote,
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error ?? "Failed to build a transaction for this route");
      }

      const txr = data.tx as BuiltTx | undefined;
      if (!txr?.to || !txr?.data || txr.chainId !== fromChain.id) {
        throw new Error("The bridge returned an invalid transaction. Refresh quotes and try again.");
      }
      const currentWallet = walletAddress ?? useWalletStore.getState().address ?? undefined;
      if (currentWallet?.toLowerCase() !== effectiveWallet.toLowerCase()) {
        throw new Error("The connected wallet changed. Refresh quotes and rebuild the transaction.");
      }

      setBuiltTx({
        tx: txr,
        bridgeName: typeof selectedQuote.routeMeta?.bridgeName === "string"
          ? selectedQuote.routeMeta.bridgeName
          : selectedQuote.providerId,
      });
    } catch (e: unknown) {
      setBuildTxError(e instanceof Error ? e.message : "Build transaction failed");
    } finally {
      setBuildingTx(false);
    }
  }

  useEffect(() => {
    setQuotes([]);
    setSelectedQuote(null);
    setQuotesWallet(undefined);
    setBuiltTx(null);
    setReviewAccepted(false);
    setBuildTxError(null);
    setShowQuoteDetails(false);
  }, [effectiveWallet]);

  useEffect(() => { setShowQuoteDetails(false); },
    [amount, fromChain?.id, toChain?.id, fromToken?.address, toToken?.address, selectedQuote?.providerId]);

  // Swap chains — tokens are reset by the useEffect that fires on chain change
  function swapChains() {
    const fc = fromChain, tc = toChain;
    setFromChain(tc); setToChain(fc);
    setFromToken(null); setToToken(null);
    setQuotes([]); setSelectedQuote(null); setBuiltTx(null); setBuildTxError(null);
  }

  const bestQuote = quotes[0] ?? null;
  const canFetch = !!(effectiveWallet && fromChain && toChain && fromToken && toToken && parseFloat(amount) > 0);

  return (
    <div className="max-w-xl mx-auto space-y-4">

      {/* ── Header ─────────────────────────────────────────────── */}
      <div className="text-center pb-1">
        <h2 className="text-lg font-semibold text-foreground">Bridge</h2>
        <p className="text-xs text-muted-foreground mt-0.5">Socket bridge routes, sorted by score</p>
      </div>
      {!BRIDGE_TRANSACTION_EXECUTION_ENABLED && (
        <p className="rounded-xl border border-amber-400/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-200" role="status">
          Bridge quotes are display-only. Building or signing bridge transactions is unavailable.
          {providerStatus && !providerStatus.configured ? ` ${providerStatus.reason}` : ""}
        </p>
      )}

      {/* ── From card ───────────────────────────────────────────── */}
      <div className="bg-card border border-border/50 rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground font-medium uppercase tracking-wide">From</span>
          {fromChain && <ChainBadge chain={fromChain} />}
        </div>

        <ChainDropdown
          chains={chains}
          selected={fromChain}
          onSelect={c => { setFromChain(c); setQuotes([]); setSelectedQuote(null); setBuiltTx(null); }}
          label="Select network"
          excludeId={toChain?.id}
        />

        {/* Balance row */}
        {walletAddress && fromToken && (
          <div className="flex items-center justify-between text-[11px] px-0.5 -mb-1">
            <span className="text-muted-foreground">Available</span>
            {evmBalsLoading && evmBals.length === 0
              ? <span className="text-muted-foreground/50 animate-pulse">loading…</span>
              : <button
                  onClick={() => fromTokenBal > 0 ? setAmount(fromTokenBal.toFixed(6)) : undefined}
                  className={fromTokenBal > 0 ? "text-primary font-semibold" : "text-muted-foreground/60 pointer-events-none"}
                >
                  {fromTokenBal < 0.0001 && fromTokenBal > 0
                    ? fromTokenBal.toFixed(8)
                    : fromTokenBal < 1
                      ? fromTokenBal.toFixed(6)
                      : fromTokenBal.toFixed(4)} {fromToken.symbol}{fromTokenBal > 0 ? " MAX" : ""}
                </button>
            }
          </div>
        )}

        <div className="flex items-center gap-3">
          <div className="flex-1 relative">
            <input
              type="number"
              min="0"
              step="any"
              value={amount}
              onChange={e => { setAmount(e.target.value); setQuotes([]); setSelectedQuote(null); setBuiltTx(null); }}
              placeholder="0.0"
              className="w-full bg-secondary/60 border border-border/50 rounded-xl px-4 py-3 text-xl font-bold text-foreground placeholder:text-muted-foreground/40 focus:outline-none focus:border-primary/50 transition-colors"
            />
          </div>
          <TokenDropdown
            tokens={fromTokens}
            selected={fromToken}
            onSelect={t => { setFromToken(t); setQuotes([]); setSelectedQuote(null); setBuiltTx(null); }}
            label="Token"
          />
        </div>

        {/* Min/Max from quotes */}
        {quotes.length > 0 && fromToken && (
          <div className="flex items-center justify-between text-[10px] px-1 -mt-1">
            <span className="text-muted-foreground/55">
              Min: {parseFloat(quotes[quotes.length - 1]?.amountInHuman ?? "0") > 0
                ? parseFloat(quotes[quotes.length - 1].amountInHuman).toFixed(4)
                : "—"} {fromToken.symbol}
            </span>
            <span className="text-muted-foreground/40">
              Max: {parseFloat(quotes[0]?.amountInHuman ?? "0") > 0
                ? parseFloat(quotes[0].amountInHuman).toFixed(4)
                : "—"} {fromToken.symbol}
            </span>
          </div>
        )}
      </div>

      {/* ── Swap direction button ────────────────────────────────── */}
      <div className="flex items-center justify-center -my-1">
        <button
          onClick={swapChains}
          className="w-9 h-9 rounded-full bg-secondary/60 border border-border/50 flex items-center justify-center hover:border-primary/40 hover:bg-secondary transition-all"
        >
          <ArrowUpDown size={16} className="text-muted-foreground" />
        </button>
      </div>

      {/* ── To card ─────────────────────────────────────────────── */}
      <div className="bg-card border border-border/50 rounded-2xl p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground font-medium uppercase tracking-wide">To</span>
          {toChain && <ChainBadge chain={toChain} />}
        </div>

        <ChainDropdown
          chains={chains}
          selected={toChain}
          onSelect={c => { setToChain(c); setQuotes([]); setSelectedQuote(null); setBuiltTx(null); }}
          label="Select network"
          excludeId={fromChain?.id}
        />

        <div className="flex items-center gap-3">
          <div className="flex-1 relative">
            <div className="w-full bg-secondary/60 border border-border/50 rounded-xl px-4 py-3 text-xl font-bold text-foreground">
              {selectedQuote ? (
                <span className="text-primary">
                  {trimAmount(selectedQuote.amountOutHuman)}
                </span>
              ) : (
                <span className="text-muted-foreground/40">—</span>
              )}
            </div>
          </div>
          <TokenDropdown
            tokens={toTokens}
            selected={toToken}
            onSelect={t => { setToToken(t); setQuotes([]); setSelectedQuote(null); setBuiltTx(null); }}
            label="Token"
          />
        </div>

        {selectedQuote && (
          <div className="flex items-center gap-3 text-xs text-muted-foreground pt-1">
            <span className="flex items-center gap-1">
              <Clock size={11} />
              {fmtTime(selectedQuote.estimatedTimeSeconds)}
            </span>
            <span>·</span>
            <span>Fee: {trimAmount(selectedQuote.feeHuman)} {fromToken?.symbol}</span>
            <span>·</span>
            <span>Slippage: {(selectedQuote.slippageBps / 100).toFixed(2)}%</span>
          </div>
        )}
      </div>

      {/* ── Get Quotes button ────────────────────────────────────── */}
      <button
        onClick={fetchQuotes}
        disabled={!canFetch || loadingQuotes}
        className="w-full flex items-center justify-center gap-2.5 bg-primary text-primary-foreground font-bold rounded-xl py-3.5 text-sm hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      >
        {loadingQuotes ? (
          <>
            <RefreshCw size={15} className="animate-spin" />
            Getting Socket quotes...
          </>
        ) : !effectiveWallet ? (
          <>Connect wallet to get bridge quotes</>
        ) : !fromChain || !toChain || !fromToken || !toToken ? (
          <>Select networks and tokens</>
        ) : !(parseFloat(amount) > 0) ? (
          <>Enter an amount</>
        ) : (
          <>
            <RefreshCw size={15} />
            Get Socket Quotes
          </>
        )}
      </button>

      {/* ── Quote error ──────────────────────────────────────────── */}
      {quoteError && (
        <div className="flex items-center gap-2.5 bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3">
          <AlertCircle size={14} className="text-red-400 flex-shrink-0" />
          <span className="text-sm text-red-300">{quoteError}</span>
        </div>
      )}

      {quoteAttempted && !loadingQuotes && quotes.length === 0 && !quoteError && (
        <div className="rounded-xl border border-border/40 bg-muted/20 px-4 py-3 text-sm text-muted-foreground" role="status">
          No Socket bridge route for this pair and amount. Try a different amount, token or network — no funds were moved.
        </div>
      )}

      {/* ── Quotes table ─────────────────────────────────────────── */}
      {quotes.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Routes</span>
            <span className="text-[11px] text-muted-foreground/60">
              {quotes.length} Socket route{quotes.length > 1 ? "s" : ""} · sorted by score
            </span>
          </div>

          {/* Column headers */}
          <div className="grid grid-cols-4 px-4 pb-1">
            <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wide">Provider</span>
            <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wide text-right col-span-2">You Get</span>
            <span className="text-[10px] text-muted-foreground/60 uppercase tracking-wide text-right">Score</span>
          </div>

          {(() => {
            const tags = computeTags(quotes);
            return quotes.map((q, i) => (
              <QuoteRow
                key={q.providerId}
                quote={q}
                isBest={i === 0}
                isSelected={selectedQuote?.providerId === q.providerId}
                onSelect={() => { setSelectedQuote(q); setBuiltTx(null); }}
                toToken={toToken}
                tag={tags.get(q.providerId)}
              />
            ));
          })()}
        </div>
      )}

      {/* ── Build Transaction button ─────────────────────────────── */}
      {selectedQuote && !builtTx && (
        <button
          onClick={() => { if (!BRIDGE_TRANSACTION_EXECUTION_ENABLED) { setShowQuoteDetails(v => !v); return; } void buildTx(); }}
          disabled={buildingTx || (BRIDGE_TRANSACTION_EXECUTION_ENABLED && (!effectiveWallet || quotesWallet !== effectiveWallet))}
          className="w-full flex items-center justify-center gap-2.5 bg-card border border-primary/40 text-primary font-semibold rounded-xl py-3 text-sm hover:bg-primary/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          {buildingTx ? (
            <>
              <RefreshCw size={14} className="animate-spin" />
              Building transaction...
            </>
          ) : (
            <>
              <ArrowRight size={14} />
                {BRIDGE_TRANSACTION_EXECUTION_ENABLED
                  ? `Build Transaction via ${providerMeta(selectedQuote.providerId).label}`
                  : "View quote details · Bridge execution unavailable"}
            </>
          )}
        </button>
      )}

      {showQuoteDetails && selectedQuote && !BRIDGE_TRANSACTION_EXECUTION_ENABLED && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-xs leading-relaxed text-amber-200 space-y-1" role="status">
          <p className="font-semibold">Quote details · execution unavailable</p>
          <p>{amount} {fromToken?.symbol} on {fromChain?.name} → ≈{trimAmount(selectedQuote.amountOutHuman)} {toToken?.symbol} on {toChain?.name} via Socket{selectedQuote.routeMeta?.bridgeName ? ` (${String(selectedQuote.routeMeta.bridgeName)})` : ""}.</p>
          <p>Fee ≈{trimAmount(selectedQuote.feeHuman)} {fromToken?.symbol} · estimated {fmtTime(selectedQuote.estimatedTimeSeconds)} · slippage {(selectedQuote.slippageBps / 100).toFixed(2)}%. Estimates can change.</p>
          <p>Bridge transaction building and signing are disabled, so no transaction was built and no signature was requested. Do not send funds.</p>
        </div>
      )}

      {/* ── Build tx error ───────────────────────────────────────── */}
      {buildTxError && (
        <div className="flex items-center gap-2.5 bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3">
          <AlertCircle size={14} className="text-red-400 flex-shrink-0" />
          <span className="text-sm text-red-300">{buildTxError}</span>
        </div>
      )}

      {/* ── Execute Bridge ────────────────────────────────────────── */}
      {builtTx && !executeDone && (
        <div className="space-y-2">
          <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs">
            <p className="font-semibold text-amber-300">Review this bridge before signing</p>
            <p className="mt-1 text-muted-foreground">
              {amount} {fromToken?.symbol} on {fromChain?.name} is routed to about{" "}
              {selectedQuote?.amountOutHuman ?? selectedQuote?.amountOut} {toToken?.symbol} on{" "}
              {toChain?.name}, for wallet <span className="font-mono break-all">{effectiveWallet}</span>.
              Confirm the contract target and transaction value below.
            </p>
          </div>
          <TxViewer tx={builtTx.tx} warning={builtTx.warning} bridgeName={builtTx.bridgeName} />
          <label className="flex items-start gap-2 rounded-xl border border-border/60 p-3 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={reviewAccepted}
              onChange={(event) => setReviewAccepted(event.target.checked)}
              disabled={executing}
              className="mt-0.5 accent-primary"
            />
            <span>I reviewed the route, recipient wallet, network, contract target, and transaction data.</span>
          </label>
          {/* Execute button */}
          <button
            onClick={handleExecute}
            disabled={executing || !reviewAccepted || quotesWallet !== effectiveWallet}
            className="w-full flex items-center justify-center gap-2.5 bg-primary text-primary-foreground font-bold rounded-xl py-3.5 text-sm hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {executing ? (
              <>
                <Loader2 size={15} className="animate-spin" />
                Sign in wallet…
              </>
            ) : (
              <>
                <ArrowRight size={15} />
                Execute Bridge via {builtTx.bridgeName ?? "Socket"}
              </>
            )}
          </button>

          {/* Execute error */}
          {executeError && (
            <div className="flex items-center gap-2.5 bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3">
              <AlertCircle size={14} className="text-red-400 flex-shrink-0" />
              <span className="text-sm text-red-300">{executeError}</span>
            </div>
          )}

          <button
            onClick={() => { setBuiltTx(null); setExecuteError(null); }}
            className="w-full text-xs text-muted-foreground hover:text-foreground transition-colors py-1"
          >
            ← Back to quotes
          </button>
        </div>
      )}

      {/* ── Bridge success ────────────────────────────────────────── */}
      {executeDone && (
        <div className="bg-green-500/10 border border-green-500/30 rounded-xl px-4 py-4 space-y-3">
          <div className="flex items-center gap-2 text-green-400 font-semibold text-sm">
            <CheckCircle2 size={16} />
            Bridge submitted! Tokens are on their way.
          </div>
          {executeTxHash && (
            <a
              href={`${EXPLORER_TX[builtTx?.tx.chainId ?? fromChain?.id ?? 1] ?? "https://etherscan.io/tx/"}${executeTxHash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1.5 text-xs text-cyan-400 hover:text-cyan-300 underline"
            >
              <ExternalLink size={11} />
              View on explorer
            </a>
          )}
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            Settlement time varies by bridge. Your balance will update once confirmed on the destination chain.
          </p>
          <button
            onClick={resetExecute}
            className="text-xs text-muted-foreground underline hover:text-foreground"
          >
            Make another bridge
          </button>
        </div>
      )}

      {/* ── Scoring legend ───────────────────────────────────────── */}
      {quotes.length > 0 && (
        <div className="bg-card border border-border/50 rounded-xl px-4 py-3">
          <p className="text-[11px] text-muted-foreground/60 leading-relaxed">
            Score = fees (50%) + time (30%) + slippage (20%), min-max normalised.
            Higher is better. Select any route to bridge with it.
          </p>
        </div>
      )}
    </div>
  );
}
