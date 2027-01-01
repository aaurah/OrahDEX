import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "wouter";
import { CoinLogo } from "@/components/CoinLogo";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSignMessage, useAccount, useBalance, useReadContract } from "wagmi";
import { getWalletReadProof, walletReadHeaders, cachedWalletReadHeaders } from "@/lib/walletReadProof";
import { erc20Abi, formatUnits } from "viem";
import { Bell, Star, Share2, AlignJustify, X, TrendingUp, CheckCircle2, AlertCircle, Info, Zap, Check, Wallet, Clock, ListOrdered, ChevronDown, ChevronRight, Plus, Minus, ShoppingCart, Link2, XCircle, ShieldCheck } from "lucide-react";
import { Chart } from "@/components/trading/Chart";
import { ChartTimeControls } from "@/components/trading/ChartTimeControls";
import { chartFetchPlan, readChartPreferences, type ChartRange } from "@/lib/chartTimeframes";
import { MobileMarketSelector } from "@/components/mobile/MobileMarketSelector";
import { ContractAddressBadge } from "@/components/ContractAddressBadge";
import { cn } from "@/lib/utils";
import { useWalletStore } from "@/store/useWalletStore";
import { useNetworkSensitiveState, usePairNetworkSync } from "@/hooks/usePairNetworkSync";
import { isVerifiedPairSupported } from "@/lib/pairNetwork";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { getEvmBalanceTokensForSymbols, useEvmBalances } from "@/hooks/useEvmBalances";
import { useTradeWalletBalances } from "@/hooks/useTradeWalletBalances";
import { useOrderbookMax } from "@/hooks/useOrderbookMax";
import { formatExactOrderAmount, isPositiveOrderAmount, subtractExactOrderAmounts } from "@/lib/orderAmountDisplay";
import { getEthereumOrderbookBlockerMessage, useTradingReadiness } from "@/hooks/useTradingReadiness";
import { formatOrderbookReason, getCloudflareOrderbookBlockerMessage, verifyCloudflareOrderbookBeforeLock, type CloudflareOrderbookConfig } from "@/lib/ethereumOrderbookReadiness";
import { useNotificationStore } from "@/store/useNotificationStore";
import { getDesktopPermission, requestDesktopPermission } from "@/lib/notificationFx";
import { useToast } from "@/hooks/use-toast";
import { useWalletPrices } from "@/hooks/useWalletPrices";
import { useSettingsStore, convertFromUsd, getCurrencySymbol, FIAT_CURRENCIES } from "@/store/useSettingsStore";
import { CHAIN_DISPLAY, ADDRESS_PLACEHOLDERS, getAssetNativeChain, walletCanReceive } from "@/lib/crossChain";
import { MIN_QUICK_FILL_QTY } from "@/lib/tradeConstants";
import { useEscrow } from "@/hooks/useEscrow";
import { LockFundsDialog } from "@/components/trading/LockFundsDialog";
import { HtlcLockRecovery } from "@/components/trading/HtlcLockRecovery";
import { hasEscrow, chainLabel, checkEscrowDeposit, readEscrowDeposit, resolveEscrowAsset, lockOrderbookOrder, cancelOrderbookOrder, orderbookOrderKey } from "@/lib/escrow";
import { isReceiptConfirmationUnknown } from "@/lib/receiptWait";
import { cancelEvmOrderbookOrder, hasPendingEvmOrderbookCancellation, reconcileEvmOrderbookCancellation, retryPendingEvmOrderbookCancellations } from "@/lib/orderbookCancellation";
import { OrderRetryButton } from "@/components/OrderRetryButton";
import { SettlementPendingNotice, isPendingEvmOrder } from "@/components/SettlementPendingNotice";
import { useOrderFee } from "@/hooks/useOrderFee";
import { estimateOrderFee } from "@/lib/orderFee";
import {
  classifyOrderSettlement,
  settlementEvidenceCopy,
  type SettlementEvidenceState,
} from "@/lib/settlementEvidence";
import { useWalletOrderPages } from "@/hooks/useWalletOrderPages";
import { WalletOrdersSummary } from "@/components/WalletOrdersSummary";
import { isActiveOrder } from "@/lib/walletOrderPages";
import { buildRecoveryActivation, isRecoveryQuarantined } from "@/lib/recoveryOrderActions";
import { getViemAccountForAddress } from "@/lib/walletSigner";
import { buildOrderIntentMessage, buildOrderActionMessage, signWalletMessage } from "@/lib/tradeAuth";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";
import { API_BASE } from "@/lib/api";
import { CoinInfoSheet } from "@/components/mobile/CoinInfoSheet";
import { CHAIN_TOKEN_ADDRESSES, TOKEN_DECIMALS } from "@/lib/onChainLiquidity";
import { withWalletRequestTimeout } from "@/lib/walletRequestTimeout.mjs";
import { canSubmitOrder, submitBlockReason, CROSS_CHAIN_ADDRESS_NOTICE, ORDER_REVIEW_NOTICE, balanceReadState } from "@/lib/mobileTradeUx.mjs";
import { pollingInterval } from "@/lib/mobileA11y.mjs";
import { useModalFocus, usePageVisible } from "@/hooks/useModalFocus";
import { TradingRouteReadiness } from "@/components/trading/TradingRouteReadiness";
import { TradeExecutionTracker, type TradeExecutionSubjectType } from "@/components/trading/TradeExecutionTracker";
import { ExecutionHistoryButtons } from "@/components/trading/ExecutionHistoryButtons";
import {
  cumulativeOrderQuantity,
  decimalToUnits,
  floorOrderQuantity,
  limitBuyQuoteUnits,
  normalizeOrderPrice,
  orderbookTapSide,
  percentOfUnits,
  stepOrderPrice,
  unitsToDecimal,
} from "@/lib/orderAmountMath";

/* ── Notifications drawer — backed by the real notification store ── */
const TYPE_ICON: Record<string, React.ReactNode> = {
  order_placed:    <ShoppingCart size={15} className="text-blue-400" />,
  order_filled:    <CheckCircle2 size={15} className="text-green-400" />,
  order_cancelled: <AlertCircle  size={15} className="text-amber-400" />,
  trade:           <Zap          size={15} className="text-violet-400" />,
  bridge:          <Link2        size={15} className="text-cyan-400" />,
  price_alert:     <TrendingUp   size={15} className="text-orange-400" />,
  info:            <Info         size={15} className="text-blue-400" />,
  warning:         <AlertCircle  size={15} className="text-amber-400" />,
  success:         <CheckCircle2 size={15} className="text-green-400" />,
  error:           <AlertCircle  size={15} className="text-red-400" />,
};

function relTime(ts: number) {
  const diff = Date.now() - ts;
  if (diff < 60_000)     return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000)  return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function formatDateTime(value: string | Date | number) {
  return new Date(value).toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const EVM_EXPLORERS: Record<number, string> = {
  1:      "https://etherscan.io/tx/",
  10:     "https://optimistic.etherscan.io/tx/",
  56:     "https://bscscan.com/tx/",
  130:    "https://explorer.unichain.org/tx/",
  137:    "https://polygonscan.com/tx/",
  324:    "https://explorer.zksync.io/tx/",
  1329:   "https://seitrace.com/tx/",
  8453:   "https://basescan.org/tx/",
  42161:  "https://arbiscan.io/tx/",
  43114:  "https://snowtrace.io/tx/",
  59144:  "https://lineascan.build/tx/",
  534352: "https://scrollscan.com/tx/",
};

function getOrderExplorerUrl(order: any): string | null {
  // FE01: only a real broadcast hash gets an explorer link; placeholder and
  // local-record references must not be presented as on-chain proof.
  const txid = String(order?.txid ?? "");
  if (/^0x[0-9a-fA-F]{64}$/.test(txid)) {
    const chainId = order?.chainId ?? order?.evmChainId;
    const base = (chainId && EVM_EXPLORERS[Number(chainId)]) ?? "https://etherscan.io/tx/";
    return base + txid;
  }
  if (/^[0-9a-fA-F]{64}$/.test(txid)) return `https://whatsonchain.com/tx/${txid}`;
  return null;
}

function getNotifPath(n: { type: string; pair?: string; href?: string }): string | null {
  if (n.href) return n.href;
  const { type, pair } = n;
  if (pair) {
    const urlPair = pair.replace("/", "-");
    const isFutures = urlPair.includes("PERP");
    if (["order_placed", "order_filled", "order_cancelled", "order_partial", "trade", "price_alert", "error"].includes(type)) {
      return isFutures ? `/futures/${urlPair}` : `/trade/${urlPair}`;
    }
  }
  if (type === "bridge") return "/swap";
  if (type === "wallet_connected" || type === "wallet_disconnected") return "/portfolio";
  if (type === "withdrawal" || type === "deposit") return "/portfolio";
  if (type === "liquidity") return "/liquidity";
  if (type === "support") return "/admin/support/inbox";
  if (type === "order_placed" || type === "order_cancelled" || type === "order_filled" || type === "order_partial") return "/portfolio";
  return null;
}

function NotificationsDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { notifications, markAllRead, clearAll, markRead } = useNotificationStore();
  const desktopEnabled = useSettingsStore((s) => s.desktopEnabled);
  const setDesktopEnabled = useSettingsStore((s) => s.setDesktopEnabled);
  const [desktopPermission, setDesktopPermission] = useState<NotificationPermission | "unsupported">("default");
  const [, navigate] = useLocation();
  const unread = notifications.filter(n => !n.read).length;

  useEffect(() => { setDesktopPermission(getDesktopPermission()); }, []);

  const toggleBrowserAlerts = async () => {
    if (desktopEnabled && desktopPermission === "granted") {
      setDesktopEnabled(false);
      return;
    }
    const permission = await requestDesktopPermission();
    setDesktopPermission(permission);
    if (permission === "granted") setDesktopEnabled(true);
  };

  const browserAlertStatus = desktopPermission === "unsupported"
    ? "Browser alerts are not supported here"
    : desktopPermission === "denied"
      ? "Blocked in browser settings"
      : desktopEnabled && desktopPermission === "granted"
        ? "Alerts show while this tab is in the background"
        : "Allow alerts while this tab is in the background";

  const handleMarkAll = () => markAllRead();
  const dismiss = (id: string) => {
    markRead(id);
  };

  const handleNotifClick = (n: { id: string; type: string; pair?: string; href?: string }) => {
    markRead(n.id);
    const dest = getNotifPath(n);
    if (!dest) return;
    onClose();
    if (dest.startsWith("http")) {
      window.open(dest, "_blank", "noopener,noreferrer");
      return;
    }
    navigate(dest);
  };

  return (
    <>
      <div
        className={cn("fixed inset-0 z-40 bg-black/60 backdrop-blur-sm transition-opacity duration-200",
          open ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none")}
        onClick={onClose}
      />
      <div
        aria-hidden={!open}
        // @ts-expect-error inert is a valid HTML attribute; React types lag
        inert={!open ? "" : undefined}
        className={cn(
        "fixed top-0 right-0 bottom-0 z-50 w-[85vw] max-w-xs bg-background flex flex-col shadow-2xl transition-transform duration-250 ease-out border-l border-border",
        open ? "translate-x-0 visible" : "translate-x-full invisible"
      )}>
        {/* Header */}
        <div className="flex items-center justify-between px-4 pt-12 pb-3 border-b border-border shrink-0">
          <div className="flex items-center gap-2">
            <Bell size={16} className="text-foreground" />
            <span className="font-bold text-base">Notifications</span>
            {unread > 0 && (
              <span className="text-[10px] font-bold px-1.5 py-0.5 bg-primary text-primary-foreground rounded-full">{unread}</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {unread > 0 && (
              <button onClick={handleMarkAll} className="text-xs text-primary font-semibold">Mark all read</button>
            )}
            <button onClick={onClose} aria-label="Close notifications" className="flex h-11 w-11 items-center justify-center rounded-lg hover:bg-secondary transition-colors">
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border/50">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-foreground">Browser alerts</p>
            <p className="text-[10px] text-muted-foreground">{browserAlertStatus}</p>
          </div>
          <button
            onClick={() => { void toggleBrowserAlerts(); }}
            disabled={desktopPermission === "unsupported" || desktopPermission === "denied"}
            className="shrink-0 rounded-lg border border-border px-2.5 py-1 text-[10px] font-semibold text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            {desktopEnabled && desktopPermission === "granted" ? "Turn off" : desktopPermission === "denied" ? "Blocked" : "Enable"}
          </button>
        </div>

        {/* Notif list */}
        <div className="flex-1 overflow-y-auto overscroll-contain divide-y divide-border/50">
          {notifications.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 gap-3 text-muted-foreground">
              <Bell size={32} className="opacity-30" />
              <p className="text-sm">No notifications yet</p>
              <p className="text-xs text-center px-6 opacity-70">Place an order to see trade updates here</p>
            </div>
          ) : notifications.map(n => {
            const dest = getNotifPath(n);
            return (
            <div
              key={n.id}
              onClick={() => handleNotifClick(n)}
              className={cn(
                "flex gap-3 px-4 py-3.5 relative transition-colors",
                !n.read && "bg-primary/4",
                dest ? "cursor-pointer hover:bg-secondary/50 active:bg-secondary/70" : "cursor-default",
              )}
            >
              {!n.read && <span className="absolute left-1.5 top-1/2 -translate-y-1/2 w-1.5 h-1.5 bg-primary rounded-full" />}
              <div className="w-7 h-7 rounded-full bg-secondary flex items-center justify-center shrink-0 mt-0.5">
                {TYPE_ICON[n.type] ?? <Info size={15} className="text-blue-400" />}
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-start justify-between gap-1">
                  <p className={cn("text-[13px] font-semibold leading-snug", !n.read ? "text-foreground" : "text-muted-foreground")}>{n.title}</p>
                  <button onClick={(e) => { e.stopPropagation(); dismiss(n.id); }} aria-label={`Dismiss notification: ${n.title}`} className="flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground/50 hover:text-muted-foreground">
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">{n.body}</p>
                {n.txid && (
                  <a
                    href={n.href ?? (n.txid.startsWith("0x") ? `https://etherscan.io/tx/${n.txid}` : `https://whatsonchain.com/tx/${n.txid}`)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[10px] text-primary font-mono mt-0.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {n.txid.slice(0, 10)}… <Link2 size={10} />
                  </a>
                )}
                <p className="text-[10px] text-muted-foreground/50 mt-1">{relTime(n.timestamp)}</p>
              </div>
            </div>
          )})}
        </div>

        {/* Footer */}
        <div className="shrink-0 border-t border-border px-4 py-3">
          <button onClick={clearAll} className="w-full text-xs text-muted-foreground hover:text-foreground transition-colors">
            Clear all notifications
          </button>
        </div>
      </div>
    </>
  );
}

/* ── Share toast ── */
type ShareStatus = "shared" | "copied" | "failed";

function ShareToast({ visible, status }: { visible: boolean; status: ShareStatus }) {
  return (
    <div className={cn(
      "fixed bottom-28 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 px-4 py-2.5 rounded-xl bg-foreground text-background text-sm font-semibold shadow-xl transition-all duration-300",
      visible ? "opacity-100 translate-y-0" : "opacity-0 translate-y-2 pointer-events-none"
    )}>
      {status === "copied"
        ? <><Check size={14} /> Link copied!</>
        : status === "failed"
          ? <><AlertCircle size={14} /> Could not share or copy link.</>
          : <><Share2 size={14} /> Shared!</>}
    </div>
  );
}

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");


function fmt(p: number) {
  if (!p || !isFinite(p) || p <= 0) return "—";
  if (p >= 1000)  return p.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (p >= 1)     return p.toFixed(2);
  if (p >= 0.01)  return p.toFixed(4);
  if (p >= 0.001) return p.toFixed(6);
  if (p >= 1e-8)  return p.toFixed(8);
  // Sub-satoshi prices (e.g. BTT/BTC): extend decimal places to show 4 sig figs
  const mag = -Math.floor(Math.log10(p));
  return p.toFixed(Math.min(mag + 3, 18)).replace(/\.?0+$/, "");
}
function fmtVol(v: number) {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(2) + "K";
  return v.toFixed(2);
}

const INDICATORS = ["MA", "EMA", "BOLL"] as const;
type IndicatorName = typeof INDICATORS[number];

// Maps tab name → Chart sub-panel indicator (null = overlay only, no sub-chart change)
const INDICATOR_TO_SUB: Record<IndicatorName, "macd" | "rsi" | "stoch" | "cci" | "williams" | "none" | null> = {
  MA:   null,    // main-chart overlay
  EMA:  null,    // main-chart overlay
  BOLL: null,    // main-chart overlay
};
const PERIODS = [
  { label: "Today", key: "today" },
  { label: "7D",    key: "7d" },
  { label: "30D",   key: "30d" },
  { label: "90D",   key: "90d" },
  { label: "180D",  key: "180d" },
  { label: "1Y",    key: "1y" },
] as const;

type BottomTab = "orderbook" | "trades" | "orders";
type Side = "buy" | "sell";
type OrderType = "limit" | "market" | "stop-limit" | "stop-market" | "trailing-stop" | "post-only";

const ORDER_TYPES: OrderType[] = ["limit", "market"];
const ORDER_TYPE_LABELS: Record<OrderType, string> = {
  "limit":         "Limit",
  "market":        "Market",
  "stop-limit":    "Stop-Limit",
  "stop-market":   "Stop-Market",
  "trailing-stop": "Trailing Stop",
  "post-only":     "Post Only",
};
const ORDER_TYPE_DESCS: Record<OrderType, string> = {
  "limit":         "Set a specific price. Order fills only at that price or better.",
  "market":        "Fills immediately at the best available price.",
  "stop-limit":    "Triggers a limit order when the stop price is reached.",
  "stop-market":   "Triggers a market order when the stop price is reached.",
  "trailing-stop": "Stop price trails the market by a callback rate %.",
  "post-only":     "Always placed as maker. Rejected if it would immediately fill.",
};

function supportsEthereumWalletOrderbookAsset(symbol: string): boolean {
  const normalized = symbol.trim().toUpperCase();
  if (normalized === "ETH") return true;
  return Boolean(CHAIN_TOKEN_ADDRESSES[1]?.[normalized]) &&
    (TOKEN_DECIMALS[normalized] ?? 18) === 18;
}

export function MobileTrade({ symbol: rawSymbol, active = true }: { symbol: string; active?: boolean }) {
  const pageVisible = usePageVisible();
  // Only replace the first hyphen (base-quote separator); keep -PERP suffix intact
  const symbol = rawSymbol.replace(/^([^-]+)-/, "$1/");
  const base = symbol.split("/")[0];
  const quote = symbol.split("/")[1]?.replace("-PERP", "") ?? "USDT";
  const isFutures = rawSymbol.toUpperCase().includes("PERP");
  const chartSymbol = isFutures ? symbol.replace(/-PERP$/i, "") : symbol;

  const { address, balance: walletBalance, chainId: walletChainId, network, provider, internalEvmAddress, internalBsvAddress, internalBchAddress, internalBtcAddress, internalSolAddress, internalXrpAddress, internalLtcAddress, internalDogeAddress } = useWalletStore();
  const { balances: linkedWalletBalances, loading: linkedWalletBalancesLoading } =
    useTradeWalletBalances([base, quote]);
  const { signMessageAsync } = useSignMessage();
  const { address: evmAccountAddress, isConnected: evmConnected } = useAccount();
  const isEvm = network === "evm" || (!network && !!walletChainId);
  const isOrahWallet = provider === "orah-wallet";
  const isExternalEvm = isEvm && !isOrahWallet;
  const isSelfCustodyEvm = isEvm && !!address;
  const needsBnbChainBalance = isEvm &&
    (base.toUpperCase() === "BNB" || quote.toUpperCase() === "BNB") &&
    (walletChainId ?? 1) !== 56;
  const crossChainBalanceAddress = isExternalEvm
    ? evmConnected && evmAccountAddress?.toLowerCase() === address?.toLowerCase()
      ? evmAccountAddress
      : undefined
    : isEvm ? address ?? undefined : undefined;
  const crossChainBalanceAccountMismatch =
    (needsBnbChainBalance || (isEvm && base.toUpperCase() === "A8" && (walletChainId ?? 1) !== 1)) &&
    isExternalEvm && !crossChainBalanceAddress;
  const canReadBnbChainBalance = needsBnbChainBalance && !!crossChainBalanceAddress;
  const {
    data: bnbChainBalanceData,
    isLoading: bnbChainBalanceLoading,
    isError: bnbChainBalanceError,
  } = useBalance({
    address: crossChainBalanceAddress as `0x${string}` | undefined,
    chainId: 56,
    query: {
      enabled: canReadBnbChainBalance,
      staleTime: 30_000,
      refetchInterval: 60_000,
    },
  });
  const bnbChainBalanceFailed = needsBnbChainBalance &&
    (crossChainBalanceAccountMismatch || (canReadBnbChainBalance && bnbChainBalanceError));
  const bnbChainBalancePending = canReadBnbChainBalance && bnbChainBalanceLoading;
  const bnbChainBalance = bnbChainBalanceData
    ? Number.parseFloat(formatUnits(bnbChainBalanceData.value, bnbChainBalanceData.decimals)) || 0
    : 0;
  const needsA8EthereumBalance = isEvm &&
    base.toUpperCase() === "A8" &&
    (walletChainId ?? 1) !== 1;
  const a8EthereumAddress = CHAIN_TOKEN_ADDRESSES[1]?.A8 as `0x${string}` | undefined;
  const canReadA8EthereumBalance =
    needsA8EthereumBalance && !!a8EthereumAddress && !!crossChainBalanceAddress;
  const {
    data: a8EthereumBalanceRaw,
    isLoading: a8EthereumBalanceLoading,
    isError: a8EthereumBalanceError,
  } = useReadContract({
    address: a8EthereumAddress,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: crossChainBalanceAddress
      ? [crossChainBalanceAddress as `0x${string}`]
      : undefined,
    chainId: 1,
    query: {
      enabled: canReadA8EthereumBalance,
      staleTime: 30_000,
      refetchInterval: 60_000,
    },
  });
  const a8EthereumBalanceFailed = needsA8EthereumBalance &&
    (crossChainBalanceAccountMismatch || (canReadA8EthereumBalance && a8EthereumBalanceError));
  const a8EthereumBalancePending = canReadA8EthereumBalance && a8EthereumBalanceLoading;
  const a8EthereumBalance = a8EthereumBalanceRaw != null
    ? Number.parseFloat(formatUnits(a8EthereumBalanceRaw, TOKEN_DECIMALS.A8 ?? 18)) || 0
    : 0;
  // Default to chainId 1 (Ethereum mainnet) when wallet hasn't reported a chain yet,
  // matching Portfolio behavior — otherwise the balance fetch never starts and Trade
  // shows 0 even though the wallet holds funds.
  const requestedBalanceTokens = getEvmBalanceTokensForSymbols(walletChainId ?? 1, [base, quote]);
  const { balances: evmTokenBalances, loading: evmBalancesLoading, refresh: refreshEvmBalances } = useEvmBalances(
    isEvm ? address : null,
    isEvm ? (walletChainId ?? 1) : null,
    requestedBalanceTokens,
  );
  const evmOrderbookConfigQuery = useQuery({
    queryKey: ["evm-orderbook-settlement-config", walletChainId],
    queryFn: async () => {
      const response = await fetch(`${BASE}/api/orders/evm-settlement/config`, { cache: "no-store" });
      if (!response.ok) throw new Error("Ethereum order escrow status could not be checked");
      return await response.json() as CloudflareOrderbookConfig;
    },
    enabled: isEvm && !!address && (walletChainId == null || walletChainId === 1),
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
  const evmOrderbookConfig = evmOrderbookConfigQuery.data;
  const canCheckEthereumOrderbook =
    isEvm &&
    !isFutures;
  const tradingReadinessQuery = useTradingReadiness(`${BASE}/api`, symbol, {
    walletChainId,
    walletAddress: address,
    enabled: canCheckEthereumOrderbook && !!address,
  });
  const tradingReadinessBlocker = getEthereumOrderbookBlockerMessage(
    tradingReadinessQuery.data,
    walletChainId,
    tradingReadinessQuery.isError,
  );
  const isCloudflareOrderbook = evmOrderbookConfig?.backend === "cloudflare-orderbook";
  const cloudflareBlocker = isCloudflareOrderbook
    ? getCloudflareOrderbookBlockerMessage(evmOrderbookConfig, symbol, walletChainId)
    : null;
  const walletOrderbookAvailable =
    isEvm &&
    walletChainId === 1 &&
    !isFutures &&
    supportsEthereumWalletOrderbookAsset(base) &&
    supportsEthereumWalletOrderbookAsset(quote) &&
    isVerifiedPairSupported(evmOrderbookConfig?.supportedPairs, `${base}/${quote}`) &&
    evmOrderbookConfig?.available === true &&
    !evmOrderbookConfigQuery.isError &&
    (isCloudflareOrderbook
      ? cloudflareBlocker === null
      : !tradingReadinessQuery.isError &&
        tradingReadinessQuery.data?.routes.ethereumWalletOrderbook.available === true &&
        tradingReadinessQuery.data.routes.ethereumWalletOrderbook.routeAvailable === true &&
        tradingReadinessQuery.data.routes.ethereumWalletOrderbook.canPlaceLimit === true &&
        tradingReadinessQuery.data.routes.ethereumWalletOrderbook.walletCompatible === true &&
        tradingReadinessBlocker === null);
  const walletOrderbookViewOnly =
    canCheckEthereumOrderbook && !walletOrderbookAvailable;
  const walletOrderbookNetworkPending =
    canCheckEthereumOrderbook && !!address && walletChainId == null;
  const walletOrderbookWrongChain =
    canCheckEthereumOrderbook && walletChainId != null && walletChainId !== 1;
  const walletOrderbookReadinessPending =
    canCheckEthereumOrderbook &&
    walletChainId === 1 &&
    (evmOrderbookConfigQuery.isPending ||
      (!isCloudflareOrderbook && tradingReadinessQuery.isPending));
  const walletOrderbookFailureMessage = canCheckEthereumOrderbook
    ? evmOrderbookConfigQuery.isError
      ? "Orderbook escrow configuration could not be verified. New wallet-funded orders are disabled."
      : isCloudflareOrderbook
        ? cloudflareBlocker ?? "Cloudflare orderbook readiness could not be verified. New wallet-funded orders are disabled."
        : tradingReadinessBlocker ??
          formatOrderbookReason(
            evmOrderbookConfig?.reason,
            "Ethereum wallet escrow configuration could not be verified. New wallet-funded orders are disabled.",
          )
    : "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  const externalWalletOrderbookUnavailable =
    !!address &&
    ((isEvm && !walletOrderbookAvailable) || (!isEvm && !isOrahWallet));
  // FE02: fee from the config that will charge it (escrow feeBps on the
  // Ethereum wallet route, otherwise the pair's market taker fee).
  const orderFee = useOrderFee({
    apiBase: `${BASE}/api`,
    symbol,
    walletOrderbookAvailable,
    escrowFeeBps: evmOrderbookConfig?.feeBps,
  });
  const { open: openWallet } = useWalletModalStore();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { addNotification } = useNotificationStore();
  const [apiBalances, setApiBalances] = useState<Record<string, number>>({});
  const [apiBalanceUnavailable, setApiBalanceUnavailable] = useState(false);
  // Start as true so EVM users see "—" immediately rather than a flash of on-chain balance
  const [apiBalancesLoading, setApiBalancesLoading] = useState(true);
  const fetchApiBalances = useCallback(async (b: string, q: string, addr: string) => {
    const fetchOne = async (asset: string) => {
      try {
        const r = await fetch(
          `${BASE}/api/balances/${asset}?walletAddress=${encodeURIComponent(addr)}`,
          { cache: "no-store", headers: cachedWalletReadHeaders(addr) },
        );
        if (!r.ok) return balanceReadState({ ok: false });
        const j = await r.json();
        const parsed = Number(j.available);
        return balanceReadState({ ok: j.available !== undefined && j.available !== null, available: parsed });
      } catch { return balanceReadState(null); }
    };
    setApiBalancesLoading(true);
    const [bRes, qRes] = await Promise.all([fetchOne(b), fetchOne(q)]);
    setApiBalanceUnavailable(bRes.status !== "verified" || qRes.status !== "verified");
    setApiBalances({ [b]: bRes.available ?? 0, [q]: qRes.available ?? 0 });
    setApiBalancesLoading(false);
  }, []);
  // Fetch internal exchange balance for ALL connected wallets — not just Orah.
  // External EVM wallets accumulate internal balance after exchange trades or
  // on-chain swap settlements. Without this, sell orders on cross-chain pairs
  // (e.g. EVM wallet selling BSV) are incorrectly blocked by the sell guard.
  useEffect(() => {
    if (!address) { setApiBalances({}); setApiBalanceUnavailable(false); return; }
    fetchApiBalances(base, quote, address);
  }, [address, symbol, fetchApiBalances, base, quote]);
  // Mainnet wallet balances become orderable only when the API confirms the
  // atomic escrow and matching path is enabled. Otherwise keep ledger-only
  // behavior so wallet balances are never mistaken for reserved funds.
  const usesApiBalance = !walletOrderbookAvailable && !walletOrderbookViewOnly;
  // Show pending state only when the current mode depends on ledger balances.
  const balancesPending = usesApiBalance && apiBalancesLoading;

  const { quoteCurrency } = useSettingsStore();
  const { prices: crossPrices } = useWalletPrices();
  const BTC_USD_RATE = crossPrices.BTC.usd || 83000;
  const BSV_USD_RATE = crossPrices.BSV.usd || 16;
  const ETH_USD_RATE = crossPrices.ETH.usd || 2400;
  const QUOTE_TO_USD: Record<string, number> = {
    USDT: 1, USDC: 1, TUSD: 1, USDD: 1, FDUSD: 1,
    BTC: BTC_USD_RATE, ETH: ETH_USD_RATE, BSV: BSV_USD_RATE,
    BNB: crossPrices.BNB?.usd || 580,
    BCH: crossPrices.BCH?.usd || 320,
    SOL: crossPrices.SOL?.usd || 130,
    MATIC: crossPrices.MATIC?.usd || 0.32,
    AVAX: crossPrices.AVAX?.usd || 18,
    ARB: crossPrices.ARB?.usd || 0.42,
    OP: crossPrices.OP?.usd || 0.70,
    FTM: crossPrices.FTM?.usd || 0.51,
    MNT: crossPrices.MNT?.usd || 0.70,
  };

  // Also fetch orders placed under the alternate address (BSV ↔ EVM cross-network)
  const altAddress = (internalEvmAddress && internalEvmAddress !== address)
    ? internalEvmAddress
    : (internalBsvAddress && internalBsvAddress !== address)
      ? internalBsvAddress
      : null;

  const orderPages = useWalletOrderPages([address, altAddress], symbol);
  const myOrders = orderPages.orders;
  const openOrders = myOrders.filter(isActiveOrder);
  const historyOrders = myOrders.filter(o => !isActiveOrder(o));

  // ── Compute amounts locked in open orders ACROSS ALL markets ──────────────
  // External wallets hold funds on-chain; the exchange cannot debit them until
  // an order fills. We must subtract every open order that locks the same
  // asset, not just orders on the current pair — e.g. an open BUY on APE/ETH
  // locks ETH, and that same ETH can't be used to BUY 0G on 0G/ETH.
  // For sells the base of each order locks; for buys the quote of each order locks.
  const allOpenOrders = myOrders.filter((o: any) => o.status === "open");
  const lockedSellQty = allOpenOrders
    .filter((o: any) => o.side === "sell" && (String(o.symbol).split("/")[0] || "").toUpperCase() === base.toUpperCase())
    .reduce((sum: number, o: any) => sum + parseFloat(o.quantity ?? "0"), 0);
  // lockedBuySpend is computed AFTER lastPrice (below) because market orders have
  // price: null and need lastPrice as a fallback to compute the correct spend amount.

  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [syncingCancellationId, setSyncingCancellationId] = useState<string | null>(null);
  useEffect(() => {
    if (!address) return;
    let stopped = false;
    let busy = false;
    const sync = async () => {
      if (busy || document.hidden || stopped) return;
      busy = true;
      try {
        const completed = await retryPendingEvmOrderbookCancellations(address);
        if (completed.length && !stopped) {
          void queryClient.invalidateQueries({ queryKey: ["orders"] });
          void queryClient.invalidateQueries({ queryKey: ["portfolio-orders"] });
          void queryClient.invalidateQueries({ queryKey: ["orderbook"] });
        }
      } finally { busy = false; }
    };
    void sync();
    const timer = window.setInterval(() => void sync(), 20_000);
    window.addEventListener("focus", sync);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", sync);
    };
  }, [address, queryClient]);

  const syncCompletedCancellation = async (order: any) => {
    if (syncingCancellationId) return;
    const txHash = window.prompt("Paste the public Ethereum transaction hash of the completed cancellation. This only syncs the order; it sends no wallet transaction.");
    if (!txHash?.trim()) return;
    setSyncingCancellationId(String(order.id));
    try {
      await reconcileEvmOrderbookCancellation({
        orderId: String(order.id),
        walletAddress: String(order.walletAddress || order.ownerWalletAddress || ""),
        txHash: txHash.trim(),
      });
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      void queryClient.invalidateQueries({ queryKey: ["portfolio-orders"] });
      void queryClient.invalidateQueries({ queryKey: ["orderbook"] });
      toast({ title: "Cancellation synced", description: "The confirmed cancellation has been recorded. No new wallet transaction was sent." });
    } catch (error) {
      toast({ title: "Cancellation not synced yet", description: error instanceof Error ? error.message : "Could not verify cancellation.", variant: "destructive" });
    } finally { setSyncingCancellationId(null); }
  };
  const [recoveringEvmOrders, setRecoveringEvmOrders] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const getOrderWalletAddress = (order: any) => (
    String(order?.walletAddress || order?.ownerWalletAddress || "")
  );

  const cancelMutation = useMutation({
    mutationFn: async ({ orderId, walletAddress: orderWalletAddress, fundingRef }: {
      orderId: string;
      walletAddress: string;
      fundingRef?: string | null;
    }) => {
      if (fundingRef?.startsWith("evm-order:1:")) {
        return cancelEvmOrderbookOrder({
          orderId,
          walletAddress: orderWalletAddress,
          fundingRef,
          isOrahWallet,
          provider: provider ?? undefined,
        });
      }

      // Step 1 (best-effort): release any on-chain escrow lock so the user
      // gets their coins back. Only send the on-chain cancel tx if there is
      // actually a deposit in escrow — calling cancel() on an order that was
      // never locked causes "OrahDEXEscrow: no deposit" to revert, which
      // triggers a confusing "Gas fee estimation failed" prompt in the wallet.
      if (escrowAvailable && walletChainId) {
        let hasDeposit = false;
        try {
          // 4-second timeout: a slow RPC shouldn't stall the cancel button.
          const dep = await Promise.race([
            readEscrowDeposit(orderId, walletChainId),
            new Promise<never>((_, reject) => setTimeout(
              () => reject(new Error("Could not verify the escrow state. No cancellation was submitted; check the wallet network and retry.")),
              4_000,
            )),
          ]);
          hasDeposit = !!dep && !dep.released;
        } catch (error) {
          throw error;
        }

        if (hasDeposit) {
          try {
            await cancelOrderOnChain(orderId);
          } catch (e: any) {
            const msg = String(e?.message ?? "").toLowerCase();
            // Swallow "nothing to refund" errors (race: deposit released between
            // our check and the tx) — surface real failures (user rejection, etc).
            const isMissingDeposit =
              msg.includes("no deposit") ||
              msg.includes("already settled") ||
              msg.includes("already released");
            if (!isMissingDeposit) throw e;
          }
        }
      }
      // Step 2: tell the server to remove the order from the orderbook.
      const nonce = crypto.randomUUID();
      const expiry = String(Math.floor(Date.now() / 1000) + 300);
      const signature = await signWalletMessage(orderWalletAddress, provider ?? undefined,
        buildOrderActionMessage({ walletAddress: orderWalletAddress, action: "cancel", orderId, nonce, expiry }));
      const res = await fetch(`${BASE}/api/orders/${orderId}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          walletAddress: orderWalletAddress,
          signature,
          nonce,
          expiry,
        }),
      });
      if (res.status === 404) {
        throw new Error("This order is not owned by the selected wallet. Refresh your orders and retry.");
      }
      if (!res.ok) {
        const details = await res.json().catch(() => ({}));
        throw new Error(String(details?.error ?? "Failed to cancel order"));
      }
      return res.json();
    },
    onMutate: ({ orderId }) => {
      setCancellingId(orderId);
      // Keep the order visible/open until wallet confirmation AND API proof
      // verification succeed. A pending prompt is not a completed refund.
    },
    onSuccess: (result) => {
      if (result?.refundConfirmed) {
        toast({
          title: "Ethereum refund confirmed",
          description: `${result.refundAmount} ${result.refundAsset} returned by the escrow contract. It was not credited to the exchange ledger.`,
        });
      } else {
        toast({ title: "Order cancelled", description: "The cancellation was confirmed." });
      }
    },
    onError: (err: any, _vars) => {
      toast({
        title: hasPendingEvmOrderbookCancellation(_vars.orderId, _vars.walletAddress) ? "Cancellation sync pending" : "Cancel failed",
        description: String(err?.message ?? "Could not cancel order"),
        variant: "destructive",
      });
    },
    onSettled: () => {
      setCancellingId(null);
      void orderPages.refetch();
      queryClient.invalidateQueries({ queryKey: ["portfolio-orders"] });
      queryClient.invalidateQueries({ queryKey: ["orderbook", symbol] });
      queryClient.invalidateQueries({ queryKey: ["trades", symbol] });
      if (usesApiBalance && address) {
        void fetchApiBalances(base, quote, address);
        queryClient.invalidateQueries({ queryKey: ["mobile-exchange-balances", address] });
      }
      if (walletOrderbookAvailable) void refreshEvmBalances();
    },
  });
  const handleCancelOrder = useCallback((order: any) => {
    const walletAddress = getOrderWalletAddress(order);
    if (!walletAddress) {
      toast({
        title: "Cancel failed",
        description: "Order owner wallet is missing. Refresh and try again.",
        variant: "destructive",
      });
      return;
    }
    cancelMutation.mutate({
      orderId: String(order.id),
      walletAddress,
      fundingRef: order.fundingRef,
    });
  }, [cancelMutation, toast]);

  const handleRecoverEvmOrders = async () => {
    if (!address || recoveringEvmOrders) return;
    setRecoveringEvmOrders(true);
    try {
      const proof = await walletRequestAuthHeaders({ address, network: "evm", provider: provider ?? undefined,
        resource: "financial-action", method: "POST", context: { action: "orders.recover-evm", lockTxHash: "" } });
      const response = await fetch(`${API_BASE}/orders/recover-evm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...proof },
        body: JSON.stringify({ walletAddress: address }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error ?? "Could not scan Ethereum escrow orders.");
      await Promise.all([
        orderPages.refetch(),
        queryClient.invalidateQueries({ queryKey: ["orderbook", symbol] }),
      ]);
      const count = Number(result?.count ?? 0);
      toast({
        title: count > 0 ? "Escrow orders quarantined" : "No new escrow orders",
        description: count > 0
          ? `${count} confirmed on-chain order${count === 1 ? " is" : "s are"} recorded for review. They cannot match before signed activation. Verified cancellation remains available.`
          : "No confirmed active Ethereum orders were missing from My Orders.",
      });
    } catch (error: any) {
      toast({
        title: "Could not recover order list",
        description: String(error?.message ?? "Ethereum escrow scan failed."),
        variant: "destructive",
      });
    } finally {
      setRecoveringEvmOrders(false);
    }
  };

  // Explicit tap only: signed activation promotes a quarantined recovered
  // order into the book. Never called on load/refresh/poll.
  const handleActivateRecoveredOrder = async (order: any) => {
    const walletAddress = getOrderWalletAddress(order);
    const activation = buildRecoveryActivation(order, walletAddress);
    if (!activation || activatingId) {
      if (!activation) toast({ title: "Cannot activate", description: "Recovered order details are missing. Rescan Ethereum escrow and try again.", variant: "destructive" });
      return;
    }
    setActivatingId(String(order.id));
    try {
      const proof = await walletRequestAuthHeaders({ address: walletAddress, network: "evm", provider: provider ?? undefined,
        resource: "financial-action", method: "POST", context: activation.context });
      const response = await fetch(`${API_BASE}/orders/recover-evm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...proof },
        body: JSON.stringify(activation.body),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result?.activated !== true) throw new Error(result?.error ?? "Activation was not confirmed. The order stays quarantined; funds remain in escrow.");
      await Promise.all([
        orderPages.refetch(),
        queryClient.invalidateQueries({ queryKey: ["orderbook", symbol] }),
      ]);
      toast({ title: "Recovered order activated", description: "Your escrow order is now open in the order book and can match." });
    } catch (error: any) {
      toast({ title: "Activation failed", description: String(error?.message ?? "Could not activate recovered order."), variant: "destructive" });
    } finally {
      setActivatingId(null);
    }
  };

  // ── Submission lock — prevents any multi-submit path ─────────────────────────
  // useRef is synchronous (unlike useState) so it blocks double-taps that happen
  // within the same React render cycle before isPending propagates.
  const isSubmittingRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useNetworkSensitiveState(false);
  const [submissionStage, setSubmissionStage] = useState("");
  const walletSignAbortRef = useRef<(() => void) | null>(null);
  // Content fingerprint: same symbol+side+amount within 2 seconds = duplicate
  const lastOrderFingerprintRef = useRef<string | null>(null);

  // Dedup guard — prevents double banner/toast when the same fill event fires twice
  const lastProcessedTradeIdRef = useRef<string | null>(null);

  // Pre-read sessionStorage once so initial state can hydrate from it.
  const _bootLockFlow: any = (() => {
    if (typeof window === "undefined") return null;
    try {
      const raw = window.sessionStorage.getItem("orahdex:lockFlow:v1");
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  })();
  const [orderResult, setOrderResult] = useState<{
    tradeId: string | null;
    matched: boolean;
    txid?: string;
    explorerUrl?: string | null;
    side: string;
    base: string;
    quoteSymbol: string;
    avgFillPrice: number;
    filledQty: number;
    filledQtyText?: string;
    remainingQtyText?: string | null;
    orderQtyText?: string;
    receivedQtyText?: string | null;
    fee: number;
    quantity: number;
    price: number;
    evidenceState?: SettlementEvidenceState;
  } | null>(_bootLockFlow?.order ?? null);
  const [trackedExecution, setTrackedExecution] = useState<{
    subjectType: TradeExecutionSubjectType;
    id: string;
    walletAddress: string;
  } | null>(null);
  const [escrowTx, setEscrowTx] = useState<{ txHash: string; explorerUrl: string } | null>(_bootLockFlow?.tx ?? null);
  const { escrowAvailable, status: escrowStatus, lockOrder, cancelOrder: cancelOrderOnChain, isLoading: escrowLoading, errorMsg: escrowErrorMsg, txResult: escrowTxResult, reset: resetEscrow } = useEscrow();
  // Lock-funds confirmation dialog (opens when user taps "Lock funds on X")
  // ── Persistence: mobile Safari kills the tab when the user opens imToken
  // to sign, so we save the in-flight lock state to sessionStorage and
  // re-hydrate it when the tab reloads. After hydration we also poll the
  // escrow contract once to detect locks that *did* complete while we were away.
  const LOCK_FLOW_KEY = "orahdex:lockFlow:v1";
  type LockFlowSnapshot = {
    open:    boolean;
    params:  { orderId: string; side: "buy" | "sell"; base: string; quote: string; quantity: number; price: number; } | null;
    tx:      { txHash: string; explorerUrl: string } | null;
    order:   any | null;  // orderResult, so the open-order card stays visible
  };
  const initialLockFlow: LockFlowSnapshot | null = (() => {
    if (typeof window === "undefined") return null;
    try {
      const raw = window.sessionStorage.getItem(LOCK_FLOW_KEY);
      return raw ? (JSON.parse(raw) as LockFlowSnapshot) : null;
    } catch { return null; }
  })();
  const [lockDialogOpen, setLockDialogOpen]   = useState<boolean>(initialLockFlow?.open ?? false);
  const [pendingLockParams, setPendingLockParams] = useState<{
    orderId: string; side: "buy" | "sell"; base: string; quote: string;
    quantity: number; price: number;
  } | null>(initialLockFlow?.params ?? null);

  // ── Persist lock-flow snapshot to sessionStorage on every change ──────────
  useEffect(() => {
    if (typeof window === "undefined") return;
    const snap: LockFlowSnapshot = {
      open:   lockDialogOpen,
      params: pendingLockParams,
      tx:     escrowTx,
      order:  orderResult,
    };
    // Only persist while a lock flow is "live" — otherwise clear it so we
    // don't re-open the dialog on the next visit.
    const isLive = lockDialogOpen || !!escrowTx || (!!pendingLockParams && !!orderResult && !orderResult.matched);
    if (isLive) {
      try { window.sessionStorage.setItem(LOCK_FLOW_KEY, JSON.stringify(snap)); } catch {}
    } else {
      try { window.sessionStorage.removeItem(LOCK_FLOW_KEY); } catch {}
    }
  }, [lockDialogOpen, pendingLockParams, escrowTx, orderResult]);

  // ── On mount: if we restored a pending lock, check on-chain whether the
  // tx already completed while the tab was backgrounded. If so, jump straight
  // to "success" so the user sees their funds locked instead of the confirm
  // screen offering to re-lock (which would revert with "already locked").
  useEffect(() => {
    if (!pendingLockParams || escrowTx || !walletChainId) return;
    let cancelled = false;
    (async () => {
      const dep = await checkEscrowDeposit(pendingLockParams.orderId, walletChainId);
      if (cancelled || !dep || dep.released) return;
      setEscrowTx({
        txHash: "",  // unknown — but the contract confirms funds are sitting in escrow
        explorerUrl: `https://etherscan.io/address/0xeE234cEb85697b64800E696699b7841e00413B4f`,
      });
      // Refresh on-chain balances so the deduction shows immediately
      setTimeout(() => { refreshEvmBalances(); }, 500);
    })();
    return () => { cancelled = true; };
  // intentionally only on mount + when chainId resolves
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletChainId]);

  const [orderError, setOrderError] = useState<{ message: string; code?: string } | null>(null);


  const orderMutation = useMutation({
    mutationFn: async (body: object) => {
      const res = await fetch(`${BASE}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        let errMsg = "Order failed";
        let errCode: string | undefined;
        try {
          const errData = await res.json();
          errMsg  = errData?.error ?? errMsg;
          errCode = errData?.code;
        } catch { /* ignore parse error */ }
        const err: any = new Error(errMsg);
        err.code = errCode;
        err.status = res.status;
        throw err;
      }
      return res.json();
    },
    onSuccess: (data, variables: any) => {
      setOrderError(null);
      const matched  = data?.matched ?? false;
      // FE01: matched is not settled — classify the evidence held. This also
      // covers HTTP 202 pending-confirmation responses (matched may be false).
      const evidence = classifyOrderSettlement(data);
      const evidenceCopy = settlementEvidenceCopy(evidence.state);
      const txid     = evidence.txid ?? undefined;
      const explorerUrl = evidence.explorerUrl;
      const tradeId  = data?.id ?? null;
      const ordSide  = variables?.side ?? side;
      const ordBase  = data?.symbol?.split("/")[0] ?? base;
      const ordQuote = data?.quoteSymbol ?? quote;

      // ── Dedup guard: must run BEFORE any state update or toast ───────────────
      if (matched && tradeId && tradeId === lastProcessedTradeIdRef.current) return;
      if (matched && tradeId) lastProcessedTradeIdRef.current = tradeId;

      // ── Fill data: all sourced from API response, never from user inputs ──────
      // data.filledQuantity — actual qty filled (base asset, set by matcher)
      // data.price          — avgFillPrice (always set for matched orders)
      // data.total          — filledQty × price (gross quote, set by matcher)
      // data.fee            — charged fee in quote currency (rate from pair/escrow config)
      const filledQty    = Number(data?.filledQuantity ?? 0);
      const filledQtyText = formatExactOrderAmount(data?.filledQuantity ?? "0");
      const orderQtyText = formatExactOrderAmount(data?.quantity ?? variables?.quantity ?? "0");
      const remainingQtyValue = data?.remainingQuantity ??
        subtractExactOrderAmounts(data?.quantity ?? variables?.quantity ?? "0", data?.filledQuantity ?? "0");
      const remainingQtyText = remainingQtyValue == null
        ? "—"
        : formatExactOrderAmount(remainingQtyValue);
      const hasFilledQty = isPositiveOrderAmount(data?.filledQuantity);
      const hasRemainingQty = isPositiveOrderAmount(remainingQtyValue);
      const receivedQtyText = ordSide === "sell"
        ? subtractExactOrderAmounts(data?.total, data?.fee ?? "0")
        : hasFilledQty ? filledQtyText : null;
      const fillProgressCopy = hasFilledQty
        ? `Filled ${filledQtyText} ${ordBase}${hasRemainingQty ? `; ${remainingQtyText} ${ordBase} remains open.` : "."}`
        : `${orderQtyText} ${ordBase} remains open.`;
      const avgFillPrice = Number(data?.price ?? (data?.total && filledQty > 0 ? Number(data.total) / filledQty : 0));
      const fee          = data?.fee ?? 0;

      // Limit/stop order display fields for unmatched orders
      const ordQtyDisplay   = data?.quantity ?? variables?.quantity ?? "";
      const ordPriceDisplay = data?.price && !matched ? String(data.price) : (variables?.price ?? "");

      // ── Release submission lock so next order can be placed ──────────────────
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setSubmissionStage("");

      setEscrowTx(null);
      setOrderResult({
        tradeId, matched, txid, explorerUrl,
        side: ordSide, base: ordBase, quoteSymbol: ordQuote, avgFillPrice, filledQty, fee,
        filledQtyText,
        remainingQtyText: remainingQtyValue == null ? null : remainingQtyText,
        orderQtyText,
        receivedQtyText,
        quantity: Number(ordQtyDisplay) || 0,
        price:    Number(ordPriceDisplay) || 0,
        evidenceState: evidence.state,
      });
      if (tradeId) {
        setTrackedExecution({
          subjectType: "order",
          id: String(tradeId),
          walletAddress: String(data?.walletAddress ?? address ?? ""),
        });
      }
      setAmount("");

      // ── Auto-open the lock-funds confirmation popup the moment the order
      // is placed — so the user sees the popup directly after tapping
      // Buy/Sell instead of having to find a separate "Lock funds on ETH"
      // button. Only open for unmatched (open) orders on a chain where
      // escrow is deployed, and only when self-custody escrow is available.
      if (
        evidence.state === "open" &&
        !matched &&
        tradeId &&
        !String(data?.fundingRef ?? "").startsWith("evm-order:1:") &&
        escrowAvailable &&
        hasEscrow(walletChainId ?? 0)
      ) {
        const usePrice = Number(ordPriceDisplay) > 0 ? Number(ordPriceDisplay) : lastPrice;
        const useQty   = Number(ordQtyDisplay) || 0;
        // For a buy order the lock amount = quantity × price. If price is still
        // 0 (market order placed before the price feed loads) we can't compute
        // a valid lock amount. Skip the auto-popup — the manual "Lock funds"
        // button will remain available once the price feed arrives.
        const lockAmountKnown = ordSide === "sell" ? useQty > 0 : (useQty > 0 && usePrice > 0);
        // Also verify the token is resolvable to an on-chain address before
        // opening the dialog — tokens not in CHAIN_TOKEN_ADDRESSES would show
        // Amount "—" with the button permanently disabled. The order was already
        // accepted server-side with sig-only proof, so skip the lock dialog
        // gracefully for unlisted tokens instead of showing a broken popup.
        const lockAssetResolvable = lockAmountKnown && !!resolveEscrowAsset(
          walletChainId ?? 0,
          ordSide as "buy" | "sell",
          ordBase, ordQuote, useQty, usePrice,
        );
        // Always reset stale escrow state when a new order is placed so the
        // previous cancel/lock error doesn't bleed through to the new order card.
        resetEscrow();
        if (lockAssetResolvable) {
          setPendingLockParams({
            orderId:  tradeId,
            side:     ordSide as "buy" | "sell",
            base:     ordBase,
            quote:    ordQuote,
            quantity: useQty,
            price:    usePrice,
          });
          setLockDialogOpen(true);
        }
      }

      void orderPages.refetch();
      queryClient.invalidateQueries({ queryKey: ["portfolio-orders"] });
      if (usesApiBalance && address) {
        void fetchApiBalances(base, quote, address);
        queryClient.invalidateQueries({ queryKey: ["mobile-exchange-balances", address] });
      }
      if (walletOrderbookAvailable) void refreshEvmBalances();
      setTimeout(() => setOrderResult(null), 10000);

      if (evidence.state === "pending_confirmation") {
        toast({
          title: evidenceCopy.title,
          description: `${fillProgressCopy} ${data?.message ?? evidenceCopy.detail}`,
        });
        addNotification({
          type: "order_filled",
          title: `${ordSide === "sell" ? "SELL" : "BUY"} Order — ${evidenceCopy.title}`,
          body: `${fillProgressCopy} ${evidenceCopy.detail}`,
          pair: symbol,
          side: ordSide as "buy" | "sell",
          txid: txid ?? undefined,
          href: explorerUrl ?? undefined,
        });
      } else if (evidence.state !== "open" && address) {
        // Compute amount from fill payload — never from wallet diff. Only a
        // confirmed on-chain settlement may be described as received
        // on-chain; other states name the amount without that claim.
        let receivedQty: string;
        let receivedTok: string;
        if (ordSide === "sell") {
          receivedQty = receivedQtyText ?? "—";
          receivedTok = ordQuote;
        } else {
          receivedQty = receivedQtyText ?? "—";
          receivedTok = ordBase;
        }
        const amountLine = receivedQty === "—"
          ? `${fillProgressCopy} ${evidenceCopy.detail}`
          : evidence.state === "confirmed_onchain"
          ? `${fillProgressCopy} +${receivedQty} ${receivedTok} settled on-chain to your wallet`
          : evidence.state === "local_record_only" || evidence.state === "ledger_recorded"
            ? `${fillProgressCopy} +${receivedQty} ${receivedTok} credited to your OrahDEX balance`
            : `${fillProgressCopy} ${receivedQty} ${receivedTok} — ${evidenceCopy.detail}`;

        toast({
          title: evidenceCopy.title,
          description: amountLine,
        });
        addNotification({
          type: "order_filled",
          title: `${ordSide === "sell" ? "SELL" : "BUY"} Order — ${evidenceCopy.title}`,
          body: amountLine,
          pair: symbol,
          side: ordSide as "buy" | "sell",
          txid: txid ?? undefined,
          href: explorerUrl ?? undefined,
        });
      } else {
        // Unmatched: use quantity and price from the API-confirmed order record
        const qtyStr = ordQtyDisplay ? String(ordQtyDisplay) : amount;
        toast({
          title: `📋 ${ordSide === "sell" ? "Sell" : "Buy"} Order Placed`,
          description: ordPriceDisplay
            ? `${fillProgressCopy} · ${qtyStr} ${ordBase} @ $${parseFloat(ordPriceDisplay).toLocaleString()} · open in order book`
            : `${fillProgressCopy} — waiting for a matching ${ordSide === "sell" ? "buyer" : "seller"}`,
        });
        addNotification({
          type: "order_placed",
          title: `${ordSide === "sell" ? "SELL" : "BUY"} Order Open`,
          body: ordPriceDisplay
            ? `${fillProgressCopy} · ${qtyStr} ${ordBase} @ $${parseFloat(ordPriceDisplay).toLocaleString()}`
            : `${fillProgressCopy} in order book`,
          pair: symbol,
          side: ordSide as "buy" | "sell",
        });
      }
    },
    onError: (err: any) => {
      // Release lock on error so the user can try again
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setSubmissionStage("");
      lastOrderFingerprintRef.current = null;
      const msg  = err?.message ?? "Could not place order";
      const code = err?.code;
      setOrderError({ message: msg, code });
      toast({
        title:       code === "NO_LIQUIDITY" ? "No Liquidity" : "Order Failed",
        description: code === "NO_LIQUIDITY"
          ? "No matching sellers found. Place a limit order to set your price instead."
          : code === "DEPOSIT_REQUIRED"
          ? (usesApiBalance
            ? "This route needs an existing trading balance. Exchange-account top-ups are disabled; use a wallet-funded route instead."
            : isSelfCustodyEvm
              ? "Insufficient wallet balance. Receive funds into your connected wallet before trading."
              : "Receive funds into your connected wallet from another wallet before trading.")
          : code === "INSUFFICIENT_FUNDS"
          ? (usesApiBalance
            ? "Insufficient balance. Check your trading balance."
            : "Insufficient wallet balance. Check your on-chain funds.")
          : msg,
        variant: "destructive",
      });
    },
  });

  const [interval, setInterval] = useState<string>(() =>
    readChartPreferences(localStorage.getItem("orahdex-mobile-interval"), localStorage.getItem("orahdex-mobile-range")).interval);
  const [chartRange, setChartRange] = useState<ChartRange>(() =>
    readChartPreferences(localStorage.getItem("orahdex-mobile-interval"), localStorage.getItem("orahdex-mobile-range")).range);
  useEffect(() => { localStorage.setItem("orahdex-mobile-range", chartRange); }, [chartRange]);
  const [activeIndicator, setActiveIndicator] = useState<IndicatorName | null>(null);
  const [bottomTab, setBottomTab] = useState<BottomTab>("orderbook");
  const [starred, setStarred] = useState(false);
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [coinInfoOpen, setCoinInfoOpen] = useState(false);
  const [shareToastVisible, setShareToastVisible] = useState(false);
  const [shareStatus, setShareStatus] = useState<ShareStatus>("shared");
  const [side, setSide] = useState<Side>("buy");

  useEffect(() => {
    const openNotifications = () => setNotifOpen(true);
    window.addEventListener("orahdex:open-mobile-notifications", openNotifications);
    return () => window.removeEventListener("orahdex:open-mobile-notifications", openNotifications);
  }, []);

  const handleShare = async () => {
    const url = new URL(`${BASE}/trade/${rawSymbol.replace(/\//g, "-")}`, window.location.origin).toString();
    const text = `Trade ${symbol} on OrahDEX — Trade Means DEX`;
    let status: ShareStatus = "failed";
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: `OrahDEX — ${symbol}`, text, url });
        status = "shared";
      } catch (error) {
        // Closing the native share sheet is normal and should not show an error.
        if ((error as DOMException)?.name === "AbortError") return;
      }
    }

    if (status !== "shared") {
      let copied = false;
      try {
        if (typeof navigator.clipboard?.writeText === "function") {
          await navigator.clipboard.writeText(url);
          copied = true;
        }
      } catch {
        // Use the selection-based fallback below in Safari and embedded browsers.
      }
      if (!copied) {
        const field = document.createElement("textarea");
        field.value = url;
        field.setAttribute("readonly", "");
        field.style.position = "fixed";
        field.style.opacity = "0";
        field.style.fontSize = "16px";
        document.body.appendChild(field);
        field.select();
        field.setSelectionRange(0, field.value.length);
        try {
          copied = document.execCommand("copy");
        } catch {
          copied = false;
        }
        field.remove();
      }
      status = copied ? "copied" : "failed";
    }
    setShareStatus(status);
    setShareToastVisible(true);
    setTimeout(() => setShareToastVisible(false), 2200);
  };
  const [orderType, setOrderType] = useState<OrderType>("limit");
  const selectableOrderTypes = walletOrderbookAvailable
    ? (["limit"] as OrderType[])
    : ORDER_TYPES;
  useEffect(() => {
    if (walletOrderbookAvailable && orderType !== "limit") setOrderType("limit");
  }, [walletOrderbookAvailable, orderType]);
  const [orderTypeOpen, setOrderTypeOpen] = useState(false);
  const [price, setPrice] = useState("");
  const [stopPrice, setStopPrice] = useState("");
  const [trailingRate, setTrailingRate] = useState("");
  const [amount, setAmount] = useState("");

  // Clear order form fields whenever the trading pair changes.
  // MobileTrade is a keep-alive tab component (no key prop) — the same instance
  // is reused across all pair navigations, so state does NOT reset automatically.
  // Without this, a price like "4421" from ETH/USDT persists on the next pair
  // and produces a wildly out-of-market limit order that confuses users.
  useEffect(() => {
    setPrice("");
    setAmount("");
    setStopPrice("");
    setTrailingRate("");
  }, [rawSymbol]);
  const [showOrderForm, setShowOrderForm] = useState(false);
  const closeOrderForm = useCallback(() => {
    if (isSubmitting) return;
    setOrderTypeOpen(false);
    setShowOrderForm(false);
  }, [isSubmitting]);
  const scrollBodyRef  = useRef<HTMLDivElement>(null);
  const orderFormRef   = useRef<HTMLDivElement>(null);
  const orderFormSheetRef = useRef<HTMLElement>(null);
  const orderTypeSheetRef = useRef<HTMLElement>(null);
  // A11Y-01: initial focus, Tab trap, background inert, restore to opener.
  // Nested order-type sheet stacks on top and restores focus into the form.
  useModalFocus(showOrderForm, orderFormSheetRef);
  useModalFocus(showOrderForm && orderTypeOpen, orderTypeSheetRef);
  const revealOrderForm = useCallback(() => {
    setShowOrderForm(true);
  }, []);
  useEffect(() => {
    if (!showOrderForm) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (orderTypeOpen) {
        setOrderTypeOpen(false);
      } else if (!isSubmitting) {
        setShowOrderForm(false);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [showOrderForm, isSubmitting, orderTypeOpen]);
  const [receiveAddress, setReceiveAddress] = useState("");
  const baseChain = getAssetNativeChain(base);
  const canReceiveBase = walletCanReceive(network, baseChain);
  const isBaseEvmChain = baseChain === "evm";
  const hasMobileInternalEvm = !!internalEvmAddress && network === "bsv";
  const mobileEvmHandled = isBaseEvmChain && hasMobileInternalEvm;
  const isMobileBsvChain = baseChain === "bsv";
  const hasMobileInternalBsv = !!internalBsvAddress && network === "evm";
  const mobileBsvHandled = isMobileBsvChain && hasMobileInternalBsv;
  const isMobileBtcChain = baseChain === "bitcoin";
  const hasMobileInternalBtc = !!internalBtcAddress && network === "evm";
  const mobileBtcHandled = isMobileBtcChain && hasMobileInternalBtc;
  const isMobileSolChain  = baseChain === "solana";
  const hasMobileInternalSol  = !!internalSolAddress  && network === "evm";
  const mobileSolHandled  = isMobileSolChain  && hasMobileInternalSol;
  const isMobileXrpChain  = baseChain === "ripple";
  const hasMobileInternalXrp  = !!internalXrpAddress  && network === "evm";
  const mobileXrpHandled  = isMobileXrpChain  && hasMobileInternalXrp;
  const isMobileLtcChain  = baseChain === "litecoin";
  const hasMobileInternalLtc  = !!internalLtcAddress  && network === "evm";
  const mobileLtcHandled  = isMobileLtcChain  && hasMobileInternalLtc;
  const isMobileDogeChain = baseChain === "dogecoin";
  const hasMobileInternalDoge = !!internalDogeAddress && network === "evm";
  const mobileDogeHandled = isMobileDogeChain && hasMobileInternalDoge;
  const hasMobileSeparateBtcAddr = !!internalBtcAddress && internalBtcAddress !== internalBsvAddress;
  const showCrossChainNotice = side === "buy" && !!address && !canReceiveBase && !mobileEvmHandled && !mobileBsvHandled && !mobileBtcHandled && !mobileSolHandled && !mobileXrpHandled && !mobileLtcHandled && !mobileDogeHandled;
  const showMobileEvmInfo  = side === "buy" && !!address && network === "bsv" && isBaseEvmChain    && hasMobileInternalEvm;
  const showMobileBsvInfo  = side === "buy" && !!address && network === "evm" && isMobileBsvChain  && hasMobileInternalBsv;
  const showMobileBtcInfo  = side === "buy" && !!address && network === "evm" && isMobileBtcChain  && hasMobileInternalBtc;
  const showMobileSolInfo  = side === "buy" && !!address && network === "evm" && isMobileSolChain  && hasMobileInternalSol;
  const showMobileXrpInfo  = side === "buy" && !!address && network === "evm" && isMobileXrpChain  && hasMobileInternalXrp;
  const showMobileLtcInfo  = side === "buy" && !!address && network === "evm" && isMobileLtcChain  && hasMobileInternalLtc;
  const showMobileDogeInfo = side === "buy" && !!address && network === "evm" && isMobileDogeChain && hasMobileInternalDoge;
  const crossChainName = CHAIN_DISPLAY[baseChain] ?? baseChain;
  const crossChainPlaceholder = ADDRESS_PLACEHOLDERS[baseChain] ?? `${base} address…`;

  const encodedSymbol = encodeURIComponent(symbol);
  const encodedChartSymbol = encodeURIComponent(chartSymbol);

  const { data: ticker } = useQuery({
    queryKey: ["ticker", symbol],
    queryFn: () => fetch(`${BASE}/api/markets/${encodedSymbol}/ticker`).then(r => r.json()),
    // PERF-01: pause while keep-alive tab inactive / page hidden; cache is
    // shared by query key so tab switches do not refetch redundantly.
    refetchInterval: pollingInterval(5000, { active, visible: pageVisible }),
    staleTime: 4000,
  });

  const mobilePlan = chartFetchPlan(interval, chartRange);
  const mobileApiInterval = mobilePlan.interval;
  const mobileCandleLimit = mobilePlan.limit;

  const { data: candleResponse = { candles: [] as any[], source: null as string | null }, isLoading: candlesLoading } = useQuery({
    queryKey: ["candles", chartSymbol, mobileApiInterval, mobileCandleLimit],
    queryFn: async () => {
      const response = await fetch(
        `${BASE}/api/markets/${encodedChartSymbol}/candles?interval=${mobileApiInterval}&limit=${mobileCandleLimit}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error(`Candle request failed: ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload)) throw new Error("Invalid candle response");
      return {
        candles: payload,
        source: response.headers.get("X-Candle-Source"),
      };
    },
    refetchInterval: pollingInterval(30000, { active, visible: pageVisible }),
    staleTime: 20000,
    retry: 2,
  });

  const { data: perfCandles = [] } = useQuery({
    queryKey: ["perf-candles", symbol],
    queryFn: () => fetch(
      `${BASE}/api/markets/${encodedSymbol}/candles?interval=1d&limit=400`,
      { cache: "no-store" },
    ).then(r => r.json()),
    enabled: !isFutures,
    refetchInterval: pollingInterval(300_000, { active, visible: pageVisible }),
    staleTime: 240_000,
  });

  const { data: orderBook } = useQuery({
    queryKey: ["orderbook", symbol],
    queryFn: () => fetch(`${BASE}/api/markets/${encodedSymbol}/orderbook`).then(r => r.json()),
    refetchInterval: pollingInterval(5000, { active, visible: pageVisible }),
    staleTime: 4000,
  });

  const { data: recentTrades = [] } = useQuery({
    queryKey: ["trades", symbol],
    queryFn: async () => {
      const r = await fetch(`${BASE}/api/markets/${encodedSymbol}/trades`);
      const d = await r.json();
      return Array.isArray(d) ? d : [];
    },
    refetchInterval: pollingInterval(5000, { active, visible: pageVisible }),
    staleTime: 4000,
  });

  const lastExecution = Array.isArray(recentTrades) ? recentTrades[0] : undefined;
  const executionRevision = lastExecution
    ? `${chartSymbol}:${lastExecution.id}:${lastExecution.quantity}:${lastExecution.timestamp}` : "";
  const lastExecutionRevisionRef = useRef("");
  useEffect(() => {
    if (isFutures || !executionRevision || lastExecutionRevisionRef.current === executionRevision) return;
    lastExecutionRevisionRef.current = executionRevision;
    void queryClient.invalidateQueries({ queryKey: ["candles", chartSymbol] });
  }, [executionRevision, chartSymbol, queryClient, isFutures]);

  const lastPrice = parseFloat(ticker?.lastPrice) || 0;

  useEffect(() => {
    if (walletOrderbookAvailable && !price && lastPrice > 0) setPrice(String(lastPrice));
  }, [walletOrderbookAvailable, price, lastPrice]);


  // ── lockedBuySpend: quote asset spent in open buy orders ───────────────────
  // Market orders have price: null in the DB, so we fall back to lastPrice to
  // estimate how much quote is tied up. Without this, market buy orders would
  // show the full on-chain balance as "available" even with an open order.
  // Sum quote spend across ALL open buy orders whose quote asset matches the
  // current quote — e.g. on 0G/ETH, an open BUY on APE/ETH also locks ETH.
  const lockedBuySpend = allOpenOrders
    .filter((o: any) => o.side === "buy" && (String(o.symbol).split("/")[1] || "").toUpperCase() === quote.toUpperCase())
    .reduce((sum: number, o: any) => {
      const qty = parseFloat(o.quantity ?? "0") || 0;
      // For cross-pair locks we cannot reuse the current market's lastPrice as
      // a fallback. Limit orders carry an explicit price; market orders have
      // already debited at fill time, so price=null orders are very rare here.
      const px  = parseFloat(o.price ?? "0") || 0;
      return sum + qty * px;
    }, 0);

  const tickerChange = Number(ticker?.priceChangePercent ?? ticker?.priceChangePercent24h);
  const hasTickerChange = Number.isFinite(tickerChange);
  const change = hasTickerChange ? tickerChange : 0;
  const high24 = parseFloat(ticker?.highPrice) || 0;
  const low24  = parseFloat(ticker?.lowPrice)  || 0;
  const vol24  = parseFloat(ticker?.volume)    || 0;
  const volQuote = lastPrice * vol24;

  // Fallback price for candles/orderbook when ticker hasn't loaded yet
  const fallbackPrice = lastPrice > 0 ? lastPrice : 0;
  const candleRows = Array.isArray(candleResponse.candles) ? candleResponse.candles : [];
  const candleSource = candleResponse.source?.toLowerCase() ?? "";
  const hasQuoteSnapshots = candleSource.includes("orderbook-snapshots");
  const hasReferenceCandles = candleSource.includes("online-reference:");
  const hasConfirmedFills = candleSource.includes("orahdex-confirmed-fills");
  const hasExecutedCandleTrades = candleSource.includes("orahdex-trades") || hasConfirmedFills;
  const confirmedTradesOnly = candleSource === "orahdex-confirmed-fills";
  const chartDataSourceLabel = confirmedTradesOnly
    ? "OrahDEX confirmed fills"
    : hasConfirmedFills
      ? "Reference + fills"
      : hasReferenceCandles && ticker?.priceSource === "orahdex-confirmed-fills"
        ? "Reference candles"
        : hasQuoteSnapshots
          ? hasExecutedCandleTrades ? "Trades + quotes" : "Quote snapshots · 0 trades"
          : isFutures ? "SPOT REFERENCE" : hasExecutedCandleTrades ? "Online reference + fills" : "Online reference";
  const chartDataSourceTitle = confirmedTradesOnly
    ? "Candles contain only confirmed OrahDEX fills. Online quotes and open orders do not change these candles."
    : hasConfirmedFills
      ? "Real online-reference history is combined with confirmed OrahDEX fills in their original candle buckets; reference bars are not executions."
      : hasReferenceCandles && ticker?.priceSource === "orahdex-confirmed-fills"
        ? "Candles show real online-reference history. The displayed orderbook price remains the latest confirmed OrahDEX fill."
        : hasQuoteSnapshots
          ? hasExecutedCandleTrades
            ? "Contains completed OrahDEX fills plus zero-volume order-book quote observations; quotes are not trades."
            : "Sparse best-bid/ask observations from verified open orders. These are not executed trades; candle volume is zero."
          : undefined;
  // Show only API-returned order-book entries; an unavailable book stays empty.
  const rawOB = orderBook as any;
  // Bridge pairs cannot synthesize fillable depth, but confirmed wallet-escrow
  // orders returned by the API are real and must remain visible.
  const hasRealOB = rawOB?.bids?.length > 0 || rawOB?.asks?.length > 0;
  const chartPrice = fallbackPrice;
  const effectiveOrderBook = useMemo(
    () => hasRealOB ? orderBook : { bids: [], asks: [] },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hasRealOB, orderBook, fallbackPrice],
  );


  /* ── Live browser-tab price title ────────────────────────────────────── */
  useEffect(() => {
    if (!lastPrice) return;
    const sign = change >= 0 ? "▲" : "▼";
    document.title = `${sign} ${fmt(lastPrice)} | ${base}/${quote} | OrahDEX`;
    return () => { document.title = "OrahDEX"; };
  }, [lastPrice, change, base, quote]);

  // Persist interval across page refreshes
  useEffect(() => { localStorage.setItem('orahdex-mobile-interval', interval); }, [interval]);

  // Quote-currency and cross-rate computations
  const quoteToUSD    = QUOTE_TO_USD[quote] ?? 1;
  const priceUSD      = lastPrice * quoteToUSD;
  const isFiatTarget  = FIAT_CURRENCIES.some(c => c.code === quoteCurrency);
  const isStableQuote = ["USDT","USDC","TUSD","USDD","FDUSD"].includes(quote);
  const showConverted = isStableQuote && (isFiatTarget || ["BTC","ETH","BNB","SOL","BSV"].includes(quoteCurrency));
  const convertedPrice = showConverted ? convertFromUsd(priceUSD, quoteCurrency) : null;
  const quoteSym       = showConverted ? getCurrencySymbol(quoteCurrency) : null;
  const isBTCBase = base === "BTC";
  const isBSVBase = base === "BSV";
  const crossBTC  = isBTCBase ? 1 : priceUSD > 0 ? priceUSD / BTC_USD_RATE : 0;
  const crossBSV  = isBSVBase ? 1 : priceUSD > 0 ? priceUSD / BSV_USD_RATE : 0;

  const asks = (effectiveOrderBook?.asks ?? []).slice(0, 8).reverse();
  const bids = (effectiveOrderBook?.bids ?? []).slice(0, 8);

  const handleIntervalChange = useCallback((iv: string) => setInterval(iv), []);

  const needsLimitPrice = orderType === "limit" || orderType === "stop-limit" || orderType === "post-only";
  const effectivePrice  = needsLimitPrice
    ? (parseFloat(price || "0") || lastPrice)
    : lastPrice;
  const amtNum  = parseFloat(amount || "0");
  const totalNum = effectivePrice * amtNum;
  const total = totalNum > 0 ? fmt(totalNum) : "";

  const FEE_RATE = orderFee.rate;
  const estFeeAmount = estimateOrderFee(totalNum, orderFee);
  const estFee  = amtNum > 0 && totalNum > 0
    ? estFeeAmount === null
      ? (orderFee.pending ? "checking…" : "unavailable")
      : fmt(estFeeAmount) + " " + quote
    : "--";

  // ── Canonical L2 chain awareness ──────────────────────────────────────────
  // Each L2 chain carries a canonical native asset that's 1:1 with its L1.
  // e.g. ETH on Base (BaseETH) = ETH. ETH on Arb (ArbETH) = ETH. All tradeable in ETH markets.
  const CHAIN_INFO: Record<number, { name: string; nativeSymbol: string; l2Label: string | null }> = {
    1:      { name: "Ethereum",  nativeSymbol: "ETH",  l2Label: null },
    8453:   { name: "Base",      nativeSymbol: "ETH",  l2Label: "Base" },     // BaseETH = canonical ETH
    42161:  { name: "Arbitrum",  nativeSymbol: "ETH",  l2Label: "Arb"  },     // ArbETH = canonical ETH
    10:     { name: "Optimism",  nativeSymbol: "ETH",  l2Label: "OP"   },     // OPETH = canonical ETH
    137:    { name: "Polygon",   nativeSymbol: "ETH",  l2Label: "Polygon" },   // bridged ETH
    56:     { name: "BSC",       nativeSymbol: "BNB",  l2Label: null },
    43114:  { name: "Avalanche", nativeSymbol: "AVAX", l2Label: null },
    59144:  { name: "Linea",     nativeSymbol: "ETH",  l2Label: "Linea" },
    534352: { name: "Scroll",    nativeSymbol: "ETH",  l2Label: "Scroll" },
    5000:   { name: "Mantle",    nativeSymbol: "MNT",  l2Label: null },
  };
  const chainInfo = walletChainId ? CHAIN_INFO[walletChainId] : null;
  // Native symbol for non-EVM networks (BSV, BTC, SOL)
  const nativeSymbol: string = network === "bsv" || network === "bsv-test" ? "BSV"
    : network === "btc" ? "BTC"
    : network === "bch" ? "BCH"
    : network === "sol" ? "SOL"
    : network === "xrp" ? "XRP"
    : network === "ltc" ? "LTC"
    : network === "doge" ? "DOGE"
    : network === "tron" ? "TRX"
    : chainInfo?.nativeSymbol ?? "ETH";
  // For EVM external wallets: never use the persisted wallet store balance as a fallback.
  // It may hold a stale internal-ledger value (e.g. 1,472 ETH). Use 0 until useEvmBalances
  // completes its first RPC fetch. For non-EVM (BSV/BTC/SOL) the store is set by on-chain
  // polling hooks so it is safe to use.
  const walletBal = address && walletBalance && !isEvm ? parseFloat(walletBalance) : 0;

  // Resolve ERC-20 balances for base and quote tokens
  const erc20BaseBalance  = evmTokenBalances.find(t => t.symbol.toUpperCase() === base.toUpperCase())?.amount  ?? 0;
  const erc20QuoteBalance = evmTokenBalances.find(t => t.symbol.toUpperCase() === quote.toUpperCase())?.amount ?? 0;

  // Native token is usable as base (e.g. ETH on Base selling in ETH/USDT)
  const isNativeBase  = nativeSymbol === base;
  // Native token is usable as quote spend (e.g. ETH on Arbitrum buying in TOKEN/ETH)
  const isNativeQuote = nativeSymbol === quote;

  // useEvmBalances always includes the native token in its results alongside ERC-20s.
  // Prefer the hook value so we never show the stale wallet-store ledger balance.
  // Fall back to walletBal only before the hook's first fetch (evmTokenBalances empty).
  const walletBaseBalance = base.toUpperCase() === "A8" && needsA8EthereumBalance
    ? a8EthereumBalance
    : base.toUpperCase() === "BNB" && needsBnbChainBalance
      ? bnbChainBalance
      : linkedWalletBalances[base.toUpperCase()]
        ?? (evmTokenBalances.length > 0 ? erc20BaseBalance : isNativeBase ? walletBal : 0);
  const walletQuoteBalance = quote.toUpperCase() === "BNB" && needsBnbChainBalance
    ? bnbChainBalance
    : linkedWalletBalances[quote.toUpperCase()]
      ?? (evmTokenBalances.length > 0 ? erc20QuoteBalance : isNativeQuote ? walletBal : 0);
  const exactBaseEntry = evmTokenBalances.find(t => t.symbol.toUpperCase() === base.toUpperCase());
  const exactQuoteEntry = evmTokenBalances.find(t => t.symbol.toUpperCase() === quote.toUpperCase());
  const exactBaseBalanceRaw = BigInt(exactBaseEntry?.rawAmount ?? "0");
  const exactQuoteBalanceRaw = BigInt(exactQuoteEntry?.rawAmount ?? "0");

  // Orah Wallet users use the API ledger balance.
  // External wallets are on-chain-first: availability comes from wallet balances,
  // then open-order locks are subtracted client-side for accurate remaining size.
  const internalBaseBalance  = apiBalances[base]  ?? 0;
  const internalQuoteBalance = apiBalances[quote] ?? 0;
  // For OrahWallet (non-EVM) users: use the internal exchange ledger as the primary
  // source, but merge in the on-chain native balance so BSV shows correctly even
  // when no funds have been deposited to the internal ledger yet.
  const grossSellBalance = walletOrderbookViewOnly
    ? 0
    : usesApiBalance
      ? internalBaseBalance
      : walletBaseBalance;
  const grossBuyBalance  = walletOrderbookViewOnly
    ? 0
    : usesApiBalance
      ? internalQuoteBalance
      : walletQuoteBalance;
  // Self-custody EVM (Orah Wallet on EVM, or external wallet): open orders are
  // signed intents — funds remain on-chain in the wallet until fill. We DO NOT
  // subtract UI-side locks from displayed balance because nothing is actually
  // locked on-chain. (For internal-ledger mode, gross already excludes locks.)
  const sellBalance = grossSellBalance;
  const buyBalance  = grossBuyBalance;

  const available    = side === "sell" ? sellBalance : buyBalance;
  const availableSym = side === "sell" ? base        : quote;
  const walletAvailable = side === "sell" ? walletBaseBalance : walletQuoteBalance;
  const walletAvailableOnBnbChain =
    availableSym.toUpperCase() === "BNB" && needsBnbChainBalance && walletAvailable > 0;
  const walletAvailableOnEthereum =
    availableSym.toUpperCase() === "A8" && needsA8EthereumBalance && walletAvailable > 0;
  const walletAvailableLoading = linkedWalletBalancesLoading ||
    (isEvm && evmBalancesLoading) || bnbChainBalancePending || a8EthereumBalancePending;
  const exactOrderPriceText = walletOrderbookAvailable
    ? (() => {
        try { return normalizeOrderPrice(price || String(lastPrice), side); }
        catch { return ""; }
      })()
    : "";
  const exactOrderPriceRaw = exactOrderPriceText
    ? decimalToUnits(exactOrderPriceText, 18, "reject")
    : 0n;
  const exactSellAmountRaw = side === "sell" && amount
    ? (() => { try { return decimalToUnits(amount, 18, "reject"); } catch { return 0n; } })()
    : 0n;
  const walletMax = useOrderbookMax({
    enabled: walletOrderbookAvailable && showOrderForm,
    address, chainId: walletChainId, escrowAddress: evmOrderbookConfig?.address,
    side, base, quote, price: exactOrderPriceText, priceRaw: exactOrderPriceRaw,
    baseRaw: exactBaseBalanceRaw, quoteRaw: exactQuoteBalanceRaw,
    sellQuantityRaw: exactSellAmountRaw,
    feeBps: evmOrderbookConfig?.feeBps,
  });
  const exactMaxBaseRaw = walletMax.maxBaseRaw;
  const formatBalance = (value: number) => value > 0
    ? value.toLocaleString("en-US", { maximumFractionDigits: 8, useGrouping: false })
    : "0.0000";
  // Quick-fill values must never round above the actual wallet balance.
  const formatAmountInput = (value: number) => {
    if (!Number.isFinite(value) || value <= 0) return "";
    // Preserve low-decimal token amounts while flooring to avoid requesting
    // even a fraction more than the verified spendable balance.
    const floored = Math.floor(value * 1e18) / 1e18;
    return floored > 0 ? floored.toFixed(18).replace(/\.?0+$/, "") : "";
  };
  const fundingAsset = (side === "sell" ? base : quote).toUpperCase();
  const coinWalletHref = `/portfolio/${encodeURIComponent(fundingAsset)}`;

  const maxBuyNum = effectivePrice > 0 ? (buyBalance / effectivePrice) : 0;
  const maxBuy  = formatBalance(maxBuyNum);
  const maxSell = formatBalance(sellBalance);

  // Click available → fill max amount, fee-adjusted so the order never exceeds balance.
  // BUY : fee is charged on the quote spend, so max base = balance / (price × (1 + fee))
  // SELL: fee is deducted from the quote received, so max base = full base balance (no adjustment)
  const handleFillMax = () => {
    if (!address || externalWalletOrderbookUnavailable) return;
    if (walletOrderbookAvailable) {
      setAmount(exactMaxBaseRaw > 0n ? unitsToDecimal(exactMaxBaseRaw, 18) : "");
      return;
    }
    if (available <= 0) return;
    if (side === "buy") {
      if (effectivePrice <= 0) return;
      if (FEE_RATE === null) return;
      const maxQty = buyBalance / (effectivePrice * (1 + FEE_RATE));
      setAmount(formatAmountInput(maxQty));
    } else {
      setAmount(formatAmountInput(sellBalance));
    }
  };
  const handleFillMin = () => {
    if (!address || externalWalletOrderbookUnavailable) return;
    if (walletOrderbookAvailable) {
      const minRaw = decimalToUnits(String(MIN_QUICK_FILL_QTY), 18, "floor");
      const selectedRaw = exactMaxBaseRaw < minRaw ? exactMaxBaseRaw : minRaw;
      setAmount(selectedRaw > 0n ? unitsToDecimal(selectedRaw, 18) : "");
      return;
    }
    if (available <= 0) return;
    if (side === "buy") {
      if (effectivePrice <= 0) return;
      if (FEE_RATE === null) return;
      const maxQty = buyBalance / (effectivePrice * (1 + FEE_RATE));
      const minQty = Math.min(maxQty, MIN_QUICK_FILL_QTY);
      setAmount(formatAmountInput(minQty));
    } else {
      const minQty = Math.min(sellBalance, MIN_QUICK_FILL_QTY);
      setAmount(formatAmountInput(minQty));
    }
  };

  function stepPrice(delta: number) {
    if (walletOrderbookAvailable && price) {
      try {
        setPrice(stepOrderPrice(price, delta < 0 ? -1 : 1, side));
        return;
      } catch { /* preserve legacy control for malformed unsubmitted input */ }
    }
    const cur = parseFloat(price || String(lastPrice)) || lastPrice;
    const ref = lastPrice > 0 ? lastPrice : Math.abs(cur) || 1;
    // Step = 0.1% of the price magnitude (handles sub-satoshi like 1e-11)
    const mag   = Math.pow(10, Math.floor(Math.log10(ref)));
    const step  = mag * 0.001;
    const dps   = Math.max(0, Math.min(18, -Math.floor(Math.log10(step)) + 1));
    setPrice((cur + delta * step).toFixed(dps));
  }
  function stepStopPrice(delta: number) {
    const cur = parseFloat(stopPrice || String(lastPrice)) || lastPrice;
    const ref = lastPrice > 0 ? lastPrice : Math.abs(cur) || 1;
    const mag   = Math.pow(10, Math.floor(Math.log10(ref)));
    const step  = mag * 0.001;
    const dps   = Math.max(0, Math.min(18, -Math.floor(Math.log10(step)) + 1));
    setStopPrice((cur + delta * step).toFixed(dps));
  }
  function stepAmount(delta: number) {
    if (walletOrderbookAvailable) {
      try {
        const current = decimalToUnits(amount || "0", 18, "floor");
        const step = 10n ** 15n;
        const next = delta < 0
          ? (current > step ? current - step : 0n)
          : current + step;
        setAmount(next > 0n ? unitsToDecimal(next, 18) : "");
        return;
      } catch { /* keep the legacy control for malformed input */ }
    }
    const cur = parseFloat(amount || "0");
    const step = 0.001;
    setAmount(Math.max(0, cur + delta * step).toFixed(3));
  }

  async function handlePlaceOrder() {
    if (pairNetwork.blocked) {
      setOrderError({ message: "Complete or retry the Reown pair-network check before trading.", code: "PAIR_NETWORK_UNVERIFIED" });
      return;
    }
    if (!address || !amount || amtNum <= 0) return;
    if (externalWalletOrderbookUnavailable) {
      setOrderError({
        message: `${walletOrderbookFailureMessage} No order was submitted.`,
        code: "WALLET_SETTLEMENT_UNAVAILABLE",
      });
      return;
    }
    if (walletOrderbookAvailable && side === "sell" && !walletMax.sellGasReady) {
      setOrderError({
        message: walletMax.sellGasError ??
          "Checking ETH gas for token approval and escrow deposit. Sell stays disabled.",
        code: "INSUFFICIENT_ETH_GAS",
      });
      return;
    }
    let orderAmountText = amount;
    let orderPriceText = price || String(lastPrice);
    if (walletOrderbookAvailable) {
      try {
        orderAmountText = floorOrderQuantity(amount);
        orderPriceText = normalizeOrderPrice(orderPriceText, side);
        const quantityRaw = decimalToUnits(orderAmountText, 18, "reject");
        const priceRaw = decimalToUnits(orderPriceText, 18, "reject");
        const quoteRequiredRaw = limitBuyQuoteUnits(quantityRaw, priceRaw);
        if (evmBalancesLoading) {
          toast({ title: "Checking wallet balance", description: "Wait for the confirmed Ethereum balance before placing this order." });
          return;
        }
        if (side === "sell" && quantityRaw > exactBaseBalanceRaw) {
          toast({
            title: "Insufficient balance",
            description: `The wallet has ${exactBaseEntry?.amountExact ?? "0"} ${base}; this order needs ${orderAmountText} ${base}.`,
            variant: "destructive",
          });
          return;
        }
        if (side === "buy" && quoteRequiredRaw > exactQuoteBalanceRaw) {
          toast({
            title: "Insufficient balance",
            description: `This limit order needs ${unitsToDecimal(quoteRequiredRaw, 18)} ${quote}; the confirmed wallet balance is ${exactQuoteEntry?.amountExact ?? "0"} ${quote}.`,
            variant: "destructive",
          });
          return;
        }
        if (orderAmountText !== amount) setAmount(orderAmountText);
        if (orderPriceText !== price) setPrice(orderPriceText);
      } catch (error) {
        toast({
          title: "Invalid order precision",
          description: error instanceof Error ? error.message : "Use a valid amount and price.",
          variant: "destructive",
        });
        return;
      }
    }

    // ── ATOMIC SUBMISSION LOCK ────────────────────────────────────────────────
    // isSubmittingRef is a ref (synchronous) — it blocks double-taps that arrive
    // in the same render cycle before isPending propagates.  isSubmitting state
    // mirrors it for button disabled/label rendering.
    if (isSubmittingRef.current) return;

    // ── CONTENT FINGERPRINT DEDUP (2-second window) ───────────────────────────
    // Prevents identical orders fired from multiple code paths (form button +
    // sticky bar button) within the same user interaction.
    const fingerprint = `${symbol}:${side}:${walletOrderbookAvailable ? orderAmountText : amtNum.toFixed(8)}:${Math.floor(Date.now() / 2000)}`;
    if (lastOrderFingerprintRef.current === fingerprint) return;
    lastOrderFingerprintRef.current = fingerprint;

    // ── Lock acquired ─────────────────────────────────────────────────────────
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setSubmissionStage("Preparing order…");

    // ── Stop-limit / stop-market: require a valid stop price before submitting ──
    if ((orderType === "stop-limit" || orderType === "stop-market") && !(parseFloat(stopPrice || "0") > 0)) {
      toast({
        title: "Stop price required",
        description: "Enter a stop price before placing a stop order.",
        variant: "destructive",
      });
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setSubmissionStage("");
      lastOrderFingerprintRef.current = null;
      return;
    }

    if (!walletOrderbookAvailable && side === "buy" && amtNum * effectivePrice * (orderType === "market" ? 1.005 : 1) > buyBalance + 1e-12) {
      toast({ title: "Insufficient trading balance", description: `Not enough available ${quote}. Receive funds into your connected wallet or trading balance.`, variant: "destructive" });
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setSubmissionStage("");
      lastOrderFingerprintRef.current = null;
      return;
    }

    // ── SELL guard: block impossible sell orders before the network round-trip ──
    // Quick-fill values are floored to eight decimals, leaving only a tiny
    // floating-point tolerance rather than accepting a rounded-up amount.
    if (!walletOrderbookAvailable && side === "sell" && amtNum > sellBalance + 1e-9) {
      const readOnlyBalanceNetwork = walletAvailableOnEthereum
        ? " on Ethereum"
        : walletAvailableOnBnbChain
          ? " on BNB Chain"
          : "";
      const insufficientBalanceDescription = usesApiBalance && walletAvailable > 0
        ? `This order can spend only your trading balance (${maxSell} ${base}). Your ${formatBalance(walletAvailable)} ${base}${readOnlyBalanceNetwork} is view-only for this orderbook route.`
        : `Available ${usesApiBalance ? "trading" : "wallet"} balance is ${maxSell} ${base}, but this order asks for ${formatBalance(amtNum)} ${base}. Reduce the amount or choose MAX.`;
      toast({
        title:       "Insufficient balance",
        description: insufficientBalanceDescription,
        variant:     "destructive",
      });
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setSubmissionStage("");
      lastOrderFingerprintRef.current = null;
      return;
    }

    const apiType = (orderType === "stop-limit" || orderType === "stop-market")
      ? "stop"
      : orderType === "post-only"
      ? "limit"
      : orderType === "trailing-stop"
      ? "stop"
      : orderType; // "limit" | "market"
    const usePrice = needsLimitPrice
      ? walletOrderbookAvailable
        ? orderPriceText
        : (parseFloat(price || "0") || lastPrice || undefined)
      : undefined;

    // Trailing stop: derive initial stop price from callback rate % off the current market price
    const trailingStopPrice = orderType === "trailing-stop" && lastPrice > 0
      ? side === "sell"
        ? lastPrice * (1 - (parseFloat(trailingRate || "1") / 100))
        : lastPrice * (1 + (parseFloat(trailingRate || "1") / 100))
      : undefined;

    const useStop  = orderType === "trailing-stop"
      ? trailingStopPrice
      : (orderType === "stop-limit" || orderType === "stop-market")
      ? (parseFloat(stopPrice || "0") || undefined)
      : undefined;

    if (walletOrderbookAvailable && apiType !== "limit") {
      toast({
        title: "Limit orders only",
        description: "Ethereum wallet settlement currently supports limit orders. Switch order type to Limit.",
        variant: "destructive",
      });
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setSubmissionStage("");
      lastOrderFingerprintRef.current = null;
      return;
    }

    let evmSignature: string | undefined;
    let orderNonce:   string | undefined;
    let orderExpiry:  string | undefined;
    if (isSelfCustodyEvm) {
      setSubmissionStage("Waiting for wallet signature…");
      const nonceBytes = new Uint8Array(16);
      crypto.getRandomValues(nonceBytes);
      orderNonce  = Array.from(nonceBytes).map(b => b.toString(16).padStart(2, "0")).join("");
      orderExpiry = String(Math.floor(Date.now() / 1000) + 5 * 60);

      // Canonical message — must mirror buildOrderAuthMessage() in walletAuth.ts
      const orderMsg = buildOrderIntentMessage({
        walletAddress: address!,
        symbol,
        side,
        quantity: walletOrderbookAvailable ? orderAmountText : amtNum.toString(),
        type: apiType,
        price: walletOrderbookAvailable ? orderPriceText : usePrice?.toString() ?? "",
        stopPrice: useStop?.toString() ?? "",
        chainId: walletChainId ? String(walletChainId) : "",
        timeInForce: apiType === "market" ? "IOC" : "GTC",
        nonce: orderNonce, expiry: orderExpiry,
      });

      const signController = new AbortController();
      walletSignAbortRef.current = () => signController.abort();
      try {
        if (isOrahWallet) {
          // Self-custody Orah wallet: sign with the in-app key (PIN/passkey unlock)
          const signingRequest = (async () => {
            const account = await getViemAccountForAddress(address!, {
              title:    "Authorize trade",
              subtitle: `${side.toUpperCase()} ${amtNum} ${base} on ${symbol}`,
            });
            return account.signMessage!({ message: orderMsg });
          })();
          evmSignature = await withWalletRequestTimeout(signingRequest, 60_000, signController.signal);
        } else {
          if (
            provider === "reown" &&
            (!evmConnected ||
              !evmAccountAddress ||
              evmAccountAddress.toLowerCase() !== address!.toLowerCase())
          ) {
            throw new Error("The connected wallet session is out of sync. Reconnect this wallet before signing.");
          }

          // Prefer the selected wallet's raw provider. A stale wagmi connector
          // can leave signMessageAsync pending forever on mobile and prevent the
          // actual wallet from receiving the personal_sign request. For Reown,
          // signWalletMessage resolves the active connector by the checked
          // account address and sends the WalletConnect request on that session.
          const hasInjectedProvider = Boolean((window as any).ethereum?.request);
          const wagmiFallback = provider !== "reown" && !hasInjectedProvider && evmConnected
            ? signMessageAsync
            : undefined;
          evmSignature = await withWalletRequestTimeout(
            signWalletMessage(address!, provider ?? undefined, orderMsg, wagmiFallback, { signal: signController.signal, timeoutMs: 90_000 }),
            90_000,
            signController.signal,
          );
        }
      } catch (signErr: any) {
        const code = signErr?.code;
        const msg: string = signErr?.message ?? "";
        const wasStopped = signErr?.name === "AbortError";
        const isRejection = code === 4001 || code === "ACTION_REJECTED" ||
          msg.toLowerCase().includes("rejected") || msg.toLowerCase().includes("denied") ||
          msg.toLowerCase().includes("user cancelled") || msg.toLowerCase().includes("user canceled");
        toast({
          title: wasStopped ? "Wallet request stopped" : isRejection ? "Wallet signature declined" : "Wallet signing failed",
          description: wasStopped
            ? "No order or escrow transaction was submitted. Dismiss any wallet prompt that remains open before retrying."
            : isRejection
            ? `Tap ${side === "buy" ? "Buy" : "Sell"} again and approve the signing request in your wallet to place the order.`
            : (msg || "Could not sign order. Please reconnect your wallet and try again."),
          variant: "destructive",
        });
        isSubmittingRef.current = false;
        setIsSubmitting(false);
        setSubmissionStage("");
        lastOrderFingerprintRef.current = null;
        return;
      } finally {
        walletSignAbortRef.current = null;
      }
    }

    if (walletOrderbookAvailable) setSubmissionStage("Preparing escrow lock…");
    let orderbookLockTxHash: `0x${string}` | undefined;
    const lastSubmittedOrderbookTx: {
      current: { hash: string; explorerUrl: string; kind: "approval" | "lock" } | null;
    } = { current: null };
    let orderbookExpiresAt: number | undefined;
    if (walletOrderbookAvailable) {
      try {
        const escrowAddress = evmOrderbookConfig?.address;
        if (!escrowAddress || !orderNonce || !usePrice || walletChainId !== 1) {
          throw new Error("Ethereum order escrow configuration or limit price is missing");
        }
        if (isCloudflareOrderbook) {
          await verifyCloudflareOrderbookBeforeLock(`${BASE}/api`, symbol, walletChainId, evmOrderbookConfig!);
        }
        orderbookExpiresAt = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
        const runPilotPreflight = async () => {
          // M03: signed intent must still be valid when funds lock.
          if (!orderExpiry || Number(orderExpiry) <= Math.floor(Date.now() / 1000) + 60) {
            throw new Error("Order signature expired before escrow lock. No funds were locked; sign again.");
          }
          const pilotPreflight = await fetch(`${BASE}/api/orders/spot-pilot-preflight`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ symbol, walletAddress: address, quantity: orderAmountText, price: usePrice, chainId: 1, type: "limit" }),
          });
          const pilotResult = await pilotPreflight.json().catch(() => null);
          if (!pilotPreflight.ok || pilotResult?.ok !== true) throw new Error(pilotResult?.error ?? "Spot pilot preflight failed; no escrow lock was sent.");
        };
        await runPilotPreflight();
        const lock = await lockOrderbookOrder({
          escrowAddress,
          nonce: orderNonce,
          side,
          base,
          quote,
          quantity: orderAmountText,
          price: usePrice,
          expiresAt: orderbookExpiresAt,
          from: address,
          chainId: 1,
          isOrahWallet,
          provider: provider ?? undefined,
          onStage: setSubmissionStage,
          beforeLock: runPilotPreflight,
          // M02: persist the lock hash the moment it is broadcast, before
          // confirmations, so a closed/killed browser cannot orphan it or
          // double-lock on retry.
          onSubmitted: ({ hash, explorerUrl, kind }) => {
            lastSubmittedOrderbookTx.current = { hash, explorerUrl, kind };
            if (kind !== "lock") return;
            try {
              localStorage.setItem(`orahdex:escrow-lock:v1:${address!.toLowerCase()}:${orderNonce}`, JSON.stringify({
                txHash: hash, nonce: orderNonce, escrowAddress, chainId: 1,
                symbol, side, quantity: orderAmountText, price: String(usePrice),
                expiresAt: orderbookExpiresAt, wallet: address, submittedAt: Date.now(),
              }));
            } catch { /* storage unavailable: hash still returned to caller */ }
          },
        });
        orderbookLockTxHash = lock.txHash;
      } catch (lockError: any) {
        const submittedOrderbookTx = lastSubmittedOrderbookTx.current;
        toast({
          title: isReceiptConfirmationUnknown(lockError)
            ? "Confirmation unknown — do not retry yet"
            : submittedOrderbookTx?.kind === "approval"
            ? "Token approval did not confirm"
            : "Order lock did not confirm",
          description: submittedOrderbookTx
            ? `${String(lockError?.message ?? "Ethereum order escrow transaction failed.")} Submitted ${submittedOrderbookTx.kind} transaction ${submittedOrderbookTx.hash}; verify its receipt before retrying: ${submittedOrderbookTx.explorerUrl}`
            : `${String(lockError?.message ?? "Ethereum order escrow transaction failed.")} No transaction hash was returned; check wallet activity before retrying.`,
          variant: "destructive",
        });
        isSubmittingRef.current = false;
        setIsSubmitting(false);
        setSubmissionStage("");
        lastOrderFingerprintRef.current = null;
        return;
      }
    }

    const orderPayload = {
      symbol,
      walletAddress: address,
      side,
      type:      apiType,
      price:     usePrice,
      stopPrice: useStop,
      quantity:  walletOrderbookAvailable ? orderAmountText : amtNum,
      timeInForce: apiType === "market" ? "IOC" : "GTC",
      networkType:    address.startsWith("0x") ? "evm" : "bsv",
      walletSource:   (isOrahWallet && !isEvm) ? "orah" : "external",
      receiveAddress: receiveAddress.trim() || undefined,
      reportedBalance: !usesApiBalance ? (side === "sell" ? grossSellBalance : grossBuyBalance).toString() : undefined,
      evmSignature,
      nonce:  orderNonce,
      expiry: orderExpiry,
      chainId: walletChainId ?? undefined,
      orderbookLockTxHash,
      orderbookExpiresAt,
    } as any;

    try {
      setSubmissionStage("Submitting order…");
      await orderMutation.mutateAsync(orderPayload);
    } catch (submissionError: any) {
      if (orderbookLockTxHash && orderbookExpiresAt && submissionError?.status >= 400 && evmOrderbookConfig?.address) {
        let serverHasOrder = false;
        for (let attempt = 0; attempt < 2 && !serverHasOrder; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
          try {
            const proof = await getWalletReadProof(address, "orders", (message) => signMessageAsync({ message }), undefined, { allowSign: false });
            const response = await fetch(`${BASE}/api/orders?walletAddress=${encodeURIComponent(address)}`, { cache: "no-store", headers: walletReadHeaders(proof) });
            const rows = response.ok ? await response.json() : [];
            serverHasOrder = Array.isArray(rows) && rows.some((order: any) => String(order.nonce) === String(orderNonce));
          } catch { /* leave funds locked if order creation cannot be verified */ }
        }
        if (!serverHasOrder) {
          try {
            const orderKey = orderbookOrderKey({
              nonce: orderNonce!, maker: address,
              escrowAddress: evmOrderbookConfig.address,
            });
            await cancelOrderbookOrder({
              escrowAddress: evmOrderbookConfig.address,
              orderKey,
              from: address,
              chainId: 1,
              isOrahWallet,
              provider: provider ?? undefined,
            });
          } catch (cancelError: any) {
            toast({
              title: "Order was rejected; funds may remain escrowed",
              description: `Keep this wallet connected and retry cancellation. ${String(cancelError?.message ?? "")}`,
              variant: "destructive",
            });
          }
        }
      }
    }
  }

  const pairNetwork = usePairNetworkSync(symbol, { enabled: !isFutures });
  const submitState = { address, amount: amtNum, isSubmitting, externalUnavailable: externalWalletOrderbookUnavailable, pairNetworkBlocked: pairNetwork.blocked, balanceUnavailable: usesApiBalance && apiBalanceUnavailable, side, walletOrderbookAvailable, sellGasReady: walletMax.sellGasReady };
  const canSubmit = canSubmitOrder(submitState);
  const submitReason = submitBlockReason(submitState);
  const [reconnectingPairWallet, setReconnectingPairWallet] = useState(false);
  async function reconnectPairWallet() {
    if (reconnectingPairWallet) return;
    setReconnectingPairWallet(true);
    try {
      const { openReownModal } = await import("@/lib/reown-appkit");
      const opened = await openReownModal("eip155");
      if (!opened) {
        toast({
          title: "Could not open wallet connection",
          description: "Reconnect your EVM wallet, return to this panel, then tap Retry. No transaction was sent.",
          variant: "destructive",
        });
      }
    } catch {
      toast({
        title: "Could not open wallet connection",
        description: "Reconnect your EVM wallet, return to this panel, then tap Retry. No transaction was sent.",
        variant: "destructive",
      });
    } finally {
      setReconnectingPairWallet(false);
    }
  }

  return (
    <div className="flex flex-col bg-background overflow-x-hidden" style={{ height: "100%" }}>
      {/* ── HEADER ── */}
      <div
        className="mobile-trade-header shrink-0 flex items-center px-3 gap-2 backdrop-blur-xl"
      >
        {/* ≡ Three-lines market selector button */}
        <button
          onClick={() => setSelectorOpen(true)}
          className="p-1.5 shrink-0 text-muted-foreground hover:text-foreground transition-colors"
          aria-label="Select market"
        >
          <AlignJustify size={19} />
        </button>

        {/* Pair name — tapping also opens selector */}
        <button
          onClick={() => setSelectorOpen(true)}
          className="flex items-center gap-1.5 flex-1 min-w-0"
        >
          <CoinLogo symbol={base} size={20} />
          <span className="text-base font-bold truncate">
            {base}<span className="text-muted-foreground font-normal text-sm">/{quote}</span>
          </span>
          {isFutures && (
            <span className="shrink-0 text-[9px] font-bold bg-green-500/15 text-green-400 px-1.5 py-0.5 rounded border border-green-500/30">PERP</span>
          )}
        </button>

        {/* Right icons */}
        <div className="flex items-center gap-2.5 text-muted-foreground shrink-0">
          <button type="button" onClick={() => setStarred(s => !s)} aria-pressed={starred} aria-label={starred ? `Remove ${symbol} from favourites` : `Add ${symbol} to favourites`} className="flex h-11 w-11 items-center justify-center">
            <Star size={17} aria-hidden="true" className={starred ? "fill-green-400 text-green-400" : ""} />
          </button>
          <button type="button" onClick={() => setCoinInfoOpen(true)} aria-label={`About ${base}`} className="flex h-11 w-11 items-center justify-center">
            <Info size={17} aria-hidden="true" />
          </button>
          <button type="button" onClick={handleShare} aria-label={`Share ${symbol} trading page`} className="flex h-11 w-11 items-center justify-center">
            <Share2 size={17} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* ── SCROLLABLE BODY ── */}
      <div
        ref={scrollBodyRef}
        className="flex-1 overflow-y-auto pb-20"
        style={{ WebkitOverflowScrolling: "touch", overscrollBehaviorY: "none" }}
      >

        {/* ── PRICE BLOCK ── */}
        <div className="mobile-trade-price px-4 pb-2">
          <div className="flex items-baseline gap-3">
            <span className={cn("text-3xl font-bold tabular-nums", change >= 0 ? "text-green-500" : "text-red-500")}>
              {lastPrice > 0 ? fmt(lastPrice) : "—"}
            </span>
            <span className={cn("text-sm font-semibold", change >= 0 ? "text-green-500" : "text-red-500")}>
              {hasTickerChange ? `${change >= 0 ? "+" : ""}${change.toFixed(2)}%` : "—"}
            </span>
          </div>
          {/* Quote currency + cross rates — spot only */}
          {!isFutures && (
            <div className="flex items-center gap-3 mt-0.5 flex-wrap">
              <p className="text-xs text-muted-foreground">
                {lastPrice <= 0
                  ? "Reference price unavailable"
                  : convertedPrice !== null
                    ? `≈${quoteSym}${fmt(convertedPrice)}`
                    : `≈$${fmt(priceUSD)}`}
              </p>
              {crossBTC > 0 && !isBTCBase && (
                <span className="text-[11px] text-orange-400 tabular-nums font-medium">
                  ₿ {fmt(crossBTC)}
                </span>
              )}
              {crossBSV > 0 && !isBSVBase && (
                <span className="text-[11px] text-yellow-400 tabular-nums font-medium">
                  ⚡ {crossBSV < 0.001 ? crossBSV.toFixed(6) : crossBSV < 1 ? crossBSV.toFixed(4) : crossBSV.toFixed(2)}
                </span>
              )}
            </div>
          )}
          {!isFutures && <ContractAddressBadge baseAsset={base} variant="inline" className="mt-1" />}

          {/* Stats grid */}
          <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 mt-2">
            <div className="flex justify-between text-[11px]">
              <span className="text-muted-foreground">24h High</span>
               <span className="font-medium text-foreground">{high24 > 0 ? fmt(high24) : "—"}</span>
            </div>
            <div className="flex justify-between text-[11px]">
              <span className="text-muted-foreground">24h Low</span>
               <span className="font-medium text-foreground">{low24 > 0 ? fmt(low24) : "—"}</span>
            </div>
            <div className="flex justify-between text-[11px]">
              <span className="text-muted-foreground">Vol({base})</span>
               <span className="font-medium text-foreground">{vol24 > 0 ? fmtVol(vol24) : "—"}</span>
            </div>
            <div className="flex justify-between text-[11px]">
              <span className="text-muted-foreground">Vol({quote})</span>
               <span className="font-medium text-foreground">{volQuote > 0 ? fmtVol(volQuote) : "—"}</span>
            </div>
          </div>
        </div>

        {/* ── CHART ── */}
        <div className="h-[440px] overflow-hidden">
          <Chart
            key={chartSymbol}
            symbol={symbol}
            interval={interval}
            range={chartRange}
            onRangeChange={setChartRange}
            disableAutoInterval={true}
            onIntervalChange={handleIntervalChange}
            hideIntervalBar={true}
            candleControls={
              <div className="flex items-center gap-0 border-b border-border bg-card overflow-x-auto no-scrollbar px-2 py-1.5">
                <ChartTimeControls kind="candles" value={interval} onChange={handleIntervalChange} />
                <div className="w-px h-5 mx-2 bg-border shrink-0" />
                {INDICATORS.map(ind => (
                  <button
                    key={ind}
                    onClick={() => setActiveIndicator(ind === activeIndicator ? null : ind)}
                    className={cn(
                      "shrink-0 px-2.5 py-1 rounded-md text-[12px] font-semibold transition-all mr-0.5",
                      activeIndicator === ind
                        ? "bg-primary/20 text-primary border border-primary/40"
                        : "text-muted-foreground hover:text-foreground hover:bg-white/5"
                    )}
                  >
                    {ind}
                  </button>
                ))}
              </div>
            }
            subIndicator={activeIndicator ? (INDICATOR_TO_SUB[activeIndicator] ?? undefined) : undefined}
            data={candleRows}
            livePrice={chartPrice}
            liveChangePercent={change}
            externalDataOnly={true}
            confirmedTradesOnly={confirmedTradesOnly}
            externalDataLoading={candlesLoading}
            dataSourceLabel={chartDataSourceLabel}
            dataSourceTitle={chartDataSourceTitle}
            livePriceIsConfirmed={ticker?.priceSource === "orahdex-confirmed-fills"}
          />
        </div>

        {/* ── PERFORMANCE ROW — spot only ── */}
        {!isFutures && (() => {
          const hasPerfData = Array.isArray(perfCandles) && perfCandles.length > 0 && lastPrice > 0;
          const PERIOD_DAYS: Record<string, number> = {
            today: 1, "7d": 7, "30d": 30, "90d": 90, "180d": 180, "1y": 365,
          };
          function calcPerfPct(daysAgo: number): number | null {
            if (!hasPerfData) return null;
            if (daysAgo === 1) return change;
            const targetSec = Date.now() / 1000 - daysAgo * 86400;
            let closest = (perfCandles as any[])[0];
            let minDiff  = Math.abs((closest?.time ?? 0) - targetSec);
            for (const c of (perfCandles as any[])) {
              const d = Math.abs((c.time ?? 0) - targetSec);
              if (d < minDiff) { minDiff = d; closest = c; }
            }
            const base = parseFloat(closest?.close ?? closest?.open ?? "0");
            if (!base) return null;
            return ((lastPrice - base) / base) * 100;
          }
          return (
            <div className="flex overflow-x-auto no-scrollbar px-4 py-2 gap-5 border-b border-border">
              <span className="shrink-0 self-center text-[10px] text-muted-foreground">Performance</span>
              {PERIODS.map(({ label, key }) => {
                const pct = calcPerfPct(PERIOD_DAYS[key] ?? 1);
                if (pct === null) {
                  return (
                    <div key={label} className="shrink-0 text-center">
                      <p className="text-[10px] text-muted-foreground">{label}</p>
                      <p className="text-[11px] font-semibold mt-0.5 text-muted-foreground/40">—</p>
                    </div>
                  );
                }
                return (
                  <div key={label} className="shrink-0 text-center">
                    <p className="text-[10px] text-muted-foreground">{label}</p>
                    <p className={cn("text-[11px] font-semibold mt-0.5", pct >= 0 ? "text-green-500" : "text-red-500")}>
                      {pct >= 0 ? "+" : ""}{pct.toFixed(2)}%
                    </p>
                  </div>
                );
              })}
            </div>
          );
        })()}

        {/* ── BOTTOM TABS: ORDER BOOK / MARKET TRADES / MY ORDERS ── */}
        <div className="flex border-b border-border">
          {([
            { key: "orderbook" as BottomTab, label: "Order Book",    Icon: ListOrdered },
            { key: "trades"    as BottomTab, label: "Market Trades", Icon: Clock },
            { key: "orders"    as BottomTab, label: orderPages.hasData ? `My Orders (${orderPages.total})` : "My Orders", Icon: Wallet },
          ]).map(t => (
            <button
              key={t.key}
              onClick={() => setBottomTab(t.key)}
              className={cn(
                "flex-1 py-2.5 text-xs font-semibold transition-colors border-b-2",
                bottomTab === t.key
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground"
              )}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* ── ORDER BOOK — SPLIT FACE-TO-FACE ── */}
        {bottomTab === "orderbook" && (() => {
          const ROWS = 10;
          const makeBookRows = (rows: any[], exactRows: string[][] | undefined, descending: boolean) => {
            const hasExactRows = exactRows?.length === rows.length;
            const normalized = rows.map((row, index) => ({
              ...row,
              priceExact: String(row.priceExact ?? exactRows?.[index]?.[0] ?? row.price ?? row[0]),
              quantityExact: String(row.quantityExact ?? exactRows?.[index]?.[1] ?? row.quantity ?? row[1]),
            }));
            return (hasExactRows
              ? normalized
              : normalized.sort((a, b) => descending
                ? parseFloat(b.priceExact) - parseFloat(a.priceExact)
                : parseFloat(a.priceExact) - parseFloat(b.priceExact)))
              .slice(0, ROWS);
          };
          // Exact API levels are sorted in base units; avoid collapsing nearby
          // 18-decimal prices by re-sorting them through Number.
          const bidRows = makeBookRows(effectiveOrderBook?.bids ?? [], rawOB?.bidsExact, true);
          const askRows = makeBookRows(effectiveOrderBook?.asks ?? [], rawOB?.asksExact, false);
          const allQ = [
            ...bidRows.map((b: any) => parseFloat(b.quantity ?? b[1])),
            ...askRows.map((a: any) => parseFloat(a.quantity ?? a[1])),
          ];
          const maxQ = Math.max(...allQ, 1);

          return (
            <div className="pb-2">
              {/* Headers */}
              <div className="flex text-[9px] uppercase tracking-wider text-muted-foreground font-semibold px-3 py-1.5 border-b border-border/40">
                <div className="flex-1 flex justify-between">
                  <span>Amount</span>
                  <span className="text-green-500">Bid</span>
                </div>
                <div className="w-px bg-border mx-2" />
                <div className="flex-1 flex justify-between">
                  <span className="text-red-400">Ask</span>
                  <span>Amount</span>
                </div>
              </div>

              {/* Rows — bid on left, ask on right, same row index */}
              {Array.from({ length: ROWS }).map((_, i) => {
                const bid = bidRows[i];
                const ask = askRows[i];
                const bPText = bid ? String(bid.priceExact ?? bid.price ?? bid[0]) : "";
                const bQText = bid ? String(bid.quantityExact ?? bid.quantity ?? bid[1]) : "";
                const aPText = ask ? String(ask.priceExact ?? ask.price ?? ask[0]) : "";
                const aQText = ask ? String(ask.quantityExact ?? ask.quantity ?? ask[1]) : "";
                const bP = bid ? parseFloat(bPText) : null;
                const bQ = bid ? parseFloat(bQText) : null;
                const aP = ask ? parseFloat(aPText) : null;
                const aQ = ask ? parseFloat(aQText) : null;
                const bidPct = bQ != null ? (bQ / maxQ) * 100 : 0;
                const askPct = aQ != null ? (aQ / maxQ) * 100 : 0;
                // Direct take-liquidity: prefill the cumulative amount
                // through the tapped level, summed exactly (no float dust).
                const bidCumText = bid
                  ? cumulativeOrderQuantity(bidRows.map((r: any) => String(r.quantityExact ?? r.quantity ?? r[1])), i)
                  : "";
                const askCumText = ask
                  ? cumulativeOrderQuantity(askRows.map((r: any) => String(r.quantityExact ?? r.quantity ?? r[1])), i)
                  : "";
                const bidCum = bidRows.slice(0, i + 1).reduce((sum: number, r: any) => sum + parseFloat(r.quantityExact ?? r.quantity ?? r[1]), 0);
                const askCum = askRows.slice(0, i + 1).reduce((sum: number, r: any) => sum + parseFloat(r.quantityExact ?? r.quantity ?? r[1]), 0);

                return (
                  <div key={i} className="flex items-center text-[11px] h-[22px]">
                    {/* BID row — tap to sell into the bid (direct sell) */}
                    <button
                      disabled={!bid}
                      aria-label={bid ? "Tap bid to sell" : undefined}
                      className="flex-1 relative flex items-center px-3 h-full overflow-hidden text-left active:bg-red-500/10 transition-colors"
                      onClick={() => {
                        if (bP == null) return;
                        const tapSide = orderbookTapSide("bid");
                        setPrice(walletOrderbookAvailable ? normalizeOrderPrice(bPText, tapSide) : String(bP));
                        if (bQ != null) setAmount(walletOrderbookAvailable ? bidCumText : bidCum.toFixed(3));
                        setSide(tapSide);
                        setOrderType("limit");
                        setOrderError(null);
                        revealOrderForm();
                      }}
                    >
                      <div
                        className="absolute inset-y-0 right-0 bg-green-500/12"
                        style={{ width: `${bidPct}%` }}
                      />
                      {bP != null ? (
                        <>
                          <span className="relative z-10 text-muted-foreground/60 flex-1 tabular-nums text-[10.5px]">
                            {bid?.quantityExact ?? bQ!.toFixed(3)}
                          </span>
                          <span className="relative z-10 text-green-400 font-semibold tabular-nums">
                            {bid?.priceExact ?? fmt(bP)}
                          </span>
                        </>
                      ) : <span className="flex-1" />}
                    </button>

                    {/* Center vertical divider */}
                    <div className="w-px self-stretch bg-border/60 shrink-0" />

                    {/* ASK row — tap to buy from the ask (direct buy) */}
                    <button
                      disabled={!ask}
                      aria-label={ask ? "Tap ask to buy" : undefined}
                      className="flex-1 relative flex items-center px-3 h-full overflow-hidden text-left active:bg-green-500/10 transition-colors"
                      onClick={() => {
                        if (aP == null) return;
                        const tapSide = orderbookTapSide("ask");
                        setPrice(walletOrderbookAvailable ? normalizeOrderPrice(aPText, tapSide) : String(aP));
                        if (aQ != null) setAmount(walletOrderbookAvailable ? askCumText : askCum.toFixed(3));
                        setSide(tapSide);
                        setOrderType("limit");
                        setOrderError(null);
                        revealOrderForm();
                      }}
                    >
                      <div
                        className="absolute inset-y-0 left-0 bg-red-500/12"
                        style={{ width: `${askPct}%` }}
                      />
                      {aP != null ? (
                        <>
                          <span className="relative z-10 text-red-400 font-semibold tabular-nums">
                            {ask?.priceExact ?? fmt(aP)}
                          </span>
                          <span className="relative z-10 text-muted-foreground/60 flex-1 text-right tabular-nums text-[10.5px]">
                            {ask?.quantityExact ?? aQ!.toFixed(3)}
                          </span>
                        </>
                      ) : <span className="flex-1" />}
                    </button>
                  </div>
                );
              })}

              {/* Mid price bar */}
              <div className="flex items-center justify-center gap-2 py-2 border-y border-border/50 mx-0 my-0.5 bg-secondary/30 flex-wrap">
                <span className={cn(
                  "text-sm font-bold tabular-nums",
                  hasTickerChange && change >= 0 ? "text-green-400" : "text-red-400"
                )}>
                  {lastPrice > 0 ? `${hasTickerChange ? (change >= 0 ? "▲" : "▼") : ""} ${fmt(lastPrice)}` : "—"}
                </span>
                <span className="text-[11px] text-muted-foreground">≈</span>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {lastPrice > 0 ? (convertedPrice !== null ? `${quoteSym}${fmt(convertedPrice)}` : `$${fmt(priceUSD)}`) : "—"}
                </span>
                {!isBTCBase && crossBTC > 0 && (
                  <span className="text-[10px] text-orange-400 tabular-nums font-medium">
                    ₿{fmt(crossBTC)}
                  </span>
                )}
                {!isBSVBase && crossBSV > 0 && (
                  <span className="text-[10px] text-yellow-400 tabular-nums font-medium">
                    ⚡{crossBSV < 0.001 ? crossBSV.toFixed(6) : crossBSV < 1 ? crossBSV.toFixed(4) : crossBSV.toFixed(2)}
                  </span>
                )}
                <span className={cn(
                  "text-[10px] font-semibold px-1.5 py-0.5 rounded",
                  !hasTickerChange ? "text-muted-foreground" : change >= 0 ? "bg-green-500/15 text-green-400" : "bg-red-500/15 text-red-400"
                )}>
                  {hasTickerChange ? `${change >= 0 ? "+" : ""}${change.toFixed(2)}%` : "—"}
                </span>
              </div>
            </div>
          );
        })()}

        {/* ── MARKET TRADES — POLONIEX STYLE ── */}
        {bottomTab === "trades" && (
          <div className="pt-1 pb-2">
            {/* Column headers */}
            <div className="flex text-[9px] uppercase tracking-wider text-muted-foreground font-semibold px-4 py-1.5 border-b border-border/50">
              <span className="flex-1">Price ({quote})</span>
              <span className="w-24 text-right">Amount ({base})</span>
              <span className="w-20 text-right">Time</span>
            </div>
            {((recentTrades as any[]) ?? []).slice(0, 25).map((t: any, i: number) => {
              const isBuy = t.side === "buy";
              return (
                <div key={i} className="flex items-center px-4 py-[4px]">
                  <span className={cn(
                    "flex-1 text-[12px] font-semibold tabular-nums",
                    isBuy ? "text-green-400" : "text-red-400"
                  )}>
                    {fmt(parseFloat(t.price))}
                  </span>
                  <span className="w-24 text-right text-[11px] text-muted-foreground tabular-nums">
                    {formatExactOrderAmount(t.quantity)}
                  </span>
                  <span className="w-20 text-right text-[10px] text-muted-foreground/60">
                    {new Date(t.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* ── MY ORDERS ── */}
        {bottomTab === "orders" && (
          <div className="pb-2">
            <WalletOrdersSummary data={orderPages} symbol={symbol} />
            <ExecutionHistoryButtons walletAddress={address} onOpen={setTrackedExecution} />
            {!address ? (
              <div className="flex flex-col items-center justify-center py-10 gap-3 px-6 text-center">
                <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center">
                  <Wallet size={22} className="text-primary" />
                </div>
                <p className="text-sm font-semibold text-foreground">Connect to view orders</p>
                <p className="text-xs text-muted-foreground">Connect your wallet to see open and filled orders.</p>
                <button
                  onClick={() => openWallet()}
                  className="mt-1 px-5 py-2.5 rounded-xl bg-gradient-to-r from-red-500 to-primary text-white text-sm font-bold active:opacity-80"
                >
                  Connect Wallet
                </button>
              </div>
            ) : (orderPages.isPending || orderPages.isError || orderPages.needsAuthorization) && myOrders.length === 0 ? null : openOrders.length === 0 && historyOrders.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-10 gap-2 text-muted-foreground">
                <ListOrdered size={28} className="opacity-30" />
                <p className="text-sm">No orders across any pair yet</p>
              </div>
            ) : ([
              { label: `${symbol} · Selected pair`, rows: myOrders.filter(o => o.symbol === symbol) },
              { label: "Other pairs", rows: myOrders.filter(o => o.symbol !== symbol) },
            ].filter(group => group.rows.length > 0).map(group => {
              const openOrders = group.rows.filter(isActiveOrder);
              const historyOrders = group.rows.filter(o => !isActiveOrder(o));
              return <section key={group.label} className="border-b border-border">
                <h3 className="px-4 pt-3 text-xs font-semibold text-primary">{group.label} · {group.rows.length} shown</h3>
                {/* Open Orders section */}
                {openOrders.length > 0 && (
                  <>
                    <div className="px-4 pt-3 pb-1 flex items-center justify-between">
                      <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">Open Orders ({openOrders.length})</span>
                      <button
                        onClick={() => {
                          void (async () => {
                            for (const order of openOrders) {
                              if (!["open", "partial"].includes(order.status)) continue;
                              const walletAddress = getOrderWalletAddress(order);
                              if (!walletAddress) break;
                              try {
                                await cancelMutation.mutateAsync({ orderId: String(order.id), walletAddress, fundingRef: order.fundingRef });
                              } catch { break; }
                            }
                          })();
                        }}
                        disabled={cancelMutation.isPending || !!syncingCancellationId}
                        className="text-[10px] font-semibold text-red-400 hover:text-red-300"
                      >
                        Cancel shown
                      </button>
                    </div>
                    <div className="border-b border-border/50" />
                    {openOrders.map((o: any) => (
                      <div key={o.id} className="flex items-center px-4 py-3 border-b border-border/20 gap-2">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 mb-0.5">
                            <span className={cn("text-[10px] font-bold uppercase", o.side === "buy" ? "text-green-400" : "text-red-400")}>
                              {o.side}
                            </span>
                            <span className="text-xs text-foreground font-semibold">{o.symbol}</span>
                            <span className="text-[9px] text-muted-foreground bg-secondary px-1.5 py-0.5 rounded">{o.type ?? "limit"}</span>
                            {["processing", "settlement_pending"].includes(o.status) && (
                              <span className="text-[9px] text-amber-300 bg-amber-500/10 px-1.5 py-0.5 rounded">Settlement pending</span>
                            )}
                          </div>
                          <div className="flex items-center gap-3 text-[11px] text-muted-foreground flex-wrap">
                            <span>Price: <span className="text-foreground font-mono">{o.price ? fmt(Number(o.price)) : "—"}</span></span>
                            <span>Qty: <span className="text-foreground font-mono">{formatExactOrderAmount(o.quantity)}</span></span>
                            {isPositiveOrderAmount(o.filledQuantity) && (
                              <span>Filled: <span className="text-primary font-mono">{formatExactOrderAmount(o.filledQuantity)}</span></span>
                            )}
                            {isPositiveOrderAmount(o.filledQuantity) && isPositiveOrderAmount(o.remainingQuantity) && (
                              <span>Remaining: <span className="text-emerald-300 font-mono">{formatExactOrderAmount(o.remainingQuantity)}</span></span>
                            )}
                            {o.stopPrice && (
                              <span>Stop: <span className="text-amber-400 font-mono">{fmt(Number(o.stopPrice))}</span></span>
                            )}
                            {o.trailingRate && (
                              <span>Trail: <span className="text-amber-400 font-mono">{(Number(o.trailingRate) * 100).toFixed(2)}%</span></span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-col items-end gap-2">
                        <SettlementPendingNotice order={o} />
                        <OrderRetryButton order={o} />
                        <button
                          onClick={() => handleCancelOrder(o)}
                          disabled={cancelMutation.isPending || !!syncingCancellationId || isPendingEvmOrder(o) || !["open", "partial"].includes(o.status)}
                          className="shrink-0 px-3 py-1.5 rounded-lg border border-red-500/40 text-red-400 text-[11px] font-bold active:bg-red-500/10 disabled:opacity-40 transition-all"
                        >
                          {cancellingId === String(o.id) ? "…" : hasPendingEvmOrderbookCancellation(String(o.id), getOrderWalletAddress(o)) ? "Retry sync" : "Cancel"}
                        </button>
                        <button
                          type="button"
                          data-testid={`button-track-mobile-order-${String(o.id)}`}
                          onClick={() => setTrackedExecution({
                            subjectType: "order",
                            id: String(o.id),
                            walletAddress: getOrderWalletAddress(o) || "",
                          })}
                          className="text-[10px] font-semibold text-emerald-400 underline"
                        >
                          Track execution
                        </button>
                        {String(o.fundingRef ?? "").startsWith("evm-order:1:") && (
                          <button
                            onClick={() => void syncCompletedCancellation(o)}
                            disabled={cancelMutation.isPending || !!syncingCancellationId}
                            className="text-[10px] text-primary underline disabled:opacity-40"
                          >
                            {syncingCancellationId === String(o.id) ? "Syncing…" : "Already cancelled? Sync"}
                          </button>
                        )}
                        </div>
                      </div>
                    ))}
                  </>
                )}

                {/* History section */}
                {historyOrders.length > 0 && (
                  <>
                    <div className="px-4 pt-3 pb-1">
                      <span className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">History ({historyOrders.length})</span>
                    </div>
                    <div className="border-b border-border/50" />
                    <div className="flex text-[9px] uppercase tracking-wider text-muted-foreground font-semibold px-4 py-1.5 border-b border-border/30">
                      <span className="flex-1">Pair</span>
                      <span className="w-16 text-right">Price</span>
                      <span className="w-14 text-right">Qty</span>
                      <span className="w-16 text-right">Status</span>
                    </div>
                    {historyOrders.map((o: any) => (
                      <div key={o.id} className="px-4 py-2 border-b border-border/20">
                        <div className="flex items-center">
                          <div className="flex-1 min-w-0 flex items-center gap-1">
                            <span className={cn("text-[10px] font-bold uppercase", o.side === "buy" ? "text-green-400" : "text-red-400")}>{o.side}</span>
                            <span className="text-[11px] text-foreground font-medium truncate">{o.symbol}</span>
                            {o.type && o.type !== "limit" && (
                              <span className="text-[9px] bg-secondary text-muted-foreground px-1 py-0.5 rounded shrink-0">{o.type}</span>
                            )}
                          </div>
                          <span className="w-16 text-right text-[11px] font-mono text-foreground">{o.price ? fmt(Number(o.price)) : "mkt"}</span>
                          <div className="w-14 text-right">
                            <span className="text-[11px] font-mono text-muted-foreground">{formatExactOrderAmount(o.filledQuantity ?? o.quantity)}</span>
                            {isPositiveOrderAmount(o.filledQuantity) &&
                              isPositiveOrderAmount(subtractExactOrderAmounts(o.quantity, o.filledQuantity)) && (
                              <span className="block text-[9px] text-muted-foreground/50">/{formatExactOrderAmount(o.quantity)}</span>
                            )}
                          </div>
                          {String(o.txid ?? "").startsWith("htlc-pending-") ? (
                            <span className="w-16 text-right text-[10px] font-semibold text-amber-400 flex items-center justify-end gap-0.5">
                              <Clock size={9} className="shrink-0" />
                              Settling
                            </span>
                          ) : (
                            <span className={cn(
                              "w-16 text-right text-[10px] font-semibold",
                              o.status === "filled" ? "text-primary" : "text-muted-foreground/60"
                            )}>
                              {o.status === "recovery_quarantined" ? "Quarantined" : o.status.charAt(0).toUpperCase() + o.status.slice(1)}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
                          <span className="font-mono">#{String(o.id).slice(0, 10)}</span>
                          <span>{formatDateTime(o.updatedAt ?? o.createdAt)}</span>
                          {(() => {
                            const fee = Number(o.fee ?? 0);
                            if (fee > 0) return <span>Fee: {fee < 0.00001 ? fee.toExponential(2) : fee.toFixed(6)} {quote}</span>;
                            return null;
                          })()}
                          {o.stopPrice && (
                            <span>Stop: <span className="text-amber-400 font-mono">{fmt(Number(o.stopPrice))}</span></span>
                          )}
                          {getOrderExplorerUrl(o) && (
                            <a
                              href={getOrderExplorerUrl(o)!}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-primary font-mono"
                            >
                              {String(o.txid).slice(0, 12)}… <Link2 size={10} />
                            </a>
                          )}
                        </div>
                        {isRecoveryQuarantined(o) && (
                          <div className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5">
                            <p className="text-[10px] font-semibold text-amber-300">Recovered escrow order — quarantined</p>
                            <p className="mt-0.5 text-[10px] text-muted-foreground">Funds are locked in Ethereum escrow. Activate to open it in the book (one sign prompt), or cancel for a full refund to your wallet (one wallet transaction).</p>
                            <div className="mt-2 flex gap-2">
                              <button
                                type="button"
                                onClick={() => void handleActivateRecoveredOrder(o)}
                                disabled={!!activatingId || cancelMutation.isPending || !!syncingCancellationId}
                                className="rounded-lg border border-emerald-500/50 px-3 py-1.5 text-[11px] font-bold text-emerald-300 disabled:opacity-40"
                              >
                                {activatingId === String(o.id) ? "Activating…" : "Activate"}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleCancelOrder(o)}
                                disabled={!!activatingId || cancelMutation.isPending || !!syncingCancellationId}
                                className="rounded-lg border border-red-500/40 px-3 py-1.5 text-[11px] font-bold text-red-400 disabled:opacity-40"
                              >
                                {cancellingId === String(o.id) ? "Cancelling…" : "Cancel / refund"}
                              </button>
                            </div>
                          </div>
                        )}
                        {o.status === "cancelled" &&
                          !o.txid &&
                          String(o.fundingRef ?? "").startsWith("evm-order:1:") && (
                            <button
                              type="button"
                              onClick={() => handleCancelOrder(o)}
                              disabled={cancelMutation.isPending || !!syncingCancellationId}
                              className="mt-2 rounded-lg border border-amber-500/40 px-2.5 py-1.5 text-[10px] font-semibold text-amber-300 disabled:opacity-40"
                            >
                              {cancellingId === String(o.id) ? "Checking Ethereum…" : "Check escrow and refund"}
                            </button>
                          )}
                        <button
                          type="button"
                          data-testid={`button-track-mobile-history-${String(o.id)}`}
                          onClick={() => setTrackedExecution({
                            subjectType: "order",
                            id: String(o.id),
                            walletAddress: getOrderWalletAddress(o) || "",
                          })}
                          className="mt-2 text-[10px] font-semibold text-emerald-400 underline"
                        >
                          View execution evidence
                        </button>
                      </div>
                    ))}
                  </>
                )}
              </section>;
            }))}

            {/* Recover stuck on-chain HTLC funds — only for EVM wallets */}
            {isSelfCustodyEvm && address && (
              <div className="px-3 pb-3 space-y-2">
                <div className="rounded-xl border border-border bg-card/60 p-3">
                  <div className="text-xs font-semibold">Missing an Ethereum order?</div>
                  <p className="mt-1 text-[10px] text-muted-foreground">
                    Discover missing escrow orders using a signed authorization. Recovered orders are quarantined, not activated; no wallet transaction is sent.
                  </p>
                  <button
                    type="button"
                    onClick={handleRecoverEvmOrders}
                    disabled={recoveringEvmOrders}
                    className="mt-2 w-full rounded-lg border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-semibold text-primary disabled:opacity-50"
                  >
                    {recoveringEvmOrders ? "Scanning Ethereum…" : "Rescan Ethereum escrow"}
                  </button>
                </div>
                {/* H1: no chain default — recovery requires the wallet's actual chain. */}
                <HtlcLockRecovery chainId={walletChainId ?? undefined} />
              </div>
            )}
          </div>
        )}

        {/* ── ORDER FORM (mobile bottom sheet) ── */}
        {showOrderForm && createPortal(
          <div
            data-testid="order-form-overlay"
            className="fixed inset-0 z-[120] flex items-end bg-black/65 animate-in fade-in-0 duration-150"
          >
            <button
              type="button"
              data-testid="close-order-form-backdrop"
              aria-label="Close order form"
              disabled={isSubmitting}
              onClick={closeOrderForm}
              className="absolute inset-0 h-full w-full cursor-default disabled:cursor-not-allowed"
            />
            <section
              ref={orderFormSheetRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label={`${side === "sell" ? "Sell" : "Buy"} ${base} order`}
              data-testid="order-form-sheet"
              className="relative z-10 flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-3xl border border-border bg-background shadow-2xl animate-in slide-in-from-bottom duration-250"
            >
              <div className="shrink-0 border-b border-border px-4 pb-3 pt-2">
                <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-muted-foreground/40" />
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className={cn("text-sm font-bold", side === "sell" ? "text-red-400" : "text-green-400")}>
                      {side === "sell" ? "Sell" : "Buy"} {base}
                    </p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {symbol} · {ORDER_TYPE_LABELS[orderType]}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="close-order-form"
                    aria-label="Close order form"
                    disabled={isSubmitting}
                    onClick={closeOrderForm}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:bg-secondary disabled:opacity-40"
                  >
                    <X size={18} />
                  </button>
                </div>
              </div>
              <div
                ref={orderFormRef}
                className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-3 pt-3 space-y-2.5"
                style={{
                  WebkitOverflowScrolling: "touch",
                  paddingBottom: "max(env(safe-area-inset-bottom, 0px), 16px)",
                }}
              >

            {/* ── ORDER FORM ── */}
            {(<>

            {/* Non-custodial mode disclosure */}
            {isSelfCustodyEvm && (
              <div className="flex items-center gap-2 px-2.5 py-2 rounded-xl text-[11px] bg-primary/8 border border-primary/20">
                <ShieldCheck size={12} className="text-primary shrink-0" />
                <span className="text-primary/80 font-medium">
                  {walletOrderbookAvailable
                    ? "Ethereum limit orders lock wallet funds until filled or canceled. Without a matching customer order, yours may remain open."
                    : walletOrderbookFailureMessage}
                </span>
              </div>
            )}
            {walletOrderbookNetworkPending && (
              <div data-testid="status-ethereum-wallet-network-pending" className="rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[10px] text-amber-300" role="status">
                Connect and verify your wallet on Ethereum Mainnet (chain ID 1). New wallet-funded orders stay disabled until the wallet network is confirmed.
              </div>
            )}
            {walletOrderbookWrongChain && (
              <div data-testid="status-ethereum-wallet-wrong-chain" className="rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[10px] text-amber-300" role="status">
                Switch wallet to Ethereum Mainnet (chain ID 1) to use this wallet-escrow market. OrahDEX will not switch your network.
              </div>
            )}
            {pairNetwork.visible && pairNetwork.blocked && (
              <div
                data-testid="status-pair-network"
                className="flex items-start justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[10px] text-amber-300"
                role="status"
              >
                <span>{pairNetwork.message}</span>
                <div className="flex shrink-0 items-center gap-2">
                  {(pairNetwork.stage === "error" || pairNetwork.stage === "disconnected") && (
                    <button
                      type="button"
                      data-testid="button-reconnect-pair-wallet"
                      onClick={() => void reconnectPairWallet()}
                      disabled={reconnectingPairWallet}
                      className="underline underline-offset-2 disabled:opacity-50"
                    >
                      {reconnectingPairWallet ? "Opening…" : "Reconnect"}
                    </button>
                  )}
                  {pairNetwork.stage !== "checking" && pairNetwork.stage !== "deferred" && (
                    <button
                      type="button"
                      data-testid="button-retry-pair-network"
                      onClick={pairNetwork.retry}
                      className="underline underline-offset-2"
                    >
                      Retry
                    </button>
                  )}
                </div>
              </div>
            )}
            {walletOrderbookReadinessPending && (
              <div data-testid="status-ethereum-wallet-readiness-pending" className="rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[10px] text-amber-300" role="status">
                Checking Ethereum escrow readiness. Min/Max, percentage fills, and Buy/Sell stay disabled until every check passes.
              </div>
            )}
            <TradingRouteReadiness
              apiBase={`${BASE}/api`}
              symbol={symbol}
              walletAddress={address}
              walletNetwork={network}
              walletChainId={isEvm ? walletChainId : null}
              compact
            />

            {/* Order type dropdown row */}
            <div className="flex items-center gap-2">
              <button type="button" aria-label={`About ${ORDER_TYPE_LABELS[orderType]} orders`} className="flex h-11 w-11 rounded-full border border-border items-center justify-center text-muted-foreground shrink-0">
                <Info size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={orderTypeOpen}
                aria-label={`Order type: ${ORDER_TYPE_LABELS[orderType]}. Change order type`}
                onClick={() => setOrderTypeOpen(true)}
                className="flex-1 h-9 bg-card border border-border rounded-xl px-3 flex items-center justify-between text-sm font-semibold text-foreground"
              >
                <span>{ORDER_TYPE_LABELS[orderType]}</span>
                <ChevronDown size={14} className="text-muted-foreground" />
              </button>
            </div>

            {/* Stop Price — for stop-limit & stop-market */}
            {(orderType === "stop-limit" || orderType === "stop-market") && (
              <div>
              <label htmlFor="mobile-stop-price" className="mb-1 block px-1 text-[11px] font-semibold text-muted-foreground">Stop price ({quote})</label>
              <div className="flex items-center gap-1.5 h-11 bg-card border border-border rounded-xl overflow-hidden">
                <button type="button" aria-label="Decrease stop price" onClick={() => stepStopPrice(-1)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-r border-border shrink-0 active:bg-border/40">
                  <Minus size={14} aria-hidden="true" />
                </button>
                <div className="flex-1 flex items-center px-1">
                  <input
                    id="mobile-stop-price"
                    className="flex-1 bg-transparent text-base text-center outline-none tabular-nums"
                    placeholder={`Stop (${quote})`}
                    value={stopPrice}
                    onChange={e => setStopPrice(e.target.value)}
                    inputMode="decimal"
                  />
                </div>
                <button type="button" aria-label="Increase stop price" onClick={() => stepStopPrice(1)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-l border-border shrink-0 active:bg-border/40">
                  <Plus size={14} aria-hidden="true" />
                </button>
              </div>
              </div>
            )}

            {/* Trailing rate — for trailing-stop */}
            {orderType === "trailing-stop" && (
              <div>
              <label htmlFor="mobile-trailing-rate" className="mb-1 block px-1 text-[11px] font-semibold text-muted-foreground">Callback rate (%)</label>
              <div className="flex items-center gap-1.5 h-11 bg-card border border-border rounded-xl overflow-hidden">
                <button type="button" aria-label="Decrease callback rate" onClick={() => setTrailingRate(r => String(Math.max(0, parseFloat(r||"0") - 0.1).toFixed(1)) as string)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-r border-border shrink-0 active:bg-border/40">
                  <Minus size={14} />
                </button>
                <div className="flex-1 flex items-center px-1">
                  <input
                    id="mobile-trailing-rate"
                    className="flex-1 bg-transparent text-base text-center outline-none tabular-nums"
                    placeholder="Callback Rate (%)"
                    value={trailingRate}
                    onChange={e => setTrailingRate(e.target.value)}
                    inputMode="decimal"
                  />
                </div>
                <button type="button" aria-label="Increase callback rate" onClick={() => setTrailingRate(r => String((parseFloat(r||"0") + 0.1).toFixed(1)) as string)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-l border-border shrink-0 active:bg-border/40">
                  <Plus size={14} aria-hidden="true" />
                </button>
              </div>
              </div>
            )}

            {/* Limit Price — for limit, stop-limit, post-only */}
            {needsLimitPrice && (
              <div>
              <label htmlFor="mobile-limit-price" className="mb-1 block px-1 text-[11px] font-semibold text-muted-foreground">Limit price ({quote})</label>
              <div className="flex items-center gap-1.5 h-11 bg-card border border-border rounded-xl overflow-hidden">
                <button type="button" aria-label="Decrease limit price" onClick={() => stepPrice(-1)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-r border-border shrink-0 active:bg-border/40">
                  <Minus size={14} aria-hidden="true" />
                </button>
                <div className="flex-1 flex items-center px-1">
                  <input
                    id="mobile-limit-price"
                    className="flex-1 bg-transparent text-base text-center outline-none tabular-nums"
                    placeholder={fmt(lastPrice)}
                    value={price}
                    onChange={e => setPrice(e.target.value)}
                    onBlur={() => {
                      if (!walletOrderbookAvailable || !price) return;
                      try { setPrice(normalizeOrderPrice(price, side)); } catch { /* submit validation reports invalid input */ }
                    }}
                    inputMode="decimal"
                  />
                </div>
                <button type="button" aria-label="Increase limit price" onClick={() => stepPrice(1)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-l border-border shrink-0 active:bg-border/40">
                  <Plus size={14} aria-hidden="true" />
                </button>
              </div>
              </div>
            )}

            {/* Amount */}
            <div>
            <label htmlFor="mobile-trade-amount" className="mb-1 block px-1 text-[11px] font-semibold text-muted-foreground">Amount ({base})</label>
            <div className="flex items-center gap-1.5 h-11 bg-card border border-border rounded-xl overflow-hidden">
              <button type="button" aria-label="Decrease amount" onClick={() => stepAmount(-1)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-r border-border shrink-0 active:bg-border/40">
                <Minus size={14} aria-hidden="true" />
              </button>
              <div className="flex-1 flex items-center px-1">
                <input
                  id="mobile-trade-amount"
                  data-testid="trade-amount-input"
                  className="flex-1 bg-transparent text-base text-center outline-none tabular-nums"
                  placeholder={`Amount (${base})`}
                  value={amount}
                  onChange={e => { setAmount(e.target.value); setOrderError(null); }}
                  inputMode="decimal"
                />
              </div>
              <button type="button" aria-label="Increase amount" onClick={() => stepAmount(1)} className="w-11 h-full flex items-center justify-center text-muted-foreground border-l border-border shrink-0 active:bg-border/40">
                <Plus size={14} aria-hidden="true" />
              </button>
            </div>
            </div>

            {/* % quick-fill bar */}
            <div className="relative pt-1 pb-1">
              <div className="flex justify-between px-1 mb-1">
                {[25, 50, 75, 100].map(p => (
                  <button
                    key={p}
                    data-testid={`trade-amount-percent-${p}`}
                    disabled={externalWalletOrderbookUnavailable || available <= 0 || balancesPending || (walletOrderbookAvailable && !walletMax.ready)}
                    onClick={() => {
                      if (externalWalletOrderbookUnavailable || available <= 0 || balancesPending) return;
                      if (walletOrderbookAvailable) {
                        const selectedRaw = percentOfUnits(exactMaxBaseRaw, p);
                        setAmount(selectedRaw > 0n ? unitsToDecimal(selectedRaw, 18) : "");
                        return;
                      }
                      if (p === 100) {
                        handleFillMax();
                        return;
                      }
                      if (side === "buy" && buyBalance > 0 && effectivePrice > 0) {
                        if (orderType === "market" && FEE_RATE === null) return;
                        const feeAdjustedBuy = buyBalance / (effectivePrice * (1 + (orderType === "market" ? (FEE_RATE ?? 0) : 0)));
                        setAmount(formatAmountInput(feeAdjustedBuy * p / 100));
                      } else if (side === "sell" && sellBalance > 0) {
                        setAmount(formatAmountInput(sellBalance * p / 100));
                      }
                    }}
                    className="text-[10px] text-muted-foreground font-semibold disabled:opacity-40"
                  >{p}%</button>
                ))}
              </div>
              <div className="h-[2px] bg-border rounded-full mx-1">
                <div
                  className="h-full bg-primary rounded-full transition-all"
                  style={{
                    width: (() => {
                      if (walletOrderbookAvailable) {
                        if (exactMaxBaseRaw <= 0n) return "0%";
                        try {
                          const selected = decimalToUnits(amount || "0", 18, "floor");
                          const bps = selected * 10_000n / exactMaxBaseRaw;
                          // Only a bounded display percentage becomes a Number;
                          // wallet balances and executable amounts remain integers.
                          return `${Number(bps > 10_000n ? 10_000n : bps) / 100}%`;
                        } catch { return "0%"; }
                      }
                      const barMax = side === "sell"
                        ? (sellBalance > 0 ? sellBalance : grossSellBalance > 0 ? grossSellBalance : 1)
                        : (maxBuyNum  > 0 ? maxBuyNum   : grossBuyBalance  > 0 ? grossBuyBalance  : 1);
                      return `${Math.min(100, (amtNum / barMax) * 100)}%`;
                    })(),
                  }}
                />
              </div>
            </div>

            {/* Total */}
            <div className="flex items-center h-10 bg-card/50 border border-border rounded-xl px-3">
              <span className="text-sm text-muted-foreground flex-1">Total ({quote})</span>
              <span className="text-sm font-semibold tabular-nums">{amtNum > 0 ? total : ""}</span>
            </div>

            {/* ── EVM Sub-wallet info (BSV users buying EVM assets) ── */}
            {showMobileEvmInfo && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-emerald-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-emerald-300 font-semibold">Sent to your OrahDEX EVM wallet</p>
                    <p className="text-[10px] text-emerald-200/70 leading-relaxed mt-0.5">
                      One address works on <span className="text-emerald-300 font-medium">all EVM networks</span> — ETH, BSC, Polygon, Arbitrum, Base, Avalanche, Linea, Scroll, Mantle and more.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-emerald-500/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-emerald-400/70 text-[10px] font-medium shrink-0">All EVM</span>
                  <span className="text-[10px] font-mono text-emerald-300 truncate flex-1">{internalEvmAddress}</span>
                  <button
                    type="button"
                    onClick={() => navigator.clipboard?.writeText(internalEvmAddress ?? "")}
                    className="shrink-0 text-emerald-400/50"
                    title="Copy"
                  >
                    <Link2 size={11} />
                  </button>
                </div>
              </div>
            )}

            {/* ── BSV Sub-wallet info (EVM users buying BSV assets) ── */}
            {showMobileBsvInfo && (
              <div className="rounded-xl border border-teal-500/30 bg-teal-500/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-teal-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-teal-300 font-semibold">Sent to your OrahDEX BSV wallet</p>
                    <p className="text-[10px] text-teal-200/70 leading-relaxed mt-0.5">
                      {hasMobileSeparateBtcAddr
                        ? <>Your <span className="text-teal-300 font-medium">HD wallet</span> gives each chain its own BIP44 address — BSV, BTC, BCH &amp; SOL all separate.</>
                        : <>One key covers <span className="text-teal-300 font-medium">BSV, BTC &amp; BCH</span> — same address for BSV &amp; BTC, separate CashAddr for BCH.</>
                      }
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-teal-500/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-teal-400/70 text-[10px] font-medium shrink-0">{hasMobileSeparateBtcAddr ? "BSV" : "BSV·BTC"}</span>
                  <span className="text-[10px] font-mono text-teal-300 truncate flex-1">{internalBsvAddress}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(internalBsvAddress ?? "")}
                    className="shrink-0 text-teal-400/50" title="Copy BSV">
                    <Link2 size={11} />
                  </button>
                </div>
                {internalBchAddress && (
                  <div className="flex items-center gap-2 bg-black/20 border border-teal-500/20 rounded-lg px-2.5 py-1.5">
                    <span className="text-teal-400/70 text-[10px] font-medium shrink-0">BCH</span>
                    <span className="text-[10px] font-mono text-teal-300 truncate flex-1">{internalBchAddress}</span>
                    <button type="button" onClick={() => navigator.clipboard?.writeText(internalBchAddress)}
                      className="shrink-0 text-teal-400/50" title="Copy BCH">
                      <Link2 size={11} />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* ── BTC Sub-wallet info (EVM users buying BTC — HD wallet only) ── */}
            {showMobileBtcInfo && (
              <div className="rounded-xl border border-orange-500/30 bg-orange-500/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-orange-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-orange-300 font-semibold">Sent to your OrahDEX BTC wallet</p>
                    <p className="text-[10px] text-orange-200/70 leading-relaxed mt-0.5">
                      Derived at <span className="text-orange-300 font-medium">m/44'/0'/0'/0/0</span> — compatible with any BIP44 wallet.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-orange-500/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-orange-400/70 text-[10px] font-medium shrink-0">BTC</span>
                  <span className="text-[10px] font-mono text-orange-300 truncate flex-1">{internalBtcAddress}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(internalBtcAddress ?? "")}
                    className="shrink-0 text-orange-400/50" title="Copy BTC">
                    <Link2 size={11} />
                  </button>
                </div>
              </div>
            )}

            {/* ── SOL Sub-wallet info (EVM users buying SOL — HD wallet only) ── */}
            {showMobileSolInfo && (
              <div className="rounded-xl border border-violet-500/30 bg-violet-500/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-violet-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-violet-300 font-semibold">Sent to your OrahDEX Solana wallet</p>
                    <p className="text-[10px] text-violet-200/70 leading-relaxed mt-0.5">
                      Derived via <span className="text-violet-300 font-medium">SLIP-0010 m/44'/501'/0'/0'</span> — Phantom-compatible.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-violet-500/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-violet-400/70 text-[10px] font-medium shrink-0">SOL</span>
                  <span className="text-[10px] font-mono text-violet-300 truncate flex-1">{internalSolAddress}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(internalSolAddress ?? "")}
                    className="shrink-0 text-violet-400/50" title="Copy SOL">
                    <Link2 size={11} />
                  </button>
                </div>
              </div>
            )}

            {/* ── XRP Sub-wallet info (EVM users buying XRP — HD wallet only) ── */}
            {showMobileXrpInfo && (
              <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-cyan-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-cyan-300 font-semibold">Sent to your OrahDEX XRP wallet</p>
                    <p className="text-[10px] text-cyan-200/70 leading-relaxed mt-0.5">
                      Derived at <span className="text-cyan-300 font-medium">m/44'/144'/0'/0/0</span> — compatible with Ledger, Trust Wallet, and all BIP44 wallets.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-cyan-500/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-cyan-400/70 text-[10px] font-medium shrink-0">XRP</span>
                  <span className="text-[10px] font-mono text-cyan-300 truncate flex-1">{internalXrpAddress}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(internalXrpAddress ?? "")}
                    className="shrink-0 text-cyan-400/50" title="Copy XRP">
                    <Link2 size={11} />
                  </button>
                </div>
              </div>
            )}

            {/* ── LTC Sub-wallet info (EVM users buying LTC — HD wallet only) ── */}
            {showMobileLtcInfo && (
              <div className="rounded-xl border border-slate-400/30 bg-slate-400/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-slate-300 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-slate-200 font-semibold">Sent to your OrahDEX Litecoin wallet</p>
                    <p className="text-[10px] text-slate-300/70 leading-relaxed mt-0.5">
                      Derived at <span className="text-slate-200 font-medium">m/44'/2'/0'/0/0</span> — compatible with Ledger, Trust Wallet, and all BIP44 wallets.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-slate-400/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-slate-400/70 text-[10px] font-medium shrink-0">LTC</span>
                  <span className="text-[10px] font-mono text-slate-200 truncate flex-1">{internalLtcAddress}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(internalLtcAddress ?? "")}
                    className="shrink-0 text-slate-400/50" title="Copy LTC">
                    <Link2 size={11} />
                  </button>
                </div>
              </div>
            )}

            {/* ── DOGE Sub-wallet info (EVM users buying DOGE — HD wallet only) ── */}
            {showMobileDogeInfo && (
              <div className="rounded-xl border border-yellow-500/30 bg-yellow-500/8 px-3 py-2.5 space-y-1.5">
                <div className="flex items-start gap-2">
                  <CheckCircle2 size={13} className="text-yellow-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-yellow-300 font-semibold">Sent to your OrahDEX Dogecoin wallet</p>
                    <p className="text-[10px] text-yellow-200/70 leading-relaxed mt-0.5">
                      Derived at <span className="text-yellow-300 font-medium">m/44'/3'/0'/0/0</span> — compatible with Ledger, Trust Wallet, and all BIP44 wallets.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-yellow-500/20 rounded-lg px-2.5 py-1.5">
                  <span className="text-yellow-400/70 text-[10px] font-medium shrink-0">DOGE</span>
                  <span className="text-[10px] font-mono text-yellow-300 truncate flex-1">{internalDogeAddress}</span>
                  <button type="button" onClick={() => navigator.clipboard?.writeText(internalDogeAddress ?? "")}
                    className="shrink-0 text-yellow-400/50" title="Copy DOGE">
                    <Link2 size={11} />
                  </button>
                </div>
              </div>
            )}

            {/* ── Cross-chain receive notice ── */}
            {showCrossChainNotice && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 px-3 py-2.5 space-y-2">
                <div className="flex items-start gap-2">
                  <Info size={13} className="text-amber-400 shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-amber-300 font-semibold">{base} lives on {crossChainName}</p>
                    <p className="text-[10px] text-amber-200/70 leading-relaxed mt-0.5">
                      Bought {base} lives on {crossChainName}. Provide your {crossChainName} address below to receive funds after settlement.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 bg-black/20 border border-amber-500/20 rounded-lg px-2.5 py-1.5">
                  <label htmlFor="mobile-receive-address" className="text-amber-400/80 text-[10px] font-medium shrink-0">{base} receive address</label>
                  <input
                    id="mobile-receive-address"
                    type="text"
                    autoComplete="off"
                    value={receiveAddress}
                    onChange={e => setReceiveAddress(e.target.value)}
                    placeholder={crossChainPlaceholder}
                    className="flex-1 bg-transparent text-base font-mono text-foreground focus:outline-none placeholder:text-muted-foreground/40 min-w-0"
                  />
                  {receiveAddress && (
                    <button type="button" aria-label="Clear receive address" onClick={() => setReceiveAddress("")} className="flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground/40">
                      <XCircle size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {receiveAddress && (
                  <div className="flex items-center gap-1.5 text-[10px] text-amber-300" role="status">
                    <Info size={11} className="shrink-0" />
                    {CROSS_CHAIN_ADDRESS_NOTICE}
                  </div>
                )}
              </div>
            )}

            {/* Non-custodial mode banner: explain that orders don't lock funds */}
            {isEvm && (
              <div className="bg-blue-500/5 border border-blue-500/25 rounded-xl px-3 py-2 flex items-start gap-2">
                <svg className="w-3.5 h-3.5 text-blue-400 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
                <div className="text-[10px] leading-relaxed text-blue-300/90">
                  {walletOrderbookAvailable
                    ? <><span className="font-bold text-blue-300">Wallet-funded limit trading is enabled.</span> Required funds are locked in Ethereum escrow until filled or canceled.</>
                    : <><span className="font-bold text-blue-300">Wallet funds stay yours.</span> This Trade form uses only the available order-book balance.</>}
                </div>
              </div>
            )}

            {/* Available / Max Buy / Est. Fee */}
            <div className="space-y-1.5 px-1">
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground border-b border-dashed border-muted-foreground/40">
                  {walletOrderbookAvailable
                    ? "Wallet available"
                    : canCheckEthereumOrderbook && tradingReadinessQuery.data?.activation?.relayerGasReady === false
                      ? "Wallet balance · trading paused"
                    : walletOrderbookViewOnly || (available <= 0 && walletAvailable > 0)
                      ? "Wallet balance · view only"
                      : isEvm ? "Trading balance" : "Available"}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="trade-amount-min"
                    onClick={handleFillMin}
                    disabled={!address || available <= 0 || balancesPending || externalWalletOrderbookUnavailable || (walletOrderbookAvailable && !walletMax.ready)}
                    aria-label="Fill minimum spendable trade amount"
                    title={available <= 0 ? "Min is unavailable because this order route has no spendable trading balance." : "Fill the minimum spendable amount"}
                    className="text-[10px] font-bold px-2 py-1 rounded border border-border text-muted-foreground hover:text-foreground hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-40 disabled:text-muted-foreground disabled:border-border"
                  >
                    MIN
                  </button>
                  <button
                    type="button"
                    data-testid="trade-amount-max"
                    onClick={handleFillMax}
                    disabled={!address || available <= 0 || balancesPending || externalWalletOrderbookUnavailable || (walletOrderbookAvailable && !walletMax.ready)}
                    aria-label="Fill maximum spendable trade amount"
                    title={available <= 0 ? "Max is unavailable because this order route has no spendable trading balance." : "Fill the maximum spendable amount"}
                    className="text-[10px] font-bold px-2 py-1 rounded border border-primary/30 text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-40 disabled:text-muted-foreground disabled:border-border"
                  >
                    MAX
                  </button>
                  <span className="text-xs font-semibold tabular-nums text-primary flex items-center gap-1">
                    {balancesPending || (available <= 0 && walletAvailableLoading)
                      ? "—"
                      : formatBalance(available > 0 ? available : walletAvailable)}&nbsp;{availableSym}
                    {(walletAvailableOnBnbChain || walletAvailableOnEthereum) && (
                      <span
                        data-testid="text-trade-wallet-balance-chain"
                        className="text-[9px] font-bold px-1 py-0.5 rounded border border-yellow-500/30 bg-yellow-500/10 text-yellow-300 leading-none"
                      >
                        {walletAvailableOnBnbChain ? "BNB Chain" : "Ethereum"}
                      </span>
                    )}
                    {!isEvm && side === "sell" && isNativeBase && chainInfo?.l2Label && (
                      <span className="text-[9px] font-bold px-1 py-0.5 rounded border border-primary/30 bg-primary/10 text-primary leading-none">
                        {chainInfo.l2Label}
                      </span>
                    )}
                  </span>
                </div>
              </div>
              {walletOrderbookAvailable && walletMax.nativeSpend && (
                <p role="status" className="text-[10px] text-amber-300">
                  {walletMax.pending ? "Checking network fees before MAX…"
                    : walletMax.error ?? (walletMax.ready
                      ? `MAX keeps ${unitsToDecimal(walletMax.reserve, 18)} ETH for network fees${side === "buy" ? ", plus a trading-fee allowance" : "; the trading fee comes from proceeds"}. Final network fees can change.`
                      : "MAX needs a verified network and fee estimate.")}
                </p>
              )}
              {walletOrderbookAvailable && side === "sell" && !isNativeBase &&
                (walletMax.sellGasPending || walletMax.sellGasError) && (
                  <p
                    data-testid="status-erc20-sell-gas"
                    role="status"
                    className="text-[10px] text-amber-300"
                  >
                    {walletMax.sellGasPending
                      ? "Checking ETH gas for token approval and escrow deposit. Sell stays disabled until verified."
                      : walletMax.sellGasError}
                  </p>
                )}
              {/* Low balance hint — shown when no balance available on any source */}
              {address && available === 0 && !apiBalancesLoading && (!isEvm || !evmBalancesLoading) && !linkedWalletBalancesLoading && !bnbChainBalancePending && !a8EthereumBalancePending && !bnbChainBalanceFailed && !a8EthereumBalanceFailed && walletAvailable <= 0 && (
                <div className="flex items-center gap-1.5 text-[10px] text-amber-400/80 leading-tight px-0.5">
                  <span>No {availableSym} in {isEvm ? "trading balance or connected wallet" : "wallet"} — receive funds into your connected wallet.</span>
                </div>
              )}
              {!walletAvailableLoading && usesApiBalance && walletAvailable > 0 && (
                <div className="flex items-center gap-1.5 text-[10px] text-amber-400/80 leading-tight px-0.5">
                  <span>
                    {walletAvailableOnEthereum
                      ? `Your ${formatBalance(walletAvailable)} A8 is on Ethereum. This A8/BNB order book cannot spend it because cross-chain escrow is not verified. Min/Max stay disabled.`
                      : walletAvailableOnBnbChain
                      ? `Your ${formatBalance(walletAvailable)} BNB is on BNB Chain. This pair has no verified BNB Chain escrow, so Min/Max cannot use it.`
                      : available <= 0
                        ? "Wallet funds shown above are not available to this order-book route. Min/Max stay disabled."
                        : `Your wallet holds ${formatBalance(walletAvailable)} ${availableSym}, but this order-book route cannot use those funds directly.`}
                  </span>
                </div>
              )}
              {externalWalletOrderbookUnavailable && (
                <div
                  data-testid="status-wallet-orderbook-unavailable"
                  className="flex items-center gap-1.5 text-[10px] text-amber-400/80 leading-tight px-0.5"
                  role="status"
                >
                  {walletOrderbookFailureMessage}
                </div>
              )}
              {walletOrderbookAvailable && tradingReadinessQuery.data?.spotPilot?.counterpartyWarning?.error && (
                <div
                  className="flex items-center gap-1.5 text-[10px] text-amber-400/80 leading-tight px-0.5"
                  role="status"
                >
                  {tradingReadinessQuery.data.spotPilot.counterpartyWarning.error}
                </div>
              )}
              {bnbChainBalanceFailed && (
                <div
                  data-testid="status-bnb-chain-balance-unavailable"
                  className="flex items-center gap-1.5 text-[10px] text-amber-400/80 leading-tight px-0.5"
                >
                  Could not verify BNB on BNB Chain for this connected wallet. Min/Max stay disabled until a spendable balance and supported route are available.
                </div>
              )}
              {a8EthereumBalanceFailed && (
                <div
                  data-testid="status-a8-ethereum-balance-unavailable"
                  className="flex items-center gap-1.5 text-[10px] text-amber-400/80 leading-tight px-0.5"
                >
                  Could not verify A8 on Ethereum for this connected wallet. Min/Max stay disabled until a spendable balance and supported route are available.
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground border-b border-dashed border-muted-foreground/40">Max {side === "buy" ? "Buy" : "Sell"}</span>
                <span className="text-xs font-semibold text-foreground tabular-nums">
                  {balancesPending ? "—" : walletOrderbookAvailable
                    ? walletMax.ready ? unitsToDecimal(exactMaxBaseRaw, 18) : "—"
                    : side === "buy" ? maxBuy : maxSell}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground border-b border-dashed border-muted-foreground/40">Est. Trading Fee{orderFee.label ? ` (${orderFee.label})` : ""}</span>
                <span className="text-xs text-foreground tabular-nums">{estFee}</span>
              </div>
            </div>

            {/* Order result banner — FE01 evidence state, not just matched */}
            {orderResult && (() => {
              const evidence = classifyOrderSettlement({
                matched: orderResult.matched,
                settlementTxid: orderResult.txid,
                explorerUrl: orderResult.explorerUrl,
                settlement: { evidenceState: orderResult.evidenceState },
              });
              const copy = settlementEvidenceCopy(evidence.state);
              const confirmed = evidence.state === "confirmed_onchain";
              const pending = ["pending_confirmation", "htlc_pending", "broadcast_unconfirmed"].includes(evidence.state);
              return (
              <div className={cn(
                "rounded-xl border p-3 space-y-1",
                confirmed
                  ? "bg-green-500/10 border-green-500/25"
                  : pending
                    ? "bg-amber-500/10 border-amber-500/25"
                    : "bg-blue-500/10 border-blue-500/25"
              )} role="status">
                <div className={cn(
                  "flex items-center gap-2 text-sm font-bold",
                  confirmed ? "text-green-400" : pending ? "text-amber-300" : "text-blue-300"
                )}>
                  <CheckCircle2 size={15} className="shrink-0" />
                  {evidence.state === "open"
                    ? `${orderResult.side === "sell" ? "Sell" : "Buy"} Order Open`
                    : copy.title}
                </div>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {evidence.state === "open"
                    ? `${isPositiveOrderAmount(orderResult.filledQtyText)
                      ? `Filled ${formatExactOrderAmount(orderResult.filledQtyText)} ${orderResult.base}; ${formatExactOrderAmount(orderResult.remainingQtyText ?? "0")} ${orderResult.base} remains open.`
                      : `${formatExactOrderAmount(orderResult.orderQtyText ?? orderResult.quantity)} ${orderResult.base} in order book`} — waiting for a matching ${orderResult.side === "sell" ? "buyer" : "seller"}.`
                    : (() => {
                        const fillProgress = isPositiveOrderAmount(orderResult.filledQtyText)
                          ? `Filled ${formatExactOrderAmount(orderResult.filledQtyText)} ${orderResult.base}${isPositiveOrderAmount(orderResult.remainingQtyText)
                            ? `; ${formatExactOrderAmount(orderResult.remainingQtyText)} ${orderResult.base} remains open.`
                            : "."}`
                          : `${formatExactOrderAmount(orderResult.orderQtyText ?? orderResult.quantity)} ${orderResult.base} remains open.`;
                        const creditedQty = orderResult.receivedQtyText;
                        const creditedTok = orderResult.side === "sell" ? orderResult.quoteSymbol : orderResult.base;
                        if (!creditedQty) return `${fillProgress} ${copy.detail}`;
                        if (confirmed) return `${fillProgress} +${creditedQty} ${creditedTok} settled on-chain to your wallet`;
                        if (evidence.state === "local_record_only" || evidence.state === "ledger_recorded") {
                          return `${fillProgress} +${creditedQty} ${creditedTok} credited to your OrahDEX balance. ${copy.detail}`;
                        }
                        return `${fillProgress} ${creditedQty} ${creditedTok} — ${copy.detail}`;
                      })()
                  }
                </p>
                {evidence.txid && evidence.explorerUrl && (
                  <a
                    href={evidence.explorerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] text-primary hover:text-primary/80 font-medium"
                  >
                    View settlement transaction <Link2 size={12} />
                  </a>
                )}

                {/* On-chain escrow lock — only for open orders on chains where escrow is deployed,
                    and only when the token address is known (unlisted tokens use sig-only proof). */}
                {evidence.state === "open" && !orderResult.matched && escrowAvailable && hasEscrow(walletChainId ?? 0) && orderResult.tradeId && !escrowTx && !!resolveEscrowAsset(
                  walletChainId ?? 0,
                  orderResult.side as "buy" | "sell",
                  orderResult.base,
                  orderResult.quoteSymbol,
                  orderResult.quantity || orderResult.filledQty || 0,
                  orderResult.price > 0 ? orderResult.price : lastPrice,
                ) && (
                  <div className="pt-1.5 border-t border-blue-500/20 space-y-1.5">
                    <p className="text-[11px] text-blue-300/80">
                      Lock funds on-chain so your balance shows in Rabby, imToken &amp; other DeFi wallets.
                    </p>
                    <button
                      disabled={escrowLoading}
                      onClick={() => {
                        if (!orderResult.tradeId) return;
                        const usePrice = orderResult.price > 0 ? orderResult.price : lastPrice;
                        // Open the confirmation dialog instead of locking
                        // immediately. The dialog calls lockOrder() only when
                        // the user clicks "Confirm & Lock".
                        setPendingLockParams({
                          orderId:  orderResult.tradeId,
                          side:     orderResult.side as "buy" | "sell",
                          base:     orderResult.base,
                          quote:    orderResult.quoteSymbol,
                          quantity: orderResult.quantity || orderResult.filledQty || 0,
                          price:    usePrice,
                        });
                        resetEscrow();
                        setLockDialogOpen(true);
                      }}
                      className={cn(
                        "flex items-center gap-1.5 text-[11px] font-bold px-3 py-1.5 rounded-lg transition-all",
                        "bg-violet-600/20 text-violet-300 border border-violet-500/30",
                        "hover:bg-violet-600/30 active:opacity-70",
                        escrowLoading && "opacity-50 cursor-not-allowed"
                      )}
                    >
                      {escrowLoading ? (
                        <>
                          <span className="animate-spin inline-block w-3 h-3 border-2 border-violet-300/30 border-t-violet-300 rounded-full" />
                          {escrowStatus === "approving" ? "Approving token…" : "Locking on-chain…"}
                        </>
                      ) : (
                        <>
                          <Link2 size={11} />
                          Lock funds on {chainLabel(walletChainId)}
                        </>
                      )}
                    </button>
                  </div>
                )}

                {/* A missing escrow route must not trigger a wallet network change. */}
                {!orderResult.matched && orderResult.tradeId && !escrowTx && isEvm && !escrowAvailable && (
                  <div className="pt-1.5 border-t border-blue-500/20">
                    <p className="text-[11px] text-amber-300/80">
                      On-chain locking isn't available on {chainLabel(walletChainId)} for this order. OrahDEX did not change your network; use an already-connected wallet session only when its exact settlement route is verified.
                    </p>
                  </div>
                )}

                {/* Escrow lock error */}
                {!orderResult.matched && !escrowTx && escrowStatus === "error" && escrowErrorMsg && (
                  <div className="pt-1.5 border-t border-red-500/20">
                    <p className="text-[11px] text-red-400 font-medium">
                      Lock failed: {escrowErrorMsg}
                    </p>
                  </div>
                )}

                {/* Escrow lock success */}
                {!orderResult.matched && escrowTx && (
                  <div className="pt-1.5 border-t border-violet-500/20 space-y-1">
                    <div className="flex items-center gap-1.5 text-[11px] text-violet-300 font-bold">
                      <CheckCircle2 size={11} />
                      Funds locked on {chainLabel(walletChainId)}
                    </div>
                    <a
                      href={escrowTx.explorerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-violet-400 hover:text-violet-300 font-medium"
                    >
                      View escrow on Etherscan <Link2 size={10} />
                    </a>
                  </div>
                )}
              </div>
              );
            })()}

            {/* Error banner */}
            {orderError && (
              <div className="flex flex-col gap-2">
                <div className={cn(
                  "flex flex-col gap-1.5 px-3 py-2.5 rounded-xl border text-sm",
                  orderError.code === "NO_LIQUIDITY"
                    ? "bg-amber-500/10 border-amber-500/25 text-amber-400"
                    : "bg-red-500/10 border-red-500/25 text-red-400",
                )}>
                  <div className="flex items-start gap-2">
                    <AlertCircle size={16} className="shrink-0 mt-0.5" />
                    <span className="font-semibold leading-snug">
                      {orderError.code === "NO_LIQUIDITY"
                        ? "No matching sellers"
                        : orderError.code === "DEPOSIT_REQUIRED"
                        ? (isSelfCustodyEvm ? "Insufficient on-chain balance" : "Wallet funding required")
                        : orderError.code === "INSUFFICIENT_FUNDS"
                        ? (usesApiBalance ? "Insufficient trading balance" : "Insufficient wallet balance")
                        : "Order failed"}
                    </span>
                  </div>
                  <p className={cn(
                    "text-xs leading-relaxed pl-6",
                    orderError.code === "NO_LIQUIDITY" ? "text-amber-400/80" : "text-red-400/80",
                  )}>
                    {orderError.code === "NO_LIQUIDITY"
                      ? "No sellers at this price in the order book. Place a limit order to set your price or try again when a matching customer order is available."
                      : orderError.code === "DEPOSIT_REQUIRED"
                      ? (usesApiBalance
                        ? `This route requires an existing ${side === "sell" ? base : quote} trading balance. Receive funds into your connected wallet or trading balance.`
                        : isSelfCustodyEvm
                          ? `Not enough ${side === "sell" ? base : quote} in your connected wallet. Fund the wallet and try again.`
                          : `No ${side === "sell" ? base : quote} on-chain. Receive it into your connected wallet and try again.`)
                      : orderError.code === "INSUFFICIENT_FUNDS"
                      ? (usesApiBalance
                        ? `Not enough ${side === "sell" ? base : quote} in your trading balance. Receive funds into your connected wallet or trading balance.`
                        : `Not enough ${side === "sell" ? base : quote} on-chain. Fund your wallet and try again.`)
                      : orderError.message}
                  </p>
                  {orderError.code === "DEPOSIT_REQUIRED" && (
                    <div className="ml-6 mt-0.5 flex gap-3">
                      {!isSelfCustodyEvm && (
                        <a href={coinWalletHref} className="text-xs font-bold text-primary underline underline-offset-2">
                          Open Wallet →
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {usesApiBalance && apiBalanceUnavailable && (
              <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">Trading balance unavailable. Your balance could not be verified. This does not mean your balance is zero.</p>
            )}
            <p className="px-1 text-[11px] leading-relaxed text-muted-foreground">{ORDER_REVIEW_NOTICE}</p>
            {submitReason && !isSubmitting && <p id="mobile-submit-reason" role="status" className="px-1 text-[11px] text-amber-300">{submitReason}</p>}
            {/* Confirm / Place Order button */}
            {!address ? (
              <button
                onClick={() => openWallet()}
                className="w-full py-3.5 rounded-xl text-sm font-bold text-white transition-all active:opacity-80 flex items-center justify-center gap-2 bg-gradient-to-r from-red-500 to-primary shadow-lg"
              >
                <Wallet size={16} />
                Connect Wallet to Trade
              </button>
            ) : (
              <>
              <button
                data-testid="mobile-order-submit"
                aria-describedby={submitReason ? "mobile-submit-reason" : undefined}
                onClick={handlePlaceOrder}
                disabled={!canSubmit}
                className={cn(
                  "w-full py-3.5 rounded-xl text-sm font-bold text-white transition-all active:opacity-80 flex items-center justify-center gap-2",
                  side === "sell"
                    ? "bg-red-600 shadow-lg shadow-red-500/20"
                    : "bg-green-600 shadow-lg shadow-green-500/20",
                  !canSubmit && "opacity-50 cursor-not-allowed"
                )}
              >
                {isSubmitting ? (
                  <><span className="animate-spin inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full" /> {submissionStage || "Placing…"}</>
                ) : (
                  `${side === "sell" ? "Sell" : "Buy"} ${base}`
                )}
              </button>
              {isSubmitting && submissionStage === "Waiting for wallet signature…" && (
                <div className="mt-2 flex items-center justify-between gap-3 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2" aria-live="polite">
                  <p className="text-[11px] leading-snug text-amber-200/80">
                    Open your connected wallet and approve the order signature. This signature alone moves no funds; a separate escrow transaction follows. If the request is not there, reconnect before retrying.
                  </p>
                  <button
                    type="button"
                    onClick={() => walletSignAbortRef.current?.()}
                    className="shrink-0 rounded-md border border-amber-400/40 px-2 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/10"
                  >
                    Stop waiting
                  </button>
                </div>
              )}
              </>
            )}

            </>)}
              </div>
            </section>
          </div>,
          document.body
        )}

      </div>

      {/* ── Route-specific funding disclosure (EVM wallets only) ── */}
      {isSelfCustodyEvm && (
        <div className="shrink-0 flex items-center justify-center gap-1.5 px-4 py-1 border-t border-blue-500/20 bg-blue-500/5 text-[10px] text-blue-300/80 font-medium leading-none">
          <svg className="w-3 h-3 shrink-0 text-blue-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
          Funding and custody depend on the selected settlement route. Review order details before signing.
        </div>
      )}

      {/* ── STICKY BOTTOM BAR ── */}
      <div
        className="shrink-0 flex items-center gap-2 px-4 py-3 border-t border-border bg-background/95 backdrop-blur"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom, 0px), 20px)" }}
      >
        {!address ? (
          /* Connect Wallet CTA */
          <button
            onClick={() => openWallet()}
            className="flex-1 py-3 rounded-xl text-sm font-bold text-white bg-gradient-to-r from-red-500 to-primary active:opacity-80 transition-opacity flex items-center justify-center gap-2"
          >
            <Wallet size={16} />
            Connect Wallet
          </button>
        ) : (
          <>
            {/* Buy button */}
            <button
              data-testid="action-buy"
              onClick={() => {
                if (side === "buy" && showOrderForm && amtNum > 0) {
                  handlePlaceOrder();
                } else {
                  setSide("buy");
                  setOrderError(null);
                  revealOrderForm();
                }
              }}
              disabled={side === "buy" && showOrderForm && amtNum > 0 ? !canSubmit : isSubmitting}
              className={cn(
                "orah-trade-glass-cta glass-motion-surface orah-trade-glass-cta--buy flex-1 py-3 rounded-xl text-sm font-bold text-white transition-all active:opacity-80",
                (side === "buy" && showOrderForm && amtNum > 0 ? !canSubmit : isSubmitting) ? "opacity-50 cursor-not-allowed"
                  : side === "buy" && showOrderForm && amtNum > 0
                  ? "opacity-100 scale-[1.01]"
                  : "opacity-85"
              )}
              style={{ backgroundColor: "#16a34a" }}
            >
              {isSubmitting && side === "buy"
                ? (submissionStage || "Placing…")
                : side === "buy" && showOrderForm && amtNum > 0
                ? `Buy ${amtNum.toFixed(4)} ${base}`
                : `Buy ${base}`}
            </button>

            {/* Sell button */}
            <button
              data-testid="action-sell"
              onClick={() => {
                if (side === "sell" && showOrderForm && amtNum > 0) {
                  handlePlaceOrder();
                } else {
                  setSide("sell");
                  setOrderError(null);
                  revealOrderForm();
                }
              }}
              disabled={side === "sell" && showOrderForm && amtNum > 0 ? !canSubmit : isSubmitting}
              className={cn(
                "orah-trade-glass-cta glass-motion-surface orah-trade-glass-cta--sell flex-1 py-3 rounded-xl text-sm font-bold text-white transition-all active:opacity-80",
                (side === "sell" && showOrderForm && amtNum > 0 ? !canSubmit : isSubmitting) ? "opacity-50 cursor-not-allowed"
                  : side === "sell" && showOrderForm && amtNum > 0
                  ? "opacity-100 scale-[1.01]"
                  : "opacity-85"
              )}
              style={{ backgroundColor: "#dc2626" }}
            >
              {isSubmitting && side === "sell"
                ? (submissionStage || "Placing…")
                : side === "sell" && showOrderForm && amtNum > 0
                ? `Sell ${amtNum.toFixed(4)} ${base}`
                : `Sell ${base}`}
            </button>

          </>
        )}
      </div>

      {/* ── ORDER TYPE SHEET ── */}
      {showOrderForm && orderTypeOpen && createPortal(
        <div
          data-testid="order-type-overlay"
          className="fixed inset-0 z-[140] flex items-end bg-black/60 animate-in fade-in-0 duration-150"
          onClick={() => setOrderTypeOpen(false)}
        >
          <section
            ref={orderTypeSheetRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label="Select order type"
            data-testid="order-type-sheet"
            className="relative w-full overflow-hidden rounded-t-2xl bg-card shadow-2xl"
            style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 8px)" }}
            onClick={event => event.stopPropagation()}
          >
            <div className="w-10 h-1 bg-border rounded-full mx-auto mt-3 mb-1" />
            <p className="text-center text-xs text-muted-foreground pb-2 px-6">Order Type</p>
            {selectableOrderTypes.map((t, i) => (
              <button
                key={t}
                type="button"
                aria-pressed={orderType === t}
                onClick={() => { setOrderType(t); setOrderTypeOpen(false); }}
                className={cn(
                  "w-full px-6 py-3.5 text-left transition-colors flex items-center justify-between gap-3",
                  i < selectableOrderTypes.length - 1 && "border-b border-border/50",
                  orderType === t ? "bg-primary/5" : "hover:bg-white/5"
                )}
              >
                <div className="flex-1 min-w-0">
                  <p className={cn("text-[15px] font-semibold leading-snug", orderType === t ? "text-primary" : "text-foreground")}>
                    {ORDER_TYPE_LABELS[t]}
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                    {ORDER_TYPE_DESCS[t]}
                  </p>
                </div>
                {orderType === t && <div className="w-2 h-2 rounded-full bg-primary shrink-0" />}
              </button>
            ))}
          </section>
        </div>,
        document.body,
      )}

      {/* ── MARKET SELECTOR DRAWER ── */}
      <MobileMarketSelector
        open={selectorOpen}
        onClose={() => setSelectorOpen(false)}
        currentSymbol={symbol}
        defaultCat={isFutures ? "futures" : "usd"}
        mode={isFutures ? "futures" : "spot"}
      />

      {/* ── NOTIFICATIONS DRAWER ── */}
      <NotificationsDrawer open={notifOpen} onClose={() => setNotifOpen(false)} />

      {/* ── COIN INFO SHEET ── */}
      {coinInfoOpen && (
        <CoinInfoSheet symbol={base} onClose={() => setCoinInfoOpen(false)} />
      )}

      {/* ── SHARE TOAST ── */}
      <ShareToast visible={shareToastVisible} status={shareStatus} />

      {/* ── LOCK FUNDS DIALOG (confirmation + live status) ── */}

      <LockFundsDialog
        open={lockDialogOpen}
        onOpenChange={setLockDialogOpen}
        order={pendingLockParams}
        chainId={walletChainId ?? null}
        status={escrowStatus}
        errorMsg={escrowErrorMsg}
        txResult={escrowTxResult}
        onConfirm={async () => {
          if (!pendingLockParams) return null;
          const result = await lockOrder(pendingLockParams);
          if (result) {
            setEscrowTx(result);
            // Refresh on-chain balances so the deduction shows immediately
            // (Rabby/MetaMask refresh on their own next poll).
            setTimeout(() => { refreshEvmBalances(); }, 1500);
          }
          return result;
        }}
      />
      <TradeExecutionTracker
        open={!!trackedExecution}
        onOpenChange={(open) => { if (!open) setTrackedExecution(null); }}
        subjectType={trackedExecution?.subjectType ?? "order"}
        subjectId={trackedExecution?.id ?? ""}
        walletAddress={trackedExecution?.walletAddress ?? ""}
        walletProvider={provider}
        walletNetwork={network}
        onSettlementReconciled={() => {
          void orderPages.refetch();
          void queryClient.invalidateQueries({ queryKey: ["orders"] });
          void queryClient.invalidateQueries({ queryKey: ["portfolio-orders"] });
          void queryClient.invalidateQueries({ queryKey: ["orderbook"] });
        }}
      />

    </div>
  );
}
