import { useRememberedView } from "@/hooks/useRememberedView";
import React, { useState, useEffect, useCallback, useRef } from "react";
import { useSEO } from "@/hooks/useSEO";
import { createPortal } from "react-dom";
import {
  Heart, MessageCircle, Share2, Zap, BadgeCheck, Search,
  TrendingUp, PlusSquare, User, ChevronLeft, X, Upload,
  Flame, Clock, Star, Lock, Layers, Copy, Send, Globe,
  AtSign, Camera, ArrowUpRight, ArrowDownRight,
  UserPlus, UserCheck, BarChart2, Grid3X3, Activity,
  ShoppingBag, Settings, ChevronRight, RefreshCw, Sparkles, ExternalLink, Edit3, Link, ImageIcon, MessagesSquare,
} from "lucide-react";
import { useWalletStore } from "@/store/useWalletStore";
import { useEvmBalances } from "@/hooks/useEvmBalances";
import { useBsvBalance } from "@/hooks/useBsvBalance";
import { resolveNftSpendBalance } from "@/lib/nftBalance";
import { useLocation } from "wouter";
import { deriveChannelKey, encryptMessage, decryptMessage } from "@/lib/chatCrypto";
import { useHybridBalance } from "@/hooks/useHybridBalance";
import { signCreatorTradeChallenge } from "@/lib/tradeSig";
import { signWalletMessage } from "@/lib/tradeAuth";
import {
  buildPostContext, buildLikeContext, buildCommentContext,
  buildSocialMintContext, buildNftBuyContext, buildNftBidContext,
  paidNftSupport, decimalToWeiExact, requiredConfirmations, undeliverableListingReason, isEvmAddress,
  PAID_NFT_DISABLED, PAID_NFT_DISABLED_REASON,
  signSocialMutation, signCreatorProfileAction,
} from "@/lib/signedChallenge";
import { sendEvmTransfer, switchEvmNetwork, waitForEvmTransaction } from "@/lib/reown";
import { runPaidNftFlow, PaidFlowError } from "@/lib/nftPaidFlow";
import { loadPendingTx, savePendingTx } from "@/lib/nftPendingRecovery";
import { useToast } from "@/hooks/use-toast";
import { MediaCapture } from "@/components/MediaCapture";
import {
  NftPaidActionsUnavailableNotice,
  NFT_PAID_ACTIONS_AVAILABLE,
  NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE,
} from "@/components/NftPaidActionsUnavailableNotice";
import {
  buildAiPollHeaders,
  pickDefaultProvider,
  readAiProviderAvailability,
  type AiImageProvider,
  type AiProviderAvailability,
} from "@/lib/aiImageGenerate";

const API = (import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "") + "/api";

/** Only allow http/https URLs or raster-format data URIs for image src attributes.
 *  SVG is excluded because it can contain embedded JavaScript. */
function sanitizeImageUrl(url: string): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "http:") return u.href;
    if (u.protocol === "data:" && /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(url)) return url;
  } catch { /* invalid URL */ }
  return "";
}

function Portal({ children }: { children: React.ReactNode }) {
  const target = typeof document !== "undefined"
    ? (document.getElementById("modal-root") ?? document.body)
    : null;

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, []);

  if (!target) return null;
  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: 9999, pointerEvents: "auto", display: "flex", flexDirection: "column" }}>
      {children}
    </div>,
    target
  );
}

interface Post {
  id: string; creator: string; creator_name: string; creator_avatar: string;
  title: string; description: string; image_url: string; category: string;
  chain: string; mint_price: string; mint_currency: string; mint_price_usd: string;
  mint_count: number; max_supply: number | null; like_count: number;
  comment_count: number; is_verified: boolean; tags: string;
  created_at: string;
}
interface Comment {
  id: string; wallet_address: string; display_name: string;
  content: string; created_at: string;
}
interface Creator {
  address: string; username: string; bio: string; avatar_url: string;
  cover_url: string; website: string; twitter: string; instagram: string;
  is_verified: boolean; follower_count: number; following_count: number;
  post_count: number; symbol: string; coin_name: string;
  price_usd: number; market_cap_usd: number; ath_usd: number;
  volume_24h_usd: number; holder_count: number; circulating_supply: number;
  total_supply: number; virtual_bsv: number; virtual_tokens: number;
  price_bsv: number; trade_count: number;
}
interface Holding { coin_creator: string; holder: string; amount: number; username: string; symbol: string; price_usd: number; market_cap_usd: number; }

function shortAddr(a: string) { return a?.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : (a ?? "—"); }
// Auto-generated coin symbols are the last few uppercase hex chars of the
// creator's wallet address. Treat those as addresses so we hide them when a
// real handle exists — trading is keyed off the handle, not the raw address.
function isAddrLikeSymbol(s?: string) {
  if (!s) return true;
  const t = s.trim();
  return t.length === 0 || /^[0-9A-F]{4,8}$/.test(t);
}
const MIN_ADDRESS_LIKE_LENGTH = 24;
function isAddressLike(value: string) {
  const v = value.trim();
  if (!v) return false;
  if (v.includes("…")) return true;
  if (v.startsWith("0x")) return true;
  return new RegExp(`^[A-Za-z0-9]{${MIN_ADDRESS_LIKE_LENGTH},}$`).test(v);
}
function commentHandle(comment: Comment) {
  const displayName = comment.display_name?.trim();
  if (displayName && !isAddressLike(displayName)) return displayName;
  return "user";
}
function fmtNum(raw: unknown) {
  const n = Number(raw);
  if (!n || !isFinite(n)) return "0";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString();
}
function fmtUsd(raw: unknown) {
  const n = Number(raw);
  if (!n || !isFinite(n)) return "$0";
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  if (n < 0.001) return `$${n.toFixed(8)}`;
  if (n < 1) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function safePrice(v: unknown, decimals = 4) {
  const n = Number(v);
  return isFinite(n) ? n.toFixed(decimals) : "0.0000";
}
function getNftProfileAddress({
  address,
  provider,
  network: _network,
  internalEvmAddress,
}: {
  address: string | null;
  provider: string | null;
  network: string | null;
  internalEvmAddress: string | null;
}) {
  // For Orah wallet users, use the stable internally-derived EVM address so
  // chain switches never change their NFT profile identity ("one seed, one profile").
  // internalEvmAddress persists through disconnect intentionally, so we must
  // gate on the active provider — otherwise it leaks into MetaMask/WalletConnect
  // sessions and shows the wrong address.
  if (provider === "orah-wallet" && internalEvmAddress) return internalEvmAddress;
  // For all external wallets (MetaMask, WalletConnect, ThirdWeb, etc.) use
  // whichever address they actually connected with.
  if (!address) return null;
  return address;
}
function timeAgo(iso: string) {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s`; if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`; return `${Math.floor(s / 86400)}d`;
}

const CATEGORIES = ["all", "art", "generative", "relics", "utility", "governance", "bridge", "ai"];
const CAT_ICONS: Record<string, string> = {
  all: "🌐", art: "🎨", generative: "⚡", relics: "🏛️",
  utility: "🔧", governance: "🗳️", bridge: "🌉", ai: "🤖",
};
const CHAINS = ["BSV", "ETH", "BASE", "BNB", "MATIC", "ARB", "OP", "SOL", "BTC", "BCH"];
const CHAIN_COLOR: Record<string, string> = {
  BSV: "#00ff88", ETH: "#627eea", BASE: "#0052ff", BNB: "#f3ba2f",
  MATIC: "#8247e5", ARB: "#12aaff", OP: "#ff0420", SOL: "#9945ff",
  BTC: "#f7931a", BCH: "#4caf50",
};
// Chain → EVM chainId. Non-EVM chains (BSV/SOL/BTC/BCH) are intentionally absent
// so the wallet keeps its current network for those — only the feed filter changes.
const EVM_CHAIN_IDS_FOR_NFT: Record<string, number> = {
  ETH: 1, OP: 10, BASE: 8453, ARB: 42161, BNB: 56, MATIC: 137,
};
const HIGH_PRICE_IMPACT_THRESHOLD_PERCENT = 3;

function Avatar({ src, name, size = 36, ring }: { src?: string; name?: string; size?: number; ring?: boolean }) {
  const [err, setErr] = useState(false);
  const fallback = (
    <div style={{
      width: size, height: size,
      background: ring ? "transparent" : "linear-gradient(135deg,#00ff88,#00aaff)",
      borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center",
      fontWeight: 700, fontSize: size * 0.4, color: "#000", flexShrink: 0,
    }}>
      {ring ? (
        <div style={{
          width: size - 6, height: size - 6, borderRadius: "50%",
          background: "linear-gradient(135deg,#00ff88,#00aaff)",
          display: "flex", alignItems: "center", justifyContent: "center",
          color: "#000", fontWeight: 700, fontSize: (size - 6) * 0.4,
        }}>{name?.[0]?.toUpperCase() ?? "?"}</div>
      ) : name?.[0]?.toUpperCase() ?? "?"}
    </div>
  );
  if (err || !src) return fallback;
  return (
    <div style={{ width: size, height: size, borderRadius: "50%", overflow: "hidden", flexShrink: 0,
      ...(ring ? { padding: 3, background: "linear-gradient(135deg,#00ff88,#00aaff)", boxSizing: "border-box" as const } : {}) }}>
      <img src={src} alt={name} onError={() => setErr(true)} style={{ width: "100%", height: "100%", objectFit: "cover", borderRadius: "50%" }} />
    </div>
  );
}

function SupplyBar({ minted, max }: { minted: number; max: number | null }) {
  if (!max) return null;
  const pct = Math.min((minted / max) * 100, 100);
  return (
    <div className="mt-2">
      <div className="flex justify-between text-[10px] mb-0.5 text-muted-foreground">
        <span>{fmtNum(minted)} collection records</span>
        <span>{max - minted > 0 ? `${max - minted} left` : "SOLD OUT"}</span>
      </div>
      <div className="h-1 rounded-full overflow-hidden bg-muted/30">
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: pct >= 95 ? "#ff4444" : pct >= 70 ? "#ffaa00" : "#00ff88" }} />
      </div>
    </div>
  );
}

function TradeSheet({ creator, onClose }: { creator: Creator; onClose: () => void }) {
  const [mode, setMode] = useState<"buy" | "sell">("buy");
  const [bsvAmount, setBsvAmount] = useState("0.01");
  const [tokenAmount, setTokenAmount] = useState("1000000");
  const [quote, setQuote] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState<any>(null);
  const [error, setError] = useState("");
  const { address, network, chainId, balance: storeBalance, provider } = useWalletStore();
  const isEvm = !address || network === "evm" || (!!address && address.startsWith("0x"));
  const isOrahWallet = provider === "orah-wallet";

  useBsvBalance();
  const { balances: evmBalances } = useEvmBalances(isEvm ? address : null, chainId ?? null);

  const nativeEvmBalance = evmBalances?.find(b => b.isNative);
  const availableBsvNum = isEvm && !isOrahWallet
    ? (nativeEvmBalance ? Number(nativeEvmBalance.amount) || 0 : 0)
    : parseFloat(String(storeBalance ?? "0")) || 0;
  const hasLoadedBalance = isEvm && !isOrahWallet
    ? (evmBalances != null && evmBalances.length > 0)
    : storeBalance != null;
  const nativeSymbol = isEvm && !isOrahWallet ? (nativeEvmBalance?.symbol ?? "ETH") : "BSV";
  const availableLabel = isEvm && !isOrahWallet
    ? (nativeEvmBalance ? `${Number(nativeEvmBalance.amount).toFixed(4)} ${nativeEvmBalance.symbol ?? "ETH"}` : null)
    : storeBalance != null ? `${parseFloat(String(storeBalance)).toFixed(6)} BSV` : null;

  const [holdingAmount, setHoldingAmount] = useState<number | null>(null);
  useEffect(() => {
    if (mode !== "sell" || !address) { setHoldingAmount(null); return; }
    fetch(`${API}/social/holdings/${address}/coin/${creator.address}`)
      .then(r => r.json())
      .then(d => setHoldingAmount(parseFloat(d.amount) || 0))
      .catch(() => setHoldingAmount(null));
  }, [mode, address, creator.address]);

  const parsedBsvAmount = parseFloat(bsvAmount) || 0;
  const parsedTokenAmount = parseFloat(tokenAmount) || 0;
  const insufficientFunds = mode === "buy" && hasLoadedBalance && parsedBsvAmount > availableBsvNum;
  const insufficientTokens = mode === "sell" && holdingAmount !== null && parsedTokenAmount > holdingAmount;
  const canTrade = !insufficientFunds && !insufficientTokens;

  const [, navigate] = useLocation();

  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        const params = (mode === "buy"
          ? `type=buy&bsv_amount=${bsvAmount}`
          : `type=sell&token_amount=${tokenAmount}`) + `&payment_asset=${nativeSymbol}`;
        const r = await fetch(`${API}/social/quote/${creator.address}?${params}`);
        if (r.ok) setQuote(await r.json());
      } catch {}
    }, 400);
    return () => clearTimeout(t);
  }, [mode, bsvAmount, tokenAmount, creator.address]);

  async function doTrade() {
    if (!address) { navigate("/settings"); return; }
    if (!canTrade) return;
    setLoading(true); setError("");
    try {
      const amountStr = mode === "buy"
        ? String(parseFloat(bsvAmount))
        : String(parseFloat(tokenAmount));
      const sig = await signCreatorTradeChallenge({
        walletAddress: address, provider,
        creator: creator.address, side: mode, amount: amountStr, asset: nativeSymbol,
      });
      const res = await fetch(`${API}/social/creators/${creator.address}/trade`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          trader: address, trade_type: mode,
          bsv_amount: mode === "buy" ? parseFloat(bsvAmount) : undefined,
          token_amount: mode === "sell" ? parseFloat(tokenAmount) : undefined,
          payment_asset: nativeSymbol,
          nonce: sig.nonce, signature: sig.signature,
        }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error ?? "Trade failed");
      setSuccess(d);
    } catch (err: any) { setError(err.message); }
    finally { setLoading(false); }
  }

  return (
    <Portal>
    <div className="w-full h-full flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }} onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl p-6" style={{ background: "hsl(var(--card))" }} onClick={e => e.stopPropagation()}>
        {success ? (
          <div className="text-center py-8">
            <div className="text-5xl mb-3">{mode === "buy" ? "🚀" : "💸"}</div>
            <h3 className="text-xl font-bold mb-1 text-foreground">{mode === "buy" ? "Bought!" : "Sold!"}</h3>
            <p className="text-sm mb-4 text-muted-foreground">
              {mode === "buy" ? `+${fmtNum(success.tokensExchanged)} ${isAddrLikeSymbol(creator.symbol) ? (creator.username || "tokens") : `$${creator.symbol}`}` : `+${safePrice(success.bsvExchanged)} ${nativeSymbol}`}
            </p>
            <p className="text-[10px] text-muted-foreground mb-4">New market cap: {fmtUsd(success.newMarketCap)}</p>
            <button onClick={onClose} className="px-6 py-2 rounded-xl text-sm font-bold" style={{ background: "#00ff88", color: "#000" }}>Done</button>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <Avatar src={creator.avatar_url} name={creator.username} size={28} />
                <span className="font-bold text-foreground">{creator.username || (isAddrLikeSymbol(creator.symbol) ? "Anon" : `$${creator.symbol}`)}</span>
              </div>
              <button onClick={onClose}><X size={20} className="text-muted-foreground" /></button>
            </div>
            <div className="flex gap-1 mb-4 p-1 rounded-xl bg-muted/30">
              {(["buy", "sell"] as const).map(m => (
                <button key={m} onClick={() => setMode(m)}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold transition-all ${mode === m ? (m === "buy" ? "bg-green-500/20 text-green-400" : "bg-red-500/20 text-red-400") : "text-muted-foreground"}`}>
                  {m.toUpperCase()}
                </button>
              ))}
            </div>
            {mode === "buy" ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs text-muted-foreground">{nativeSymbol} Amount</label>
                  {availableLabel && (
                    <span className="text-xs text-muted-foreground">
                      Available: <span className={`font-mono ${insufficientFunds ? "text-red-400" : "text-foreground"}`}>{availableLabel}</span>
                    </span>
                  )}
                </div>
                <input type="number" value={bsvAmount} onChange={e => setBsvAmount(e.target.value)} step="0.001" min="0.001"
                  className={`w-full px-3 py-2 rounded-xl text-sm bg-muted/30 border text-foreground outline-none transition-colors ${insufficientFunds ? "border-red-500/60" : "border-border focus:border-primary"}`} />
                {insufficientFunds && <p className="text-xs text-red-400">Insufficient balance</p>}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs text-muted-foreground">Token Amount</label>
                  {holdingAmount !== null && (
                    <span className="text-xs text-muted-foreground">
                      Held: <span className={`font-mono ${insufficientTokens ? "text-red-400" : "text-foreground"}`}>{fmtNum(holdingAmount)}</span>
                    </span>
                  )}
                </div>
                <input type="number" value={tokenAmount} onChange={e => setTokenAmount(e.target.value)} step="1" min="1"
                  className={`w-full px-3 py-2 rounded-xl text-sm bg-muted/30 border text-foreground outline-none transition-colors ${insufficientTokens ? "border-red-500/60" : "border-border focus:border-primary"}`} />
                {insufficientTokens && <p className="text-xs text-red-400">Insufficient token balance</p>}
              </div>
            )}
            {quote && (
              <div className="mt-3 p-3 rounded-xl bg-muted/20 space-y-1 text-xs text-muted-foreground">
                <div className="flex justify-between"><span>Est. receive</span><span className="font-mono text-foreground">{mode === "buy" ? `${fmtNum(quote.tokensOut)} ${isAddrLikeSymbol(creator.symbol) ? "tokens" : `$${creator.symbol}`}` : `${safePrice(quote.bsvOut)} ${nativeSymbol}`}</span></div>
                <div className="flex justify-between"><span>Price impact</span><span className="font-mono" style={{ color: (quote.priceImpact ?? 0) > HIGH_PRICE_IMPACT_THRESHOLD_PERCENT ? "#ff4444" : "#00ff88" }}>{safePrice(quote.priceImpact, 2)}%</span></div>
              </div>
            )}
            {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
            <button onClick={doTrade} disabled={loading || !canTrade}
              className="w-full mt-4 py-3 rounded-xl font-bold text-sm disabled:opacity-50 transition-all"
              style={{ background: insufficientFunds || insufficientTokens ? "#555" : mode === "buy" ? "#00ff88" : "#ff4444", color: insufficientFunds || insufficientTokens ? "#fff" : "#000" }}>
              {loading ? "Processing…" : insufficientFunds ? "Insufficient Balance" : insufficientTokens ? "Insufficient Tokens" : `${mode === "buy" ? "Buy" : "Sell"} ${isAddrLikeSymbol(creator.symbol) ? (creator.username || "tokens") : `$${creator.symbol}`}`}
            </button>
          </>
        )}
      </div>
    </div>
    </Portal>
  );
}

function FeedTab({ likedIds, onLike, onMint, onOpen, onCreator }: {
  likedIds: Set<string>; onLike: (id: string) => void; onMint: (p: Post) => void;
  onOpen: (p: Post) => void; onCreator: (a: string) => void;
}) {
  const [posts, setPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState(true);
  const [sort, setSort] = useState<"hot" | "new" | "top">("hot");
  const [cat, setCat] = useState("all");
  const [chain, setChain] = useState("all");
  const switchChain = useWalletStore(s => s.switchChain);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ sort, limit: "50" });
      if (cat !== "all") params.set("category", cat);
      if (chain !== "all") params.set("chain", chain);
      const r = await fetch(`${API}/social/feed?${params}`);
      if (r.ok) { const d = await r.json(); setPosts(d.posts ?? d); }
    } catch {} finally { setLoading(false); }
  }, [sort, cat, chain]);
  useEffect(() => { load(); }, [load]);

  // Smart chain switch: when the user picks an EVM chain in the filter, also
  // flip the connected wallet to that chain so trading/minting hits the right
  // network without an extra step. Non-EVM chains (BSV/SOL/BTC/BCH) just filter
  // the feed; the wallet keeps whatever provider it has.
  function pickChain(c: string) {
    setChain(c);
    const id = EVM_CHAIN_IDS_FOR_NFT[c];
    if (id) switchChain(id);
  }

  const chainOpts = [{ key: "all", label: "All", color: "#888" }, ...CHAINS.map(c => ({ key: c, label: c, color: CHAIN_COLOR[c] ?? "#888" }))];

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-4 pt-3">
        <NftPaidActionsUnavailableNotice surface="desktop-feed" />
      </div>
      <div className="shrink-0 px-4 py-2 flex items-center gap-2 border-b border-border">
        <div className="flex gap-1 p-0.5 rounded-lg bg-muted/30">
          {(["hot", "new", "top"] as const).map(s => (
            <button key={s} onClick={() => setSort(s)}
              className={`px-3 py-1 rounded-md text-[10px] font-bold uppercase transition-all ${sort === s ? "bg-primary/20 text-primary" : "text-muted-foreground"}`}>
              {s === "hot" ? "🔥" : s === "new" ? "🕐" : "⭐"} {s}
            </button>
          ))}
        </div>
        <div className="ml-auto flex gap-1 overflow-x-auto" style={{ scrollbarWidth: "none" }}>
          {chainOpts.map(({ key, label, color }) => {
            const active = chain === key;
            return (
              <button key={key} onClick={() => pickChain(key)}
                title={key === "all" ? "Show all chains" : `Filter ${label} & switch wallet`}
                className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold whitespace-nowrap shrink-0 transition-all"
                style={{
                  background: active ? `${color}22` : "transparent",
                  color: active ? color : "var(--color-text-secondary)",
                  border: active ? `1px solid ${color}60` : "1px solid transparent",
                }}>
                {key !== "all" && <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: color }} />}
                {label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex shrink-0 gap-1 px-4 py-1.5 overflow-x-auto">
        {CATEGORIES.map(c => (
          <button key={c} onClick={() => setCat(c)}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-semibold whitespace-nowrap transition-all ${cat === c ? "bg-primary/20 text-primary" : "bg-muted/30 text-muted-foreground"}`}>
            <span>{CAT_ICONS[c]}</span>{c}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-3">
        {loading ? (
          <div className="flex items-center justify-center py-16"><RefreshCw className="animate-spin text-muted-foreground" size={20} /></div>
        ) : posts.length === 0 ? (
          <div className="text-center py-16 text-muted-foreground">
            <Sparkles size={32} className="mx-auto mb-2 opacity-40" />
            <p className="text-sm font-medium">No posts yet</p>
            <p className="text-xs mt-1">Be the first to create on OrahNFT</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {posts.map(p => (
              <div key={p.id} className="rounded-2xl border border-border bg-card overflow-hidden hover:border-primary/40 transition-all group">
                <div className="flex items-center gap-2 px-3 py-2 border-b border-border/50">
                  <button onClick={() => onCreator(p.creator)} className="flex items-center gap-2 hover:opacity-80">
                    <Avatar src={p.creator_avatar} name={p.creator_name} size={28} />
                    <div className="text-left">
                      <div className="flex items-center gap-1">
                        <span className="text-xs font-bold text-foreground">{p.creator_name || shortAddr(p.creator)}</span>
                        {p.is_verified && <BadgeCheck size={12} className="text-primary" />}
                      </div>
                      <span className="text-[9px] text-muted-foreground">{timeAgo(p.created_at)}</span>
                    </div>
                  </button>
                  <div className="ml-auto flex items-center gap-1">
                    <span className="text-[9px] px-1.5 py-0.5 rounded font-bold" style={{ background: `${CHAIN_COLOR[p.chain] ?? "#888"}22`, color: CHAIN_COLOR[p.chain] ?? "#888" }}>{p.chain}</span>
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-muted/30 text-muted-foreground">{CAT_ICONS[p.category]} {p.category}</span>
                  </div>
                </div>
                <button onClick={() => onOpen(p)} className="w-full">
                  {p.image_url ? (
                    <div className="aspect-[4/3] bg-muted/20 overflow-hidden">
                      <img src={p.image_url} alt={p.title} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300" loading="lazy" />
                    </div>
                  ) : (
                    <div className="aspect-[4/3] bg-gradient-to-br from-primary/10 to-violet-500/10 flex items-center justify-center">
                      <ImageIcon size={32} className="text-muted-foreground/30" />
                    </div>
                  )}
                </button>
                <div className="px-3 py-2.5 space-y-1.5">
                  <button onClick={() => onOpen(p)} className="text-left w-full">
                    <h3 className="text-sm font-bold text-foreground line-clamp-1">{p.title}</h3>
                    {p.description && <p className="text-xs text-muted-foreground line-clamp-2 mt-0.5">{p.description}</p>}
                  </button>
                  <SupplyBar minted={p.mint_count} max={p.max_supply} />
                  <div className="flex items-center justify-between pt-1">
                    <div className="flex items-center gap-3">
                      <button onClick={() => onLike(p.id)} className="flex items-center gap-1 text-xs hover:scale-110 transition-transform">
                        <Heart size={14} fill={likedIds.has(p.id) ? "#ff4444" : "none"} className={likedIds.has(p.id) ? "text-red-500" : "text-muted-foreground"} />
                        <span className="text-muted-foreground">{fmtNum(p.like_count + (likedIds.has(p.id) ? 1 : 0))}</span>
                      </button>
                      <button onClick={() => onOpen(p)} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                        <MessageCircle size={14} /><span>{fmtNum(p.comment_count)}</span>
                      </button>
                    </div>
                    <button onClick={() => onMint(p)}
                      aria-label="Collect"
                      data-testid={`button-nft-collect-${p.id}`}
                      className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-[10px] font-bold transition-all disabled:opacity-50"
                      style={{ background: "rgba(0,255,136,0.08)", color: "#8b9a92" }}>
                      <Zap size={12} />Collect
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function SearchTab({ onCreator, onOpenPost }: { onCreator: (a: string) => void; onOpenPost: (p: Post) => void }) {
  const [q, setQ] = useState("");
  const [tab, setTab] = useState<"creators" | "posts">("creators");
  const [creators, setCreators] = useState<Creator[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState(false);

  const search = useCallback(async () => {
    if (!q.trim()) { setCreators([]); setPosts([]); return; }
    setLoading(true);
    try {
      if (tab === "creators") {
        const r = await fetch(`${API}/social/creators?search=${encodeURIComponent(q)}`);
        if (r.ok) setCreators(await r.json());
      } else {
        const r = await fetch(`${API}/social/feed?q=${encodeURIComponent(q)}&limit=30`);
        if (r.ok) { const d = await r.json(); setPosts(d.posts ?? d); }
      }
    } catch {} finally { setLoading(false); }
  }, [q, tab]);
  useEffect(() => { const t = setTimeout(search, 300); return () => clearTimeout(t); }, [search]);

  useEffect(() => {
    if (!q.trim()) {
      fetch(`${API}/social/creators?sort=market_cap&limit=20`)
        .then(r => r.ok ? r.json() : []).then(setCreators).catch(() => {});
    }
  }, [q]);

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="shrink-0 px-4 py-3">
        <div className="relative">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search creators or posts…"
            className="w-full pl-10 pr-4 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
        </div>
        <div className="flex gap-1 mt-2 p-0.5 rounded-lg bg-muted/30 w-fit">
          {(["creators", "posts"] as const).map(t => (
            <button key={t} onClick={() => setTab(t)}
              className={`px-3 py-1 rounded-md text-[10px] font-bold uppercase ${tab === t ? "bg-primary/20 text-primary" : "text-muted-foreground"}`}>
              {t}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-4 pb-4">
        {loading ? (
          <div className="flex justify-center py-8"><RefreshCw className="animate-spin text-muted-foreground" size={18} /></div>
        ) : tab === "creators" ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {creators.map(c => (
              <button key={c.address} onClick={() => onCreator(c.address)}
                className="p-3 rounded-xl border border-border bg-card hover:border-primary/40 transition-all text-left">
                <div className="flex items-center gap-3">
                  <Avatar src={c.avatar_url} name={c.username} size={40} ring={c.is_verified} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="text-sm font-bold text-foreground truncate">{c.username || shortAddr(c.address)}</span>
                      {c.is_verified && <BadgeCheck size={14} className="text-primary" />}
                    </div>
                    <span className="text-xs text-primary font-bold">${c.symbol}</span>
                  </div>
                  <div className="text-right">
                    <div className="text-xs font-bold text-foreground">{fmtUsd(c.market_cap_usd)}</div>
                    <div className="text-[10px] text-muted-foreground">mcap</div>
                  </div>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {posts.map(p => (
              <button key={p.id} onClick={() => onOpenPost(p)}
                className="p-3 rounded-xl border border-border bg-card hover:border-primary/40 transition-all text-left">
                <div className="flex items-center gap-3">
                  {p.image_url ? (
                    <img src={p.image_url} alt="" className="w-12 h-12 rounded-lg object-cover" />
                  ) : (
                    <div className="w-12 h-12 rounded-lg bg-muted/30 flex items-center justify-center"><ImageIcon size={18} className="text-muted-foreground/30" /></div>
                  )}
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-foreground truncate">{p.title}</p>
                    <p className="text-[10px] text-muted-foreground">{p.creator_name} · {timeAgo(p.created_at)}</p>
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const AI_STYLES = [
  "digital-art", "anime", "photoreal", "pixel-art",
  "3d-render", "watercolor", "cyberpunk", "fantasy",
] as const;

interface AiGenerateResult {
  imageDataUri: string;
  metadata: {
    title: string;
    description: string;
    enhancedPrompt: string;
    traits: { trait_type: string; value: string }[];
  };
}

/**
 * "Generate with AI" panel — local-engine NFT image generation.
 * The server runs jobs one at a time on a local device, so generation can
 * take minutes; the panel polls and shows queue position honestly. Where
 * the engine is unavailable (e.g. production) it shows an unavailable
 * state instead of a dead button. A finished result prefills the create
 * form below via onUse.
 */
function AiGeneratePanel({ actorAddress, provider, onUse }: {
  actorAddress: string | null;
  provider: string | null;
  onUse: (result: AiGenerateResult) => void;
}) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [unavailableReason, setUnavailableReason] = useState("");
  const [providers, setProviders] = useState<AiProviderAvailability | null>(null);
  const [providerSel, setProviderSel] = useState<AiImageProvider>("termux");
  const [quality, setQuality] = useState<string>("high");
  const [size, setSize] = useState<string>("1024x1024");
  const [prompt, setPrompt] = useState("");
  const [style, setStyle] = useState<string>("digital-art");
  const [phase, setPhase] = useState<"idle" | "signing" | "queued" | "enhancing" | "generating" | "done" | "error">("idle");
  const [queuePosition, setQueuePosition] = useState(0);
  const [result, setResult] = useState<AiGenerateResult | null>(null);
  const [error, setError] = useState("");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API}/nft/ai/status`)
      .then(r => (r.ok ? r.json() : Promise.reject(new Error("status"))))
      .then(d => {
        if (cancelled) return;
        setAvailable(!!d.available);
        setUnavailableReason(d.reason ?? "");
        const availability = readAiProviderAvailability(d);
        setProviders(availability);
        setProviderSel(pickDefaultProvider(availability, d.defaultProvider));
      })
      .catch(() => { if (!cancelled) { setAvailable(false); setUnavailableReason("AI generation is unavailable right now."); } });
    return () => {
      cancelled = true;
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  const busy = phase === "signing" || phase === "queued" || phase === "enhancing" || phase === "generating";
  const isEvmActor = !!actorAddress && /^0x[0-9a-fA-F]{40}$/.test(actorAddress);

  async function generate() {
    setError(""); setResult(null);
    const cleanPrompt = prompt.trim().replace(/\s+/g, " ");
    if (cleanPrompt.length < 3) { setError("Describe your artwork in at least 3 characters."); return; }
    if (cleanPrompt.length > 500) { setError("Prompt must be 500 characters or less."); return; }
    if (!isEvmActor || !actorAddress) {
      setError("Connect an EVM wallet to generate — signed authorization is required and non-EVM wallets are not supported yet.");
      return;
    }
    if (providers?.[providerSel] === false) {
      setError("That image provider is unavailable on this server.");
      return;
    }
    setPhase("signing");
    try {
      const context = { address: actorAddress.toLowerCase(), prompt: cleanPrompt, style, provider: providerSel, quality, size };
      const challengeRes = await fetch(`${API}/social/challenge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: actorAddress, action: "nft-ai-generate", context }),
      });
      const challenge = await challengeRes.json().catch(() => ({}));
      if (!challengeRes.ok) throw new Error(challenge.error ?? "Failed to obtain signing challenge");
      const signature = await signWalletMessage(actorAddress, provider ?? undefined, challenge.message);

      const res = await fetch(`${API}/nft/ai/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          address: actorAddress, prompt: cleanPrompt, style, provider: providerSel, quality, size,
          nonce: challenge.nonce, signature,
        }),
      });
      const job = await res.json().catch(() => ({}));
      if (res.status === 503) {
        if (job.code === "CLOUD_PROVIDER_UNCONFIGURED") {
          setProviders(prev => ({ ...prev, [providerSel]: false }));
          setError(job.error ?? "That cloud provider is not configured yet.");
        } else {
          setAvailable(false);
          setUnavailableReason(job.error ?? "AI generation is unavailable on this server.");
        }
        setPhase("idle");
        return;
      }
      if (!res.ok) throw new Error(job.error ?? "Failed to start generation");
      if (typeof job.jobId !== "string" || typeof job.pollToken !== "string" || !job.pollToken) {
        throw new Error("The server did not return secure polling authorization. Please try again.");
      }
      setPhase(job.status ?? "queued");
      setQueuePosition(job.queuePosition ?? 0);
      poll(job.jobId, actorAddress, job.pollToken);
    } catch (err: any) {
      setPhase("error");
      setError(err?.message ?? "Generation failed");
    }
  }

  function poll(jobId: string, address: string, pollToken: string) {
    if (pollRef.current) clearInterval(pollRef.current);
    const startedAt = Date.now();
    pollRef.current = setInterval(async () => {
      try {
        const r = await fetch(
          `${API}/nft/ai/generate/${encodeURIComponent(jobId)}?address=${encodeURIComponent(address)}`,
          { headers: buildAiPollHeaders(pollToken) },
        );
        const job = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(job.error ?? "Lost track of this generation job");
        setQueuePosition(job.queuePosition ?? 0);
        if (job.status === "done" && job.result) {
          if (pollRef.current) clearInterval(pollRef.current);
          setResult(job.result);
          setPhase("done");
        } else if (job.status === "error") {
          if (pollRef.current) clearInterval(pollRef.current);
          setPhase("error");
          setError(job.error ?? "Image generation failed. Please try again.");
        } else {
          setPhase(job.status);
          if (Date.now() - startedAt > 15 * 60_000) {
            if (pollRef.current) clearInterval(pollRef.current);
            setPhase("error");
            setError("Generation timed out. Please try again.");
          }
        }
      } catch (err: any) {
        if (pollRef.current) clearInterval(pollRef.current);
        setPhase("error");
        setError(err?.message ?? "Lost track of this generation job");
      }
    }, 3000);
  }

  return (
    <div className="rounded-2xl border border-border p-4 space-y-3" style={{ background: "rgba(0,255,136,0.04)" }}>
      <div className="flex items-center gap-2">
        <Sparkles size={16} style={{ color: "#00ff88" }} />
        <h3 className="text-sm font-bold text-foreground">Generate with AI</h3>
        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-muted/40 text-muted-foreground">{providerSel === "termux" ? "local engine" : "cloud · best quality"}</span>
      </div>

      {available === false ? (
        <p className="text-xs text-muted-foreground">
          {unavailableReason || "AI generation is unavailable on this server."} You can still create a post with your own image below.
        </p>
      ) : (
        <>
          <textarea value={prompt} onChange={e => setPrompt(e.target.value)} rows={2} maxLength={500}
            placeholder="Describe your artwork… e.g. a golden fox keeper guarding a neon gate"
            disabled={busy || available === null}
            className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary resize-none disabled:opacity-50" />
          <div className="flex gap-2">
            <select value={providerSel} onChange={e => setProviderSel(e.target.value as AiImageProvider)} disabled={busy}
              aria-label="Image provider"
              className="flex-1 px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none disabled:opacity-50">
              <option value="termux" disabled={providers?.termux === false}>Termux SDXL — free, ~3 min{providers?.termux === false ? " (unavailable)" : ""}</option>
              <option value="flux" disabled={providers?.flux === false}>FLUX cloud — best value ~$0.03, seconds{providers?.flux === false ? " (not configured)" : ""}</option>
              <option value="openai" disabled={providers?.openai === false}>OpenAI GPT Image — best prompt/text{providers?.openai === false ? " (not configured)" : ""}</option>
              <option value="ideogram" disabled={providers?.ideogram === false}>Ideogram — best text/logo{providers?.ideogram === false ? " (not configured)" : ""}</option>
            </select>
            {providerSel !== "termux" && (
              <>
                <select value={quality} onChange={e => setQuality(e.target.value)} disabled={busy} aria-label="Quality"
                  className="px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none disabled:opacity-50">
                  <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
                </select>
                <select value={size} onChange={e => setSize(e.target.value)} disabled={busy} aria-label="Size"
                  className="px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none disabled:opacity-50">
                  <option value="1024x1024">Square</option><option value="1024x1536">Portrait</option><option value="1536x1024">Landscape</option>
                </select>
              </>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {providerSel === "termux"
              ? "Free on-device SDXL Turbo. Lower quality, a few minutes per image."
              : `Cloud generation in seconds at ${quality} quality. Estimated cost ${providerSel === "flux" ? "~$0.025–0.05" : providerSel === "ideogram" ? (quality === "high" ? "~$0.10" : quality === "medium" ? "~$0.06" : "~$0.03") : (quality === "high" ? "~$0.21–0.32" : quality === "medium" ? "~$0.05–0.08" : "~$0.01–0.02")} per image, charged to the server's provider account. Daily limit applies.`}
          </p>
          <div className="flex gap-2">
            <select value={style} onChange={e => setStyle(e.target.value)} disabled={busy}
              aria-label="Art style"
              className="px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none disabled:opacity-50">
              {AI_STYLES.map(s => <option key={s} value={s}>{s}</option>)}
            </select>
            <button type="button" onClick={generate} disabled={busy || available === null || providers?.[providerSel] === false}
              className="flex-1 py-2.5 rounded-xl text-sm font-bold disabled:opacity-50 transition-all flex items-center justify-center gap-1.5"
              style={{ background: "#00ff88", color: "#000" }}>
              <Sparkles size={14} />
              {phase === "signing" ? "Sign in your wallet…"
                : phase === "queued" ? `Queued${queuePosition > 0 ? ` (#${queuePosition})` : ""}…`
                : phase === "enhancing" ? "Enhancing prompt…"
                : phase === "generating" ? "Generating image…"
                : available === null ? "Checking availability…"
                : "Generate"}
            </button>
          </div>
          {busy && phase !== "signing" && (
            <p className="text-[11px] text-muted-foreground">
              {providerSel === "termux" ? "Jobs run one at a time on a local device — this can take a few minutes" : "Cloud generation usually takes seconds"}
              {phase === "queued" && queuePosition > 0 ? ` (${queuePosition} ahead of you)` : ""}. Keep this tab open.
            </p>
          )}
          {!isEvmActor && (
            <p className="text-[11px] text-muted-foreground">
              Connect an EVM wallet to generate — you'll sign a free authorization message (no transaction, no gas).
            </p>
          )}
          {error && <p className="text-xs text-red-400">{error}</p>}
          {phase === "done" && result && (
            <div className="space-y-2">
              <div className="rounded-xl overflow-hidden border border-border" style={{ aspectRatio: "1/1", maxWidth: 280 }}>
                <img src={sanitizeImageUrl(result.imageDataUri)} alt={result.metadata.title} className="w-full h-full object-cover" />
              </div>
              <div>
                <p className="text-sm font-bold text-foreground">{result.metadata.title}</p>
                <p className="text-xs text-muted-foreground">{result.metadata.description}</p>
                {result.metadata.traits.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {result.metadata.traits.map((t, i) => (
                      <span key={i} className="text-[10px] px-2 py-1 rounded-md bg-muted/40 text-muted-foreground">
                        {t.trait_type}: <span className="text-foreground font-semibold">{t.value}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <button type="button" onClick={() => onUse(result)}
                className="w-full py-2.5 rounded-xl text-sm font-bold transition-all"
                style={{ background: "#00ff88", color: "#000" }}>
                Use in post ↓
              </button>
              <p className="text-[11px] text-muted-foreground">
                Fills the create form below — review the title, price and supply, then publish.
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CreateTab({ onSuccess }: { onSuccess: () => void }) {
  const { address, provider, network, internalEvmAddress } = useWalletStore();
  const actorAddress = getNftProfileAddress({ address, provider, network, internalEvmAddress });
  const [, navigate] = useLocation();
  const [title, setTitle] = useState("");
  const [desc, setDesc] = useState("");
  const [cat, setCat] = useState("art");
  const [chain, setChain] = useState("BSV");
  const [imageUrl, setImageUrl] = useState("");

  /** Sanitize image URLs at state-set time: only allow http/https or raster data URIs */
  function setValidatedImageUrl(url: string) {
    setImageUrl(sanitizeImageUrl(url));
  }
  const mintPrice = "0"; // paid mint hard-disabled (NFT01)
  const [maxSupply, setMaxSupply] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureTab, setCaptureTab] = useState<"camera" | "ai" | "photos">("camera");

  function openCapture(tab: "camera" | "ai" | "photos") {
    setCaptureTab(tab);
    setCaptureOpen(true);
  }

  async function publish() {
    if (!address) { navigate("/settings"); return; }
    if (!title.trim()) { setError("Title required"); return; }
    const creatorAddress = actorAddress ?? address;
    setLoading(true); setError("");
    try {
      const fields = {
        creator: creatorAddress, title, description: desc, image_url: imageUrl,
        category: cat, chain, mint_price: mintPrice, mint_currency: "BSV",
        max_supply: maxSupply ? parseInt(maxSupply) : null, tags: null,
      };
      const signed = await signSocialMutation(
        { apiBase: API, sign: (a, m) => signWalletMessage(a, provider ?? undefined, m) },
        { address: creatorAddress, action: "post", context: buildPostContext(fields), actionLabel: "Publishing an off-chain social post" },
      );
      const res = await fetch(`${API}/social/posts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...fields, nonce: signed.nonce, signature: signed.signature }),
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error ?? "Failed");
      onSuccess();
    } catch (err: any) { setError(err.message); }
    finally { setLoading(false); }
  }

  return (
    <div className="h-full overflow-y-auto px-4 py-4">
      <div className="max-w-2xl mx-auto space-y-4">
        <h2 className="text-lg font-bold text-foreground">Create Post</h2>
        <NftPaidActionsUnavailableNotice surface="desktop-create-post" />
        <AiGeneratePanel
          actorAddress={actorAddress}
          provider={provider}
          onUse={(aiResult) => {
            setTitle(aiResult.metadata.title.slice(0, 200));
            setDesc(aiResult.metadata.description);
            setCat("ai");
            setValidatedImageUrl(aiResult.imageDataUri);
            setError("");
          }}
        />
        {!address && (
          <div className="flex items-center gap-2 px-3 py-2.5 rounded-xl text-xs"
               style={{ background: "rgba(255,170,0,0.12)", color: "#ffaa00" }}>
            <Lock size={13} />
            <span>Connect a wallet to publish an off-chain social post — you can still generate AI images now. Nothing is inscribed or minted on-chain.</span>
          </div>
        )}
        <div className="space-y-2">
          <label className="text-xs text-muted-foreground font-semibold">Title *</label>
          <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Give your creation a title"
            className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
        </div>
        <div className="space-y-2">
          <label className="text-xs text-muted-foreground font-semibold">Description</label>
          <textarea value={desc} onChange={e => setDesc(e.target.value)} placeholder="Describe your work…" rows={3}
            className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary resize-none" />
        </div>
        <div className="space-y-2">
          <label className="text-xs text-muted-foreground font-semibold">Image</label>
          {imageUrl && (
            <div className="rounded-xl overflow-hidden border border-border" style={{ aspectRatio: "1/1", maxWidth: 280 }}>
              <img src={sanitizeImageUrl(imageUrl)} alt="" className="w-full h-full object-cover"
                   onError={() => setImageUrl("")} />
            </div>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={() => openCapture("camera")}
              className="flex-1 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5"
              style={{ background: "rgba(255,255,255,0.08)", color: "#fff", border: "1px solid rgba(255,255,255,0.12)" }}>
              <Camera size={13} /> Camera
            </button>
            <button type="button" onClick={() => openCapture("ai")}
              className="flex-1 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5"
              style={{ background: "#00ff88", color: "#000" }}>
              <Sparkles size={13} /> AI Generate
            </button>
            <button type="button" onClick={() => openCapture("photos")}
              className="flex-1 py-2.5 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5"
              style={{ background: "rgba(255,255,255,0.08)", color: "#fff", border: "1px solid rgba(255,255,255,0.12)" }}>
              <ImageIcon size={13} /> Upload
            </button>
          </div>
          <input value={imageUrl} onChange={e => setValidatedImageUrl(e.target.value)} placeholder="…or paste image URL"
            className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
          <MediaCapture open={captureOpen} onClose={() => setCaptureOpen(false)}
            initialTab={captureTab}
            onSelect={(dataUrl) => setValidatedImageUrl(dataUrl)} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-2">
            <label className="text-xs text-muted-foreground font-semibold">Category</label>
            <select value={cat} onChange={e => setCat(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none">
              {CATEGORIES.filter(c => c !== "all").map(c => <option key={c} value={c}>{CAT_ICONS[c]} {c}</option>)}
            </select>
          </div>
          <div className="space-y-2">
            <label className="text-xs text-muted-foreground font-semibold">Chain label (metadata only — not posted or minted on-chain)</label>
            <select value={chain} onChange={e => setChain(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none">
              {CHAINS.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-2">
            <label className="text-xs text-muted-foreground font-semibold">Mint Price (paid mint disabled)</label>
            <input type="number" value="0" disabled step="0.001"
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
          </div>
          <div className="space-y-2">
            <label className="text-xs text-muted-foreground font-semibold">Max Supply (optional)</label>
            <input type="number" value={maxSupply} onChange={e => setMaxSupply(e.target.value)} placeholder="Unlimited"
              className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
          </div>
        </div>
        {error && <p className="text-xs text-red-400">{error}</p>}
        <button onClick={publish} disabled={loading}
          className="w-full py-3 rounded-xl text-sm font-bold disabled:opacity-50 transition-all"
          style={{ background: "#00ff88", color: "#000" }}>
          {loading ? "Publishing…" : !address ? "Connect Wallet to Publish Off-Chain Post" : "Publish free off-chain social post"}
        </button>
      </div>
    </div>
  );
}

function MyProfileTab({ onOpenCreator, onOpenPost }: { onOpenCreator: (a: string) => void; onOpenPost: (p: Post) => void }) {
  const { address, provider, network, internalEvmAddress } = useWalletStore();
  const profileAddress = getNftProfileAddress({ address, provider, network, internalEvmAddress });
  const [, navigate] = useLocation();
  const [creator, setCreator] = useState<Creator | null>(null);
  const [holdings, setHoldings] = useState<Holding[]>([]);
  const [myPosts, setMyPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"portfolio" | "posts" | "settings">("portfolio");

  useEffect(() => {
    if (!profileAddress) { setLoading(false); return; }
    setLoading(true);
    Promise.all([
      fetch(`${API}/social/creators/${profileAddress}`).then(r => r.ok ? r.json() : null),
      fetch(`${API}/social/holdings/${profileAddress}`).then(r => r.ok ? r.json().then(d => d.holdings ?? d) : []),
      fetch(`${API}/social/feed?creator=${profileAddress}`).then(r => r.ok ? r.json().then(d => d.posts ?? d) : []),
    ]).then(([c, h, p]) => { setCreator(c); setHoldings(h); setMyPosts(p); })
      .finally(() => setLoading(false));
  }, [profileAddress]);

  // Truly disconnected — no wallet at all
  if (!address) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center p-8">
          <User size={32} className="mx-auto mb-3 text-muted-foreground" />
          <h3 className="text-lg font-bold text-foreground mb-2">Connect Wallet</h3>
          <p className="text-sm text-muted-foreground mb-4">Connect your wallet to view your NFT profile</p>
          <button onClick={() => navigate("/settings")} className="px-6 py-2 rounded-xl text-sm font-bold" style={{ background: "#00ff88", color: "#000" }}>Connect</button>
        </div>
      </div>
    );
  }

  // Wallet connected but internal EVM identity not yet ready (e.g. just switched chain)
  if (!profileAddress) {
    return (
      <div className="flex items-center justify-center h-full">
        <div className="text-center p-8">
          <RefreshCw size={24} className="mx-auto mb-3 text-muted-foreground animate-spin" />
          <p className="text-sm text-muted-foreground">Setting up your NFT identity…</p>
        </div>
      </div>
    );
  }

  if (loading) return <div className="flex justify-center py-16"><RefreshCw className="animate-spin text-muted-foreground" size={20} /></div>;

  return (
    <div className="h-full overflow-y-auto px-4 py-4">
      <div className="max-w-4xl mx-auto">
        {creator ? (
          <div className="mb-6 p-4 rounded-2xl border border-border bg-card">
            <div className="flex items-center gap-4">
              <Avatar src={creator.avatar_url} name={creator.username} size={56} ring={creator.is_verified} />
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-bold text-foreground">{creator.username}</h2>
                  {creator.is_verified && <BadgeCheck size={18} className="text-primary" />}
                  {!isAddrLikeSymbol(creator.symbol) && <span className="text-sm font-bold text-primary">${creator.symbol}</span>}
                </div>
                <p className="text-xs text-muted-foreground mt-0.5">{creator.bio || "No bio"}</p>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-3 mt-4">
              <div className="text-center"><div className="text-sm font-bold text-foreground">{fmtUsd(creator.market_cap_usd)}</div><div className="text-[10px] text-muted-foreground">Market Cap</div></div>
              <div className="text-center"><div className="text-sm font-bold text-foreground">{fmtNum(creator.holder_count)}</div><div className="text-[10px] text-muted-foreground">Holders</div></div>
              <div className="text-center"><div className="text-sm font-bold text-foreground">{fmtNum(creator.follower_count)}</div><div className="text-[10px] text-muted-foreground">Followers</div></div>
              <div className="text-center"><div className="text-sm font-bold text-foreground">{creator.post_count}</div><div className="text-[10px] text-muted-foreground">Posts</div></div>
            </div>
          </div>
        ) : (
          <div className="mb-6 p-4 rounded-2xl border border-border bg-card text-center">
            <p className="text-sm text-muted-foreground mb-3">You haven't created a profile yet</p>
            <button onClick={() => onOpenCreator(profileAddress)} className="px-4 py-2 rounded-xl text-sm font-bold" style={{ background: "#00ff88", color: "#000" }}>Create Profile</button>
          </div>
        )}
        <div className="flex gap-1 mb-4 p-0.5 rounded-lg bg-muted/30 w-fit">
          {(["portfolio", "posts"] as const).map(t => (
            <button key={t} onClick={() => setTab(t)}
              className={`px-4 py-1.5 rounded-md text-xs font-bold ${tab === t ? "bg-primary/20 text-primary" : "text-muted-foreground"}`}>
              {t === "portfolio" ? "Holdings" : "My Posts"}
            </button>
          ))}
        </div>
        {tab === "portfolio" ? (
          holdings.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {holdings.map(h => (
                <button key={h.coin_creator} onClick={() => onOpenCreator(h.coin_creator)}
                  className="p-3 rounded-xl border border-border bg-card hover:border-primary/40 transition-all text-left">
                  <div className="flex items-center justify-between">
                    <div>
                      <span className="text-sm font-bold text-foreground">${h.symbol}</span>
                      <div className="text-[10px] text-muted-foreground">{h.username}</div>
                    </div>
                    <div className="text-right">
                      <div className="text-sm font-bold text-foreground">{fmtNum(h.amount)}</div>
                      <div className="text-[10px] text-muted-foreground">{fmtUsd(h.amount * h.price_usd)}</div>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              <ShoppingBag size={24} className="mx-auto mb-2 opacity-40" />
              <p className="text-sm">No holdings yet</p>
            </div>
          )
        ) : (
          myPosts.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {myPosts.map(p => (
                <button key={p.id} onClick={() => onOpenPost(p)}
                  className="p-3 rounded-xl border border-border bg-card hover:border-primary/40 transition-all text-left">
                  <div className="flex items-center gap-3">
                    {p.image_url ? (
                      <img src={p.image_url} alt="" className="w-12 h-12 rounded-lg object-cover" />
                    ) : (
                      <div className="w-12 h-12 rounded-lg bg-muted/30 flex items-center justify-center"><ImageIcon size={18} className="text-muted-foreground/30" /></div>
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold text-foreground truncate">{p.title}</p>
                      <p className="text-[10px] text-muted-foreground">{fmtNum(p.mint_count)} minted · {fmtNum(p.like_count)} likes</p>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              <Camera size={24} className="mx-auto mb-2 opacity-40" />
              <p className="text-sm">No posts yet</p>
            </div>
          )
        )}
      </div>
    </div>
  );
}

function CreatorProfileSheet({ creatorAddress, currentUserAddress, onClose, onOpenPost }: {
  creatorAddress: string; currentUserAddress?: string; onClose: () => void; onOpenPost: (p: Post) => void;
}) {
  const [creator, setCreator] = useState<Creator | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [holders, setHolders] = useState<Holding[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"posts" | "holders" | "trades">("posts");
  const [showTrade, setShowTrade] = useState(false);
  const [createForm, setCreateForm] = useState({ username: "", bio: "", avatar_url: "", website: "" });
  const [createLoading, setCreateLoading] = useState(false);
  const [createError, setCreateError] = useState("");
  const [avatarCaptureOpen, setAvatarCaptureOpen] = useState(false);
  const isViewingOwnProfile = !!currentUserAddress && currentUserAddress === creatorAddress;
  const { provider } = useWalletStore();
  const hybrid = useHybridBalance(60_000);

  const loadProfileData = useCallback(() => {
    setLoading(true);
    Promise.all([
      fetch(`${API}/social/creators/${creatorAddress}`).then(r => r.ok ? r.json() : null),
      fetch(`${API}/social/feed?creator=${creatorAddress}`).then(r => r.ok ? r.json().then(d => d.posts ?? d) : []),
      fetch(`${API}/social/creators/${creatorAddress}/holders`).then(r => r.ok ? r.json() : []),
    ]).then(([c, p, h]) => { setCreator(c); setPosts(p); setHolders(h); })
      .finally(() => setLoading(false));
  }, [creatorAddress]);

  useEffect(() => {
    loadProfileData();
  }, [loadProfileData]);

  async function createProfile() {
    if (!isViewingOwnProfile) return;
    if (!createForm.username.trim()) { setCreateError("Username is required"); return; }
    setCreateLoading(true);
    setCreateError("");
    try {
      const fields = {
        username: createForm.username.trim(),
        bio: createForm.bio.trim(),
        avatar_url: createForm.avatar_url.trim(),
        website: createForm.website.trim(),
      };
      const signed = await signCreatorProfileAction(
        { apiBase: API, sign: (a, m) => signWalletMessage(a, provider ?? undefined, m) },
        { address: creatorAddress, action: "update", actionLabel: "Updating your creator profile", fields },
      );
      const res = await fetch(`${API}/social/creators/${creatorAddress}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...fields, nonce: signed.nonce, signature: signed.signature }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error ?? "Failed to create profile");
      loadProfileData();
    } catch (err: any) {
      setCreateError(err.message ?? "Failed to create profile");
    } finally {
      setCreateLoading(false);
    }
  }

  return (
    <Portal>
    <div className="w-full h-full flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }} onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl overflow-hidden" style={{ background: "hsl(var(--card))", maxHeight: "90vh" }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-border">
          <h3 className="text-sm font-bold text-foreground">Creator Profile</h3>
          <button onClick={onClose}><X size={18} className="text-muted-foreground" /></button>
        </div>
        <div className="overflow-y-auto" style={{ maxHeight: "calc(90vh - 56px)" }}>
          {loading ? (
            <div className="flex justify-center py-16"><RefreshCw className="animate-spin text-muted-foreground" size={20} /></div>
          ) : !creator ? (
            isViewingOwnProfile ? (
              <div className="p-4 space-y-3">
                <h4 className="text-sm font-bold text-foreground">Create your profile</h4>
                <input
                  value={createForm.username}
                  onChange={e => setCreateForm(prev => ({ ...prev, username: e.target.value }))}
                  placeholder="Username"
                  className="w-full px-3 py-2 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary"
                />
                <textarea
                  value={createForm.bio}
                  onChange={e => setCreateForm(prev => ({ ...prev, bio: e.target.value }))}
                  placeholder="Bio"
                  rows={3}
                  className="w-full px-3 py-2 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary resize-none"
                />
                {createForm.avatar_url && (
                  <div className="flex justify-center">
                    <div className="w-20 h-20 rounded-full overflow-hidden" style={{ border: "2px solid #00ff88" }}>
                      <img src={createForm.avatar_url} alt="" className="w-full h-full object-cover"
                           onError={() => setCreateForm(p => ({ ...p, avatar_url: "" }))} />
                    </div>
                  </div>
                )}
                <button type="button" onClick={() => setAvatarCaptureOpen(true)}
                  className="w-full py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-2"
                  style={{ background: "#00ff88", color: "#000" }}>
                  <Camera size={12} /> Camera
                  <span style={{ opacity: 0.5 }}>•</span>
                  <Sparkles size={12} /> AI
                  <span style={{ opacity: 0.5 }}>•</span>
                  <ImageIcon size={12} /> Upload
                </button>
                <input
                  value={createForm.avatar_url}
                  onChange={e => setCreateForm(prev => ({ ...prev, avatar_url: e.target.value }))}
                  placeholder="…or paste avatar URL"
                  className="w-full px-3 py-2 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary"
                />
                <MediaCapture open={avatarCaptureOpen} onClose={() => setAvatarCaptureOpen(false)}
                  onSelect={(dataUrl) => setCreateForm(p => ({ ...p, avatar_url: dataUrl }))} />
                <input
                  value={createForm.website}
                  onChange={e => setCreateForm(prev => ({ ...prev, website: e.target.value }))}
                  placeholder="Website"
                  className="w-full px-3 py-2 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary"
                />
                {createError && <p className="text-xs text-red-400">{createError}</p>}
                <button
                  onClick={createProfile}
                  disabled={createLoading}
                  className="w-full px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50"
                  style={{ background: "#00ff88", color: "#000" }}
                >
                  {createLoading ? "Saving…" : "Create Profile"}
                </button>
              </div>
            ) : (
              <div className="text-center py-16 text-muted-foreground">Creator not found</div>
            )
          ) : (
            <>
              <div className="p-4">
                <div className="flex items-center gap-3 mb-3">
                  <Avatar src={creator.avatar_url} name={creator.username} size={48} ring={creator.is_verified} />
                  <div className="flex-1">
                    <div className="flex items-center gap-1">
                      <span className="font-bold text-foreground">{creator.username || "Anon"}</span>
                      {creator.is_verified && <BadgeCheck size={14} className="text-primary" />}
                    </div>
                    {!isAddrLikeSymbol(creator.symbol) && <span className="text-sm font-bold text-primary">${creator.symbol}</span>}
                  </div>
                  <button onClick={() => setShowTrade(true)}
                    className="px-4 py-2 rounded-xl text-xs font-bold" style={{ background: "#00ff88", color: "#000" }}>
                    Trade {isAddrLikeSymbol(creator.symbol) ? (creator.username || "tokens") : `$${creator.symbol}`}
                  </button>
                </div>
                {creator.bio && <p className="text-xs text-muted-foreground mb-3">{creator.bio}</p>}
                <div className="grid grid-cols-4 gap-2 text-center">
                  <div><div className="text-sm font-bold text-foreground">{fmtUsd(creator.market_cap_usd)}</div><div className="text-[9px] text-muted-foreground">Mcap</div></div>
                  <div><div className="text-sm font-bold text-foreground">{safePrice(creator.price_bsv, 6)}</div><div className="text-[9px] text-muted-foreground">BSV Price</div></div>
                  <div><div className="text-sm font-bold text-foreground">{fmtNum(creator.holder_count)}</div><div className="text-[9px] text-muted-foreground">Holders</div></div>
                  <div><div className="text-sm font-bold text-foreground">{fmtUsd(creator.ath_usd)}</div><div className="text-[9px] text-muted-foreground">ATH</div></div>
                </div>
              </div>

              {/* ── Hybrid portfolio (own profile only) ── */}
              {isViewingOwnProfile && (
                <div className="mx-4 mb-3 rounded-xl p-3 border border-border/40" style={{ background: "rgba(0,255,136,0.04)" }}>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Total Portfolio</span>
                    {hybrid.loading && <RefreshCw size={10} className="animate-spin text-muted-foreground" />}
                  </div>
                  <div className="text-lg font-black text-primary mb-1.5">
                    {hybrid.loading && hybrid.chains.length === 0
                      ? "—"
                      : `$${hybrid.totalUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  </div>
                  {hybrid.chains.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {hybrid.chains.filter(c => c.native > 0).map(c => (
                        <span key={c.symbol} className="text-[10px] px-1.5 py-0.5 rounded-md border border-border/40 text-muted-foreground">
                          {c.symbol} {c.native < 0.0001 ? c.native.toExponential(2) : c.native.toLocaleString("en-US", { maximumFractionDigits: 4 })}
                          {" · "}
                          <span className="text-primary">${c.usd.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="flex border-t border-border">
                {(["posts", "holders"] as const).map(t => (
                  <button key={t} onClick={() => setTab(t)}
                    className={`flex-1 py-2 text-xs font-bold border-b-2 ${tab === t ? "border-primary text-primary" : "border-transparent text-muted-foreground"}`}>
                    {t === "posts" ? `Posts (${posts.length})` : `Holders (${holders.length})`}
                  </button>
                ))}
              </div>
              <div className="p-4 space-y-2" style={{ maxHeight: 300, overflowY: "auto" }}>
                {tab === "posts" ? (
                  posts.length > 0 ? posts.map(p => (
                    <button key={p.id} onClick={() => onOpenPost(p)}
                      className="w-full p-2 rounded-xl border border-border hover:border-primary/40 transition-all flex items-center gap-3 text-left">
                      {p.image_url ? (
                        <img src={p.image_url} alt="" className="w-10 h-10 rounded-lg object-cover" />
                      ) : (
                        <div className="w-10 h-10 rounded-lg bg-muted/30 flex items-center justify-center"><ImageIcon size={14} className="text-muted-foreground/30" /></div>
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-bold text-foreground truncate">{p.title}</p>
                        <p className="text-[10px] text-muted-foreground">{fmtNum(p.mint_count)} minted · {timeAgo(p.created_at)}</p>
                      </div>
                    </button>
                  )) : <p className="text-xs text-muted-foreground text-center py-4">No posts</p>
                ) : (
                  holders.length > 0 ? holders.map(h => (
                    <div key={h.holder} className="flex items-center justify-between p-2 rounded-xl border border-border">
                      <span className="text-xs font-medium text-muted-foreground truncate">{(h as any).username ?? "Anon holder"}</span>
                      <span className="text-xs font-bold text-foreground">{fmtNum(h.amount)}</span>
                    </div>
                  )) : <p className="text-xs text-muted-foreground text-center py-4">No holders</p>
                )}
              </div>
              {showTrade && <TradeSheet creator={creator} onClose={() => setShowTrade(false)} />}
            </>
          )}
        </div>
      </div>
    </div>
    </Portal>
  );
}

function PostDetailSheet({ post, onClose, onMint, onSell, onLike, liked, onCreator }: {
  post: Post; onClose: () => void; onMint: (p: Post) => void; onSell?: (p: Post) => void;
  onLike: (id: string) => void; liked: boolean; onCreator: (a: string) => void;
}) {
  const [comments, setComments] = useState<Comment[]>([]);
  const [commentText, setCommentText] = useState("");
  const { address, provider, network, internalEvmAddress } = useWalletStore();
  const actorAddress = getNftProfileAddress({ address, provider, network, internalEvmAddress });
  const { toast } = useToast();

  useEffect(() => {
    fetch(`${API}/social/posts/${post.id}`).then(r => r.ok ? r.json() : null).then(d => setComments(d?.comments ?? [])).catch(() => {});
  }, [post.id]);

  async function submitComment() {
    if (!commentText.trim()) return;
    if (!actorAddress) {
      toast({ title: "Connect a wallet to comment", variant: "destructive" });
      return;
    }
    try {
      const signed = await signSocialMutation(
        { apiBase: API, sign: (a, m) => signWalletMessage(a, provider ?? undefined, m) },
        {
          address: actorAddress, action: "comment",
          context: buildCommentContext({ postId: post.id, content: commentText }),
          actionLabel: "Commenting",
        },
      );
      const r = await fetch(`${API}/social/posts/${post.id}/comment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wallet_address: actorAddress, content: commentText,
          nonce: signed.nonce, signature: signed.signature,
        }),
      });
      const c = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(c?.error ?? "Comment failed");
      setComments(c?.comments ?? []);
      setCommentText("");
    } catch (err: any) {
      toast({ title: "Comment not posted", description: err?.message, variant: "destructive" });
    }
  }

  return (
    <Portal>
    <div className="w-full h-full flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }} onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl overflow-hidden" style={{ background: "hsl(var(--card))", maxHeight: "90vh" }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-border">
          <button onClick={() => onCreator(post.creator)} className="flex items-center gap-2 hover:opacity-80">
            <Avatar src={post.creator_avatar} name={post.creator_name} size={28} />
            <div>
              <div className="flex items-center gap-1">
                <span className="text-xs font-bold text-foreground">{post.creator_name || shortAddr(post.creator)}</span>
                {post.is_verified && <BadgeCheck size={12} className="text-primary" />}
              </div>
              <span className="text-[9px] text-muted-foreground">{timeAgo(post.created_at)}</span>
            </div>
          </button>
          <button onClick={onClose}><X size={18} className="text-muted-foreground" /></button>
        </div>
        <div className="overflow-y-auto" style={{ maxHeight: "calc(90vh - 56px)" }}>
          {post.image_url && (
            <img src={post.image_url} alt={post.title} className="w-full max-h-[400px] object-contain bg-black" />
          )}
          <div className="p-4 space-y-3">
            <h3 className="text-lg font-bold text-foreground">{post.title}</h3>
            {post.description && <p className="text-sm text-muted-foreground">{post.description}</p>}
            <NftPaidActionsUnavailableNotice surface="desktop-post-detail" />
            <div className="flex items-center gap-4">
              <button onClick={() => onLike(post.id)} className="flex items-center gap-1 text-sm hover:scale-110 transition-transform">
                <Heart size={18} fill={liked ? "#ff4444" : "none"} className={liked ? "text-red-500" : "text-muted-foreground"} />
                <span className="text-muted-foreground">{fmtNum(post.like_count + (liked ? 1 : 0))}</span>
              </button>
              <span className="flex items-center gap-1 text-sm text-muted-foreground">
                <MessageCircle size={18} />{fmtNum(post.comment_count)}
              </span>
              <button onClick={() => onMint(post)}
                aria-label="Collect"
                data-testid="button-nft-collect-detail"
                className="ml-auto flex items-center gap-1 px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50"
                style={{ background: "rgba(0,255,136,0.08)", color: "#8b9a92" }}>
                <Zap size={14} /> Collect
              </button>
              {onSell && (
                <button onClick={() => onSell(post)} disabled={!NFT_PAID_ACTIONS_AVAILABLE}
                  aria-label="Sell"
                  data-testid="button-nft-list-detail"
                  className="flex items-center gap-1 px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50"
                  style={{ background: "#553838", color: "#bca0a0" }}>
                  Listing unavailable
                </button>
              )}
            </div>
            <div className="border-t border-border pt-3 space-y-2">
              <h4 className="text-xs font-bold text-foreground">Comments ({comments.length})</h4>
              {comments.map(c => (
                <div key={c.id} className="flex items-start gap-2 p-2 rounded-lg bg-muted/10">
                  <Avatar name={commentHandle(c)} size={24} />
                  <div>
                    <span className="text-[10px] font-bold text-foreground">{commentHandle(c)}</span>
                    <p className="text-xs text-muted-foreground">{c.content}</p>
                  </div>
                </div>
              ))}
              {address && (
                <div className="flex gap-2">
                  <input value={commentText} onChange={e => setCommentText(e.target.value)}
                    placeholder="Add a comment…" onKeyDown={e => e.key === "Enter" && submitComment()}
                    className="flex-1 px-3 py-2 rounded-xl text-xs bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
                  <button onClick={submitComment} className="px-3 py-2 rounded-xl text-xs font-bold" style={{ background: "#00ff88", color: "#000" }}>
                    <Send size={14} />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
    </Portal>
  );
}

function MintSheet({ post, onClose, initialMode = "buy" }: { post: Post; onClose: () => void; initialMode?: "buy" | "sell" }) {
  const [mode, setMode] = useState<"buy" | "sell">(initialMode);
  const { address, network, chainId, balance: storeBalance, provider, internalEvmAddress } = useWalletStore();
  const actorAddress = getNftProfileAddress({ address, provider, network, internalEvmAddress });
  const [, navigate] = useLocation();
  const isEvm = !address || network === "evm" || (!!address && address.startsWith("0x"));
  const isOrahWallet = provider === "orah-wallet";
  useBsvBalance();
  const { balances: evmBalances, loading: evmBalancesLoading } = useEvmBalances(isEvm ? address : null, chainId ?? null);
  const { availableAmount: availableNum, hasLoadedBalance, availableLabel } = resolveNftSpendBalance({
    isEvm,
    isOrahWallet,
    storeBalance,
    evmBalances,
    evmBalancesLoading,
    mintCurrency: post.mint_currency,
  });
  const mintPrice = parseFloat(String(post.mint_price)) || 0;
  const insufficientFunds = mode === "buy" && !!address && hasLoadedBalance && mintPrice > 0 && availableNum < mintPrice;
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState<any>(null);
  const [error, setError] = useState("");
  const [listPriceInput, setListPriceInput] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  // NFT02: pending payment survives reload; NFT03: it must never be
  // blocked by the current balance (no new payment is taken on retry).
  const [pendingTx, setPendingTxState] = useState<string | null>(
    () => loadPendingTx("social-mint", post.id, actorAddress));
  const setPendingTx = (tx: string | null) => {
    savePendingTx("social-mint", post.id, actorAddress, tx);
    setPendingTxState(tx);
  };
  const paidSupport = mintPrice > 0 ? paidNftSupport(post.chain, post.mint_currency) : null;
  const paidUnsupported = !!paidSupport && !paidSupport.ok;
  const paidDisabled = PAID_NFT_DISABLED && mintPrice > 0 && !pendingTx;
  // B2: social-post listings cannot deliver, so selling is disabled.
  const sellDisabled = mode === "sell";
  const actionDisabled = loading || sellDisabled || paidDisabled ||
    (insufficientFunds && !pendingTx) || (mode === "buy" && paidUnsupported && !pendingTx);
  const actionBg = actionDisabled ? "#555" : mode === "buy" ? "#00ff88" : "#ff4444";
  const actionColor = actionDisabled ? "#fff" : mode === "buy" ? "#000" : "#fff";
  const actionLabel = loading
    ? (mode === "buy" ? "Minting…" : "Listing…")
    : mode === "buy" && pendingTx
      ? "Retry recording mint (no new payment)"
      : paidDisabled
        ? "Paid mint disabled"
        : insufficientFunds
          ? "Insufficient Balance"
          : mode === "buy"
            ? paidUnsupported
              ? "Paid mint not supported on this chain"
              : `Collect for ${safePrice(post.mint_price)} ${post.mint_currency}`
            : "Listing disabled";

  function ensureAddress() {
    if (address) return true;
    navigate("/settings");
    return false;
  }

  async function doMint() {
    if (!NFT_PAID_ACTIONS_AVAILABLE && mintPrice > 0 && !pendingTx) { setError(NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE); return; }
    if (!ensureAddress()) return;
    if (!actorAddress) return;
    if (insufficientFunds && !pendingTx) return;
    setLoading(true); setError("");
    const signDeps = { apiBase: API, sign: (a: string, m: string) => signWalletMessage(a, provider ?? undefined, m) };
    const submitMint = async (txHash: string | null) => {
      const signed = await signSocialMutation(signDeps, {
        address: actorAddress,
        action: "social-mint",
        context: buildSocialMintContext({
          postId: post.id, minter: actorAddress, txHash,
          mintPrice: post.mint_price, mintCurrency: post.mint_currency, chain: post.chain,
        }),
        actionLabel: "Minting",
      });
      const r = await fetch(`${API}/social/posts/${post.id}/mint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          minter: actorAddress,
          ...(txHash ? { tx_hash: txHash } : {}),
          nonce: signed.nonce, signature: signed.signature,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error ?? "Mint failed");
      return d;
    };
    try {
      if (mintPrice <= 0) {
        setSuccess(await submitMint(null));
        return;
      }
      // B1: preflight BEFORE payment — anything the backend cannot verify
      // refuses here, so no payment is ever taken for a mint that cannot
      // be recorded. After payment, failures retry submission only.
      const support = paidNftSupport(post.chain, post.mint_currency);
      const { result } = await runPaidNftFlow({
        preflight: async () => {
          const statusRes = await fetch(`${API}/social/mint-status`).catch(() => null);
          const statusData = statusRes?.ok ? await statusRes.json().catch(() => null) : null;
          if (!statusData?.mintEnabled || statusData?.paidMintEnabled === false) {
            throw new Error(PAID_NFT_DISABLED_REASON);
          }
          if (!support.ok) throw new Error(support.reason);
          if (!isEvmAddress(actorAddress) || !isEvmAddress(address) ||
              actorAddress.toLowerCase() !== address!.toLowerCase()) {
            throw new Error("Paid minting requires the connected EVM wallet to be the minter. No payment was taken.");
          }
          if (!isEvmAddress(post.creator)) {
            throw new Error("The creator address cannot receive a verifiable EVM payment. No payment was taken.");
          }
          if (post.max_supply !== null && post.mint_count >= post.max_supply) {
            throw new Error("Sold out. No payment was taken.");
          }
          if (!decimalToWeiExact(post.mint_price)) {
            throw new Error("Mint price is not a verifiable amount. No payment was taken.");
          }
        },
        pay: async () => {
          await switchEvmNetwork(support.chainId!);
          return sendEvmTransfer({
            from: address!, to: post.creator,
            valueWei: decimalToWeiExact(post.mint_price)!,
            targetChainId: support.chainId!,
          });
        },
        wait: async (txHash) => {
          const status = await waitForEvmTransaction(txHash, support.chainId!, requiredConfirmations(post.chain));
          if (status === "reverted") {
            throw new Error("Payment transaction reverted — no mint payment was taken (gas only).");
          }
        },
        submit: (txHash) => submitMint(txHash),
      }, pendingTx);
      setPendingTx(null);
      setSuccess(result);
    } catch (err: any) {
      if (err instanceof PaidFlowError && !/reverted/.test(err.message)) {
        setPendingTx(err.txHash);
      } else if (/reverted/.test(String(err?.message ?? ""))) {
        setPendingTx(null);
      }
      setError(err.message);
    }
    finally { setLoading(false); }
  }

  async function doList() {
    // B2: a social post has no transferable NFT record, so listing it
    // would take a buyer's payment with no delivery. Disabled fail-closed.
    setError("Social-post listings are disabled: a post has no transferable NFT record, so a sale cannot deliver anything to the buyer.");
  }

  return (
    <Portal>
    <div className="w-full h-full flex items-center justify-center" style={{ background: "rgba(0,0,0,0.75)" }} onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl p-6" style={{ background: "hsl(var(--card))" }} onClick={e => e.stopPropagation()}>
        {success ? (
          <div className="text-center py-6">
            <div className="text-5xl mb-3">{mode === "buy" ? "⚡" : "🏷️"}</div>
            <h3 className="text-xl font-bold text-foreground mb-1">{mode === "buy" ? "Off-chain collection record" : "Off-chain listing record"}</h3>
            <p className="text-sm text-muted-foreground mb-2">{post.title}</p>
            <p className="text-xs text-muted-foreground">No on-chain inscription is verified for this social post.</p>
            <button onClick={onClose} className="mt-4 px-6 py-2 rounded-xl text-sm font-bold" style={{ background: "#00ff88", color: "#000" }}>Done</button>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-bold text-foreground">{mode === "buy" ? "Collect NFT" : "List NFT for Sale"}</h3>
              <button onClick={onClose}><X size={18} className="text-muted-foreground" /></button>
            </div>
            <NftPaidActionsUnavailableNotice surface="desktop-mint-sheet" />
            <div className="flex gap-1 mb-4 p-1 rounded-xl bg-muted/30">
              {(["buy", "sell"] as const).map(m => (
                <button key={m} onClick={() => { setMode(m); setError(""); }}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold transition-all ${mode === m ? (m === "buy" ? "bg-green-500/20 text-green-400" : "bg-red-500/20 text-red-400") : "text-muted-foreground"}`}>
                  {m.toUpperCase()}
                </button>
              ))}
            </div>
            {post.image_url && <img src={post.image_url} alt={post.title} className="w-full h-48 object-cover rounded-xl mb-3" />}
            <h4 className="font-bold text-foreground">{post.title}</h4>
            <p className="text-xs text-muted-foreground mt-1">by {post.creator_name || shortAddr(post.creator)}</p>
            {mode === "buy" ? (
              <>
                <div className="mt-3 p-3 rounded-xl bg-muted/20 space-y-1 text-xs text-muted-foreground">
                  <div className="flex justify-between"><span>Price</span><span className="font-bold text-foreground">{safePrice(post.mint_price)} {post.mint_currency}</span></div>
                  {availableLabel && (
                    <div className="flex justify-between">
                      <span>Your balance</span>
                      <span className={`font-mono font-bold ${insufficientFunds ? "text-red-400" : "text-foreground"}`}>{availableLabel}</span>
                    </div>
                  )}
                  <div className="flex justify-between"><span>Chain</span><span style={{ color: CHAIN_COLOR[post.chain] }}>{post.chain}</span></div>
                  <div className="flex justify-between"><span>Collection records</span><span>{fmtNum(post.mint_count)}{post.max_supply ? ` / ${fmtNum(post.max_supply)}` : ""}</span></div>
                </div>
                {insufficientFunds && !pendingTx && <p className="text-xs text-red-400 mt-2">Insufficient balance to collect this NFT</p>}
                {paidDisabled && <p className="text-xs text-amber-400 mt-2">{PAID_NFT_DISABLED_REASON}</p>}
                {paidUnsupported && <p className="text-xs text-amber-400 mt-2">{paidSupport?.reason}</p>}
                {pendingTx && <p className="text-xs text-amber-400 mt-2">Payment sent ({pendingTx.slice(0, 10)}…). Retry recording the mint — you will not be charged again.</p>}
              </>
            ) : (
              <div className="mt-3 space-y-2">
                <label htmlFor="nft-list-price-input" className="text-xs text-muted-foreground font-semibold">Listing Price ({post.mint_currency})</label>
                <input
                  id="nft-list-price-input"
                  aria-describedby="nft-list-price-help"
                  type="number"
                  min="0"
                  step="0.0001"
                  value={listPriceInput}
                  onChange={e => setListPriceInput(e.target.value)}
                  placeholder="0.0000"
                  className="w-full px-3 py-2.5 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary"
                />
                <p id="nft-list-price-help" className="text-xs text-muted-foreground">Mint price: {safePrice(post.mint_price)} {post.mint_currency}</p>
                <p className="text-xs text-amber-400">Listing is disabled: a social post has no transferable NFT record, so a sale could not deliver anything to a buyer.</p>
              </div>
            )}
            <div className="mt-3 rounded-xl border border-border overflow-hidden">
              <button
                onClick={() => setShowAdvanced(v => !v)}
                className="w-full px-3 py-2 text-xs font-bold flex items-center justify-between bg-muted/20 text-foreground"
              >
                <span>Advanced NFT Details</span>
                <ChevronRight size={14} className={`transition-transform ${showAdvanced ? "rotate-90" : ""}`} />
              </button>
              {showAdvanced && (
                <div className="p-3 space-y-1.5 text-[11px] text-muted-foreground">
                  <div className="flex justify-between gap-3"><span>Post ID</span><span className="font-mono text-foreground truncate">{post.id}</span></div>
                  <div className="flex justify-between gap-3"><span>Creator</span><span className="font-mono text-foreground truncate">{post.creator}</span></div>
                  <div className="flex justify-between gap-3"><span>Chain</span><span style={{ color: CHAIN_COLOR[post.chain] ?? "#9ca3af" }}>{post.chain}</span></div>
                  <div className="flex justify-between gap-3"><span>Currency</span><span className="text-foreground">{post.mint_currency}</span></div>
                </div>
              )}
            </div>
            {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
            {!address ? (
              <p className="text-xs text-center text-muted-foreground mt-4">{mode === "buy" ? "Connect wallet to collect" : "Connect wallet to list"}</p>
            ) : (
              <button onClick={mode === "buy" ? doMint : doList} disabled={actionDisabled}
                className="w-full mt-4 py-3 rounded-xl text-sm font-bold disabled:opacity-50 transition-all"
                style={{ background: actionBg, color: actionColor }}>
                {actionLabel}
              </button>
            )}
          </>
        )}
      </div>
    </div>
    </Portal>
  );
}

/* ─── CHAT PANEL (desktop) ───────────────────────────────────────────────────── */
interface ChatMsg {
  id: string; channel: string; wallet: string; displayName: string;
  role: string; text: string; ts: number; txid?: string;
}

function NftChatPanel() {
  const { address, provider, network, internalEvmAddress } = useWalletStore();
  const actor = getNftProfileAddress({ address, provider, network, internalEvmAddress });

  const CHANNEL = "nft";
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [decrypted, setDecrypted] = useState<Record<string, string>>({});
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [online, setOnline] = useState(false);
  const [cryptoReady, setCryptoReady] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cryptoKeyRef = useRef<CryptoKey | null>(null);

  useEffect(() => {
    deriveChannelKey(CHANNEL).then(k => { cryptoKeyRef.current = k; setCryptoReady(true); });
  }, []);

  async function decryptBatch(msgs: ChatMsg[]) {
    if (!cryptoKeyRef.current) return;
    const entries = await Promise.all(
      msgs.map(async m => [m.id, await decryptMessage(cryptoKeyRef.current!, m.text)] as const)
    );
    setDecrypted(prev => ({ ...prev, ...Object.fromEntries(entries) }));
  }

  useEffect(() => {
    if (!cryptoReady) return;
    const src = new EventSource(`${API}/chat/channels/${CHANNEL}/stream`);
    src.onopen = () => setOnline(true);
    src.onerror = () => setOnline(false);
    src.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === "backfill") {
          const msgs: ChatMsg[] = data.messages ?? [];
          setMessages(msgs);
          decryptBatch(msgs);
        } else if (data.id) {
          setMessages(prev => prev.find(m => m.id === data.id) ? prev : [...prev, data]);
          decryptMessage(cryptoKeyRef.current!, data.text).then(plain =>
            setDecrypted(prev => ({ ...prev, [data.id]: plain }))
          );
        }
      } catch {}
    };
    return () => src.close();
  }, [cryptoReady]);

  useEffect(() => {
    if (messages.length > 0) bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  async function sendMsg() {
    const txt = input.trim();
    if (!txt || sending || !cryptoKeyRef.current) return;
    if (!actor) { setError("Connect an EVM wallet to send a signed chat message."); return; }
    setInput("");
    setSending(true);
    setError("");
    try {
      const encrypted = await encryptMessage(cryptoKeyRef.current, txt);
      const context = {
        purpose: "chat-message",
        wallet: actor.toLowerCase(),
        channel: CHANNEL,
        text: encrypted,
        replyTo: null,
      };
      const proof = await signSocialMutation({
        apiBase: API,
        sign: (signerAddress, message) => signWalletMessage(signerAddress, provider ?? undefined, message),
      }, {
        address: actor,
        action: "comment",
        context,
        actionLabel: "Sending an NFT chat message",
      });
      const res = await fetch(`${API}/chat/channels/${CHANNEL}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: encrypted, wallet: actor, ...proof }),
      });
      const d = await res.json();
      if (!res.ok) setError(d.error ?? "Failed to send");
    } catch (err: any) { setError(err?.message ?? "Network error"); }
    finally { setSending(false); inputRef.current?.focus(); }
  }

  const roleColor: Record<string, string> = {
    trader: "hsl(var(--muted-foreground))",
    leader: "hsl(var(--primary))",
    support: "#ffaa00",
    system: "#7b68ee",
    ora: "#00aaff",
  };

  return (
    <div className="flex h-full">
      {/* Message list */}
      <div className="flex-1 flex flex-col min-h-0">
        <div className="flex items-center justify-between px-6 py-3 border-b border-border shrink-0">
          <div className="flex items-center gap-2">
            <MessagesSquare size={16} className="text-primary" />
            <span className="font-bold text-sm text-foreground">NFT Community Chat</span>
            <span className="text-[10px] text-muted-foreground">(real-time · all users)</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded-full font-mono bg-primary/10 text-primary">🔒 E2E encrypted</span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="w-1.5 h-1.5 rounded-full" style={{ background: online ? "hsl(var(--primary))" : "#555", boxShadow: online ? "0 0 5px hsl(var(--primary))" : "none" }} />
            <span className="text-[10px]" style={{ color: online ? "hsl(var(--primary))" : "hsl(var(--muted-foreground))" }}>
              {online ? "live" : "connecting…"}
            </span>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-3">
          {messages.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full text-center py-16">
              <MessagesSquare size={48} className="text-muted-foreground/30 mb-3" />
              <p className="text-base font-semibold text-foreground">NFT Community Chat</p>
              <p className="text-sm text-muted-foreground mt-1 max-w-xs">
                Discuss NFTs, drops, and creator coins with the community. Social posts are off-chain records.
              </p>
            </div>
          )}
          {!cryptoReady && (
            <div className="flex justify-center py-4">
              <span className="text-xs text-muted-foreground">🔒 Initialising encryption…</span>
            </div>
          )}
          {messages.map(msg => {
            const isMe = actor && msg.wallet === actor;
            const isSystem = msg.role === "system" || msg.role === "ora";
            const time = new Date(msg.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            const plainText = decrypted[msg.id] ?? msg.text;
            if (isSystem) {
              return (
                <div key={msg.id} className="flex justify-center">
                  <div className="text-[10px] px-3 py-1 rounded-full bg-primary/10 text-primary/80">{plainText}</div>
                </div>
              );
            }
            return (
              <div key={msg.id} className={`flex gap-3 ${isMe ? "flex-row-reverse" : ""}`}>
                <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${isMe ? "bg-primary/20 text-primary" : "bg-muted text-muted-foreground"}`}>
                  {(msg.displayName?.[0] ?? "?").toUpperCase()}
                </div>
                <div className={`flex flex-col max-w-[60%] ${isMe ? "items-end" : "items-start"}`}>
                  <div className="flex items-center gap-2 mb-0.5">
                    {!isMe && <span className="text-[10px] font-semibold" style={{ color: roleColor[msg.role] ?? "hsl(var(--muted-foreground))" }}>{msg.displayName}</span>}
                    <span className="text-[9px] text-muted-foreground">{time}</span>
                  </div>
                  <div className={`px-3 py-2 rounded-2xl text-sm break-words ${isMe ? "bg-primary text-primary-foreground rounded-br-sm" : "bg-muted text-foreground rounded-bl-sm"}`}>
                    {plainText}
                    {msg.txid && <div className="mt-0.5 text-[9px] font-mono opacity-60 truncate max-w-[200px]">txid: {msg.txid.slice(0, 14)}…</div>}
                  </div>
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>

        {error && <div className="px-6 py-1 text-xs text-destructive bg-destructive/10 shrink-0">{error}</div>}

        <div className="shrink-0 px-6 py-4 border-t border-border">
          {!actor ? (
            <div className="text-center py-3 text-sm text-muted-foreground bg-muted/30 rounded-xl">
              Connect a wallet to join the chat
            </div>
          ) : (
            <div className="flex items-center gap-3 bg-muted/30 rounded-2xl px-4 py-2.5 border border-border">
              <input
                ref={inputRef}
                className="flex-1 bg-transparent text-sm outline-none text-foreground placeholder:text-muted-foreground"
                placeholder="Message the NFT community…"
                value={input}
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => e.key === "Enter" && !e.shiftKey && (e.preventDefault(), sendMsg())}
                maxLength={500}
                disabled={sending}
              />
              <button
                onClick={sendMsg}
                disabled={!input.trim() || sending}
                className="flex items-center justify-center w-8 h-8 rounded-xl transition-all disabled:opacity-40 bg-primary hover:bg-primary/90 disabled:bg-muted"
                style={{ color: input.trim() ? "hsl(var(--primary-foreground))" : "hsl(var(--muted-foreground))" }}>
                <Send size={14} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ── NFT Marketplace components ─────────────────────────────────────────── */

interface NftListing { id: string; nftId: string; collectionId: string; seller: string; chain: string; price: string; currency: string; priceUsd: string | null; status: string; }
interface NftCollection { id: string; name: string; slug: string; chain: string; imageUrl: string | null; floorPrice: string | null; floorCurrency: string | null; volume24h: string | null; totalSupply: number | null; isVerified: boolean; }
interface NftItem { id: string; collectionId: string; name: string; imageUrl: string | null; rarity: string | null; rarityRank: number | null; owner: string | null; }

function BuyBidModal({ listing, nft, mode, walletAddress, onClose, onDone }: {
  listing: NftListing; nft: NftItem | null; mode: "buy" | "bid";
  walletAddress: string | null; onClose: () => void; onDone: () => void;
}) {
  const [bidPrice, setBidPrice] = useState(listing.price);
  const [currency, setCurrency] = useState(listing.currency || "ETH");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [pendingTx, setPendingTxState] = useState<string | null>(
    () => loadPendingTx("nft-buy", listing.id, walletAddress));
  const setPendingTx = (tx: string | null) => {
    savePendingTx("nft-buy", listing.id, walletAddress, tx);
    setPendingTxState(tx);
  };
  const [, navigate] = useLocation();
  const { provider } = useWalletStore();
  const undeliverable = undeliverableListingReason(listing);
  const buySupport = paidNftSupport(listing.chain, listing.currency);

  async function submit() {
    if (!NFT_PAID_ACTIONS_AVAILABLE && !(mode === "buy" && pendingTx)) { setError(NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE); return; }
    if (!walletAddress) { navigate("/settings"); return; }
    if (undeliverable) { setError(undeliverable); return; }
    // NFT01/NFT05: no new buy/bid; only recovery retry of a paid tx.
    if (PAID_NFT_DISABLED && !(mode === "buy" && pendingTx)) {
      setError(PAID_NFT_DISABLED_REASON); return;
    }
    setLoading(true); setError("");
    const signDeps = { apiBase: API, sign: (a: string, m: string) => signWalletMessage(a, provider ?? undefined, m) };
    try {
      if (mode === "buy") {
        // B1: preflight before payment; after payment only submission retries.
        await runPaidNftFlow({
          preflight: async () => {
            if (!buySupport.ok) throw new Error(buySupport.reason);
            if (!isEvmAddress(walletAddress) || !isEvmAddress(listing.seller)) {
              throw new Error("Buying requires an EVM buyer and seller. No payment was taken.");
            }
            if (walletAddress.toLowerCase() === listing.seller.toLowerCase()) {
              throw new Error("Cannot buy your own listing. No payment was taken.");
            }
            if (!decimalToWeiExact(listing.price)) {
              throw new Error("Listing price is not a verifiable amount. No payment was taken.");
            }
            const r = await fetch(`${API}/nft/listings?collectionId=${encodeURIComponent(listing.collectionId)}`);
            const d = r.ok ? await r.json().catch(() => null) : null;
            const stillActive = (d?.listings ?? []).some((l: any) => l.id === listing.id);
            if (!stillActive) {
              throw new Error("This listing is no longer active. No payment was taken.");
            }
          },
          pay: async () => {
            await switchEvmNetwork(buySupport.chainId!);
            return sendEvmTransfer({
              from: walletAddress, to: listing.seller,
              valueWei: decimalToWeiExact(listing.price)!,
              targetChainId: buySupport.chainId!,
            });
          },
          wait: async (txHash) => {
            const status = await waitForEvmTransaction(txHash, buySupport.chainId!, requiredConfirmations(listing.chain));
            if (status === "reverted") {
              throw new Error("Payment transaction reverted — no purchase payment was taken (gas only).");
            }
          },
          submit: async (txHash) => {
            const signed = await signSocialMutation(signDeps, {
              address: walletAddress, action: "nft-buy",
              context: buildNftBuyContext({
                buyer: walletAddress, listingId: listing.id, nftId: listing.nftId,
                seller: listing.seller, price: listing.price, currency: listing.currency,
                chain: listing.chain, txHash,
              }),
              actionLabel: "Buying this NFT",
            });
            const r = await fetch(`${API}/nft/listings/${listing.id}/buy`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                buyer: walletAddress, tx_hash: txHash,
                nonce: signed.nonce, signature: signed.signature,
              }),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error ?? "Purchase failed");
            return d;
          },
        }, pendingTx);
        setPendingTx(null);
      } else {
        const parsedPrice = parseFloat(bidPrice);
        if (!parsedPrice || parsedPrice <= 0) throw new Error("Bid price must be > 0");
        const bidSupport = paidNftSupport(listing.chain, currency);
        if (!bidSupport.ok) throw new Error(bidSupport.reason);
        const price = String(parsedPrice);
        const signed = await signSocialMutation(signDeps, {
          address: walletAddress, action: "nft-bid",
          context: buildNftBidContext({
            bidder: walletAddress, nftId: listing.nftId, collectionId: listing.collectionId,
            chain: listing.chain, price, currency,
          }),
          actionLabel: "Placing a bid",
        });
        const r = await fetch(`${API}/nft/bids`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            nftId: listing.nftId, collectionId: listing.collectionId, bidder: walletAddress,
            chain: listing.chain, price, currency,
            nonce: signed.nonce, signature: signed.signature,
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error ?? "Bid failed");
      }
      setDone(true);
    } catch (err: any) {
      if (err instanceof PaidFlowError && !/reverted/.test(err.message)) setPendingTx(err.txHash);
      else if (/reverted/.test(String(err?.message ?? ""))) setPendingTx(null);
      setError(err.message);
    }
    finally { setLoading(false); }
  }

  return (
    <Portal>
      <div className="w-full h-full flex items-center justify-center" style={{ background: "rgba(0,0,0,0.80)" }} onClick={onClose}>
        <div className="w-full max-w-sm rounded-2xl p-5" style={{ background: "hsl(var(--card))" }} onClick={e => e.stopPropagation()}>
          {done ? (
            <div className="text-center py-6">
              <div className="text-5xl mb-3">{mode === "buy" ? "🎉" : "🏷️"}</div>
              <h3 className="text-lg font-bold text-foreground mb-1">{mode === "buy" ? "Purchased!" : "Bid Placed!"}</h3>
              <p className="text-sm text-muted-foreground mb-4">{mode === "buy" ? `${nft?.name ?? "NFT"} is now yours.` : `Your bid of ${bidPrice} ${currency} is live.`}</p>
              <button onClick={onDone} className="px-6 py-2 rounded-xl text-sm font-bold" style={{ background: "#00ff88", color: "#000" }}>Done</button>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-sm font-bold text-foreground">{mode === "buy" ? "Buy Now" : "Place Bid"}</h3>
                <button onClick={onClose}><X size={18} className="text-muted-foreground" /></button>
              </div>
              <NftPaidActionsUnavailableNotice surface="desktop-buy-bid-modal" />
              {nft?.imageUrl && (
                <div className="rounded-xl overflow-hidden mb-4" style={{ aspectRatio: "1/1" }}>
                  <img src={nft.imageUrl} alt={nft.name} className="w-full h-full object-cover" />
                </div>
              )}
              <p className="text-sm font-bold text-foreground mb-1">{nft?.name ?? listing.nftId}</p>
              {mode === "buy" ? (
                <div className="p-3 rounded-xl bg-muted/20 mb-4 flex justify-between items-center">
                  <span className="text-xs text-muted-foreground">Price</span>
                  <span className="font-bold text-foreground text-sm">{listing.price} {listing.currency}</span>
                </div>
              ) : (
                <div className="space-y-2 mb-4">
                  <label className="text-xs text-muted-foreground">Your bid</label>
                  <div className="flex gap-2">
                    <input type="number" value={bidPrice} onChange={e => setBidPrice(e.target.value)} step="0.001" min="0.001"
                      className="flex-1 px-3 py-2 rounded-xl text-sm bg-muted/30 border border-border text-foreground outline-none focus:border-primary" />
                    <select value={currency} onChange={e => setCurrency(e.target.value)}
                      className="px-2 py-2 rounded-xl text-xs bg-muted/30 border border-border text-foreground outline-none">
                      {["ETH","BSV","BNB","MATIC","USDT","USDC"].map(c => <option key={c}>{c}</option>)}
                    </select>
                  </div>
                  <p className="text-[10px] text-muted-foreground">Floor: {listing.price} {listing.currency}</p>
                </div>
              )}
              {undeliverable && <p className="text-xs text-amber-400 mb-2">{undeliverable}</p>}
              {PAID_NFT_DISABLED && !pendingTx && <p className="text-xs text-amber-400 mb-2">{PAID_NFT_DISABLED_REASON}</p>}
              {mode === "buy" && !undeliverable && !buySupport.ok && <p className="text-xs text-amber-400 mb-2">{buySupport.reason}</p>}
              {pendingTx && <p className="text-xs text-amber-400 mb-2">Payment sent ({pendingTx.slice(0, 10)}…). Retry recording the purchase — you will not be charged again.</p>}
              {error && <p className="text-xs text-red-400 mb-2">{error}</p>}
              {!walletAddress && <p className="text-xs text-amber-400 mb-2">Connect a wallet to {mode === "buy" ? "purchase" : "bid"}.</p>}
              <button onClick={submit} disabled={loading || !walletAddress || !!undeliverable || (PAID_NFT_DISABLED && !(mode === "buy" && pendingTx)) || (mode === "buy" && !buySupport.ok && !pendingTx)}
                className="w-full py-3 rounded-xl font-bold text-sm disabled:opacity-50 transition-all"
                style={{ background: mode === "buy" ? "#00ff88" : "#4a9eff", color: "#000" }}>
                {loading ? "Processing…" : !walletAddress ? "Connect Wallet" : undeliverable ? "Not available" : mode === "buy" && pendingTx ? "Retry recording purchase (no new payment)" : PAID_NFT_DISABLED ? "Marketplace trading disabled" : mode === "buy" ? `Buy for ${listing.price} ${listing.currency}` : `Bid ${bidPrice} ${currency}`}
              </button>
            </>
          )}
        </div>
      </div>
    </Portal>
  );
}

function MarketTab({ walletAddress }: { walletAddress: string | null }) {
  const [collections, setCollections] = useState<NftCollection[]>([]);
  const [listings, setListings] = useState<NftListing[]>([]);
  const [nftMap, setNftMap] = useState<Record<string, NftItem>>({});
  const [selectedCol, setSelectedCol] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<{ listing: NftListing; mode: "buy" | "bid" } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [colR, lstR] = await Promise.all([
        fetch(`${API}/nft/collections`),
        fetch(`${API}/nft/listings${selectedCol ? `?collectionId=${selectedCol}` : ""}`),
      ]);
      if (colR.ok) { const d = await colR.json(); setCollections(d.collections ?? []); }
      if (lstR.ok) {
        const d = await lstR.json();
        const lsts: NftListing[] = d.listings ?? [];
        setListings(lsts);
        // Batch-load NFT details
        const ids = [...new Set(lsts.map(l => l.nftId))];
        const items: Record<string, NftItem> = {};
        await Promise.all(ids.map(async id => {
          try {
            const r = await fetch(`${API}/nft/items/${id}`);
            if (r.ok) { const nd = await r.json(); items[id] = nd.nft ?? nd; }
          } catch {}
        }));
        setNftMap(items);
      }
    } catch {} finally { setLoading(false); }
  }, [selectedCol]);

  useEffect(() => { load(); }, [load]);

  const filtered = selectedCol ? listings.filter(l => l.collectionId === selectedCol) : listings;

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-4 pt-3">
        <NftPaidActionsUnavailableNotice surface="desktop-marketplace" />
      </div>
      {/* Collections strip */}
      <div className="shrink-0 px-4 py-2 border-b border-border">
        <div className="flex gap-2 overflow-x-auto pb-1" style={{ scrollbarWidth: "none" }}>
          <button onClick={() => setSelectedCol(null)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition-all ${!selectedCol ? "bg-primary/20 text-primary" : "bg-muted/30 text-muted-foreground"}`}>
            All Collections
          </button>
          {collections.map(col => (
            <button key={col.id} onClick={() => setSelectedCol(col.id === selectedCol ? null : col.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition-all ${selectedCol === col.id ? "bg-primary/20 text-primary border border-primary/30" : "bg-muted/30 text-muted-foreground"}`}>
              {col.imageUrl && <img src={col.imageUrl} alt="" className="w-4 h-4 rounded-full object-cover" />}
              {col.name}
              {col.floorPrice && <span className="ml-1 text-[9px] opacity-70">{col.floorPrice} {col.floorCurrency}</span>}
            </button>
          ))}
        </div>
      </div>

      {/* Listings grid */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        {loading ? (
          <div className="flex justify-center py-16"><RefreshCw className="animate-spin text-muted-foreground" size={20} /></div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-16 text-muted-foreground">
            <ShoppingBag size={32} className="mx-auto mb-2 opacity-40" />
            <p className="text-sm">No listings yet</p>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {filtered.map(lst => {
              const nft = nftMap[lst.nftId];
              return (
                <div key={lst.id} className="rounded-2xl border border-border bg-card overflow-hidden hover:border-primary/40 transition-all">
                  <div className="aspect-square bg-muted/20 overflow-hidden">
                    {nft?.imageUrl ? (
                      <img src={nft.imageUrl} alt={nft.name} className="w-full h-full object-cover" loading="lazy" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center"><ImageIcon size={24} className="text-muted-foreground/30" /></div>
                    )}
                  </div>
                  <div className="p-3 space-y-2">
                    <p className="text-xs font-bold text-foreground truncate">{nft?.name ?? lst.nftId}</p>
                    {nft?.rarity && (
                      <span className="inline-block text-[9px] px-1.5 py-0.5 rounded-full bg-primary/10 text-primary font-semibold">{nft.rarity}</span>
                    )}
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-xs font-bold text-foreground">{lst.price} <span className="text-muted-foreground font-normal">{lst.currency}</span></div>
                        {lst.priceUsd && <div className="text-[9px] text-muted-foreground">${parseFloat(lst.priceUsd).toFixed(2)}</div>}
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="text-[9px] px-1 py-0.5 rounded font-bold" style={{ background: `${CHAIN_COLOR[lst.chain] ?? "#888"}22`, color: CHAIN_COLOR[lst.chain] ?? "#888" }}>{lst.chain}</span>
                      </div>
                    </div>
                    <div className="flex gap-1.5">
                      <button onClick={() => setModal({ listing: lst, mode: "buy" })}
                        data-testid={`button-nft-buy-${lst.id}`}
                        className="flex-1 py-1.5 rounded-lg text-[10px] font-bold transition-all disabled:opacity-50"
                        style={{ background: "#26362e", color: "#9bb4a5" }}>
                        Buy / recover
                      </button>
                      <button onClick={() => setModal({ listing: lst, mode: "bid" })}
                        disabled={!NFT_PAID_ACTIONS_AVAILABLE}
                        data-testid={`button-nft-bid-${lst.id}`}
                        className="flex-1 py-1.5 rounded-lg text-[10px] font-bold border border-border text-muted-foreground transition-all disabled:opacity-50">
                        Bid unavailable
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {modal && (
        <BuyBidModal
          listing={modal.listing}
          nft={nftMap[modal.listing.nftId] ?? null}
          mode={modal.mode}
          walletAddress={walletAddress}
          onClose={() => setModal(null)}
          onDone={() => { setModal(null); load(); }}
        />
      )}
    </div>
  );
}

type ActiveTab = "market" | "feed" | "search" | "create" | "chat" | "profile";

export function NFTPage() {
  useSEO({
    title: "NFT Marketplace — OrahDEX",
    description: "Browse NFT listings and creator posts on OrahDEX. Paid minting and marketplace actions are unavailable; social post IDs are off-chain until verified.",
    keywords: "NFT marketplace, OrahDEX NFT, BSV NFT, creator coins, social posts",
  });
  const { address, provider, network, internalEvmAddress } = useWalletStore();
  const profileAddress = getNftProfileAddress({ address, provider, network, internalEvmAddress });
  const [activeTab, setActiveTab] = useRememberedView<ActiveTab>("nft.desktop.tab", "market", ["market", "feed", "search", "create", "chat", "profile"]);
  const [likedIds, setLikedIds] = useState<Set<string>>(new Set());
  const [mintPost, setMintPost] = useState<{ post: Post; mode: "buy" | "sell" } | null>(null);
  const [detailPost, setDetailPost] = useState<Post | null>(null);
  const [creatorAddress, setCreatorAddress] = useState<string | null>(null);

  const { toast } = useToast();
  const handleLike = useCallback(async (id: string) => {
    if (!profileAddress) {
      toast({ title: "Connect a wallet to like posts", variant: "destructive" });
      return;
    }
    setLikedIds(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
    try {
      const signed = await signSocialMutation(
        { apiBase: API, sign: (a, m) => signWalletMessage(a, provider ?? undefined, m) },
        { address: profileAddress, action: "like", context: buildLikeContext(id), actionLabel: "Liking a post" },
      );
      const r = await fetch(`${API}/social/posts/${id}/like`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet_address: profileAddress, nonce: signed.nonce, signature: signed.signature }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d?.error ?? "Like failed");
      }
    } catch (err: any) {
      // Revert the optimistic toggle — the server did not record it.
      setLikedIds(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
      toast({ title: "Like not recorded", description: err?.message, variant: "destructive" });
    }
  }, [profileAddress, provider, toast]);

  const openPost = useCallback((p: Post) => setDetailPost(p), []);
  const openCreator = useCallback((a: string) => setCreatorAddress(a), []);

  const INNER_TABS: { key: ActiveTab; label: string; Icon: any }[] = [
    { key: "market",  label: "Market",  Icon: ShoppingBag },
    { key: "feed",    label: "Feed",    Icon: Flame },
    { key: "search",  label: "Search",  Icon: Search },
    { key: "create",  label: "Create",  Icon: PlusSquare },
    { key: "chat",    label: "Chat",    Icon: MessagesSquare },
    { key: "profile", label: "Profile", Icon: User },
  ];

  return (
    <div className="flex flex-col h-[calc(100vh-56px)]" style={{ background: "hsl(var(--background))" }}>
      <div className="flex items-center justify-between px-6 py-3 shrink-0 border-b border-border">
        <div className="flex items-center gap-4">
          <div>
            <h1 className="text-xl font-black tracking-tight text-foreground">Orah<span className="text-primary">NFT</span></h1>
            <div className="text-[10px] font-mono text-muted-foreground">BSV · Multichain · Creator Coins</div>
          </div>
          <div className="flex gap-1 ml-6 p-0.5 rounded-lg bg-muted/30">
            {INNER_TABS.map(({ key, label, Icon }) => (
              <button key={key} onClick={() => setActiveTab(key)}
                className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold transition-all ${activeTab === key ? "bg-primary/20 text-primary" : "text-muted-foreground hover:text-foreground"}`}>
                <Icon size={14} />{label}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-3">
          {(profileAddress ?? address) && (
            <button onClick={() => profileAddress && openCreator(profileAddress)} className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-muted/30 hover:bg-muted/50 transition-colors">
              <Avatar src={undefined} name={profileAddress ?? address!} size={20} />
              <span className="text-xs font-mono text-muted-foreground">{shortAddr(profileAddress ?? address ?? "")}</span>
            </button>
          )}
          <div className="flex items-center gap-1"><div className="w-2 h-2 rounded-full animate-pulse bg-primary" /><span className="text-[10px] text-muted-foreground">live</span></div>
        </div>
      </div>

      <div className="flex-1 overflow-hidden">
        {activeTab === "market"  && <MarketTab walletAddress={profileAddress ?? address} />}
        {activeTab === "feed"    && <FeedTab likedIds={likedIds} onLike={handleLike} onMint={p => setMintPost({ post: p, mode: "buy" })} onOpen={openPost} onCreator={openCreator} />}
        {activeTab === "search"  && <SearchTab onCreator={openCreator} onOpenPost={openPost} />}
        {activeTab === "create"  && <CreateTab onSuccess={() => setActiveTab("feed")} />}
        {activeTab === "chat"    && <NftChatPanel />}
        {activeTab === "profile" && <MyProfileTab onOpenCreator={openCreator} onOpenPost={openPost} />}
      </div>

      {creatorAddress && (
        <CreatorProfileSheet
          creatorAddress={creatorAddress}
          currentUserAddress={profileAddress ?? undefined}
          onClose={() => setCreatorAddress(null)}
          onOpenPost={p => { setCreatorAddress(null); openPost(p); }}
        />
      )}
      {detailPost && (
        <PostDetailSheet
          post={detailPost}
          onClose={() => setDetailPost(null)}
          onMint={p => { setDetailPost(null); setMintPost({ post: p, mode: "buy" }); }}
          onSell={p => { setDetailPost(null); setMintPost({ post: p, mode: "sell" }); }}
          onLike={handleLike}
          liked={likedIds.has(detailPost.id)}
          onCreator={a => { setDetailPost(null); openCreator(a); }}
        />
      )}
      {mintPost && <MintSheet post={mintPost.post} initialMode={mintPost.mode} onClose={() => setMintPost(null)} />}
    </div>
  );
}
