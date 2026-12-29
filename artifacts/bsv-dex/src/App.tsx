import { useEffect, useRef, useState, ReactNode, lazy, Suspense, Component } from "react";
import { Switch, Route, Router as WouterRouter, useLocation, useSearch } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { PinPromptModal } from "@/components/PinPromptModal";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WalletChooserDialog } from "@/components/WalletChooserDialog";
import { OrahWalletDialog } from "@/components/OrahWalletDialog";
import { useWalletModalStore } from "@/store/useWalletModalStore";

import { useAdminAuthStore } from "@/store/useAdminAuthStore";
import { useHandCashStore } from "@/store/useHandCashStore";
import { applyStoredTheme, useThemeStore } from "@/store/useThemeStore";
import { useWalletStore } from "@/store/useWalletStore";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useBsvBalance } from "@/hooks/useBsvBalance";
import { useTxTracker } from "@/hooks/useTxTracker";
import { useInactivityLock } from "@/hooks/useInactivityLock";
import { usePageMeta } from "@/hooks/usePageMeta";
import { getLastTradeRoute } from "@/lib/lastTradeRoute";
import { getNavigationDestination, rememberAppPage } from "@/lib/navigationMemory";
import { resolveReownAccountSync } from "@/lib/reown-account-sync";
import { toast } from "@/hooks/use-toast";
import { githubPreviewLiveUrl } from "@/lib/githubPreviewRoute";
import { GlassMotionController } from "@/components/GlassMotionController";

const AdminLayout  = lazy(() => import("@/components/AdminLayout").then(m => ({ default: m.AdminLayout })));
const MobileLayout = lazy(() => import("@/components/mobile/MobileLayout").then(m => ({ default: m.MobileLayout })));
const MobileTabKeeper = lazy(() => import("@/components/mobile/MobileTabKeeper").then(m => ({ default: m.MobileTabKeeper })));
const Layout = lazy(() => import("@/components/Layout").then(m => ({ default: m.Layout })));

/* ─── Lazy page imports — each becomes its own JS chunk ─── */
const LandingPage  = lazy(() => import("@/pages/Landing").then(m => ({ default: m.LandingPage })));
const ExplorerPage = lazy(() => import("@/pages/Explorer").then(m => ({ default: m.ExplorerPage })));
const Markets      = lazy(() => import("@/pages/Markets").then(m => ({ default: m.Markets })));
const SpotTrading  = lazy(() => import("@/pages/Spot").then(m => ({ default: m.SpotTrading })));
const ExchangePage = lazy(() => import("@/pages/Exchange").then(m => ({ default: m.ExchangePage })));
const FuturesTrading = lazy(() => import("@/pages/Futures").then(m => ({ default: m.FuturesTrading })));
const Portfolio    = lazy(() => import("@/pages/Portfolio").then(m => ({ default: m.Portfolio })));
const WalletPage   = lazy(() => import("@/pages/Wallet"));
const DexHub       = lazy(() => import("@/pages/DexHub").then(m => ({ default: m.DexHub })));
const SwapPage     = lazy(() => import("@/pages/Swap").then(m => ({ default: m.Swap })));
const P2P          = lazy(() => import("@/pages/P2P").then(m => ({ default: m.P2P })));
const Liquidity    = lazy(() => import("@/pages/Liquidity").then(m => ({ default: m.Liquidity })));
const CopyTrading  = lazy(() => import("@/pages/CopyTrading").then(m => ({ default: m.CopyTrading })));
const RevenuePage  = lazy(() => import("@/pages/Revenue"));
const SovereignOverviewPage = lazy(() => import("@/pages/SovereignOverview").then(m => ({ default: m.SovereignOverviewPage })));

async function linkHandCashReceivingAddress(handle: string) {
  const [{ API_BASE }, { saveDerivedAddresses }] = await Promise.all([
    import("@/lib/api"),
    import("@/lib/walletPin"),
  ]);
  const response = await fetch(
    `${API_BASE}/handcash/resolve-handle?handle=${encodeURIComponent(handle)}`,
  );
  if (!response.ok) return;
  const result = await response.json().catch(() => ({}));
  if (typeof result.address !== "string" ||
      !/^[13][a-km-zA-HJ-NP-Z1-9]{25,39}$/.test(result.address)) return;
  // HC-R05: never link a resolved address for a different handle.
  if (typeof result.handle !== "string" ||
      result.handle.toLowerCase() !== handle.toLowerCase()) return;

  const wallet = useWalletStore.getState();
  wallet.setInternalBsvAddress(result.address);
  const ownerAddress = wallet.internalEvmAddress ?? (wallet.network === "evm" ? wallet.address : null);
  if (ownerAddress) saveDerivedAddresses(ownerAddress, { bsv: result.address });
}
const NotFound     = lazy(() => import("@/pages/not-found"));

/* Legal / Info — standalone full-screen pages (no Layout wrapper) */
const TermsOfService  = lazy(() => import("@/pages/TermsOfService").then(m => ({ default: m.TermsOfService })));
const PrivacyPolicy   = lazy(() => import("@/pages/PrivacyPolicy").then(m => ({ default: m.PrivacyPolicy })));
const WhitePaper      = lazy(() => import("@/pages/WhitePaper").then(m => ({ default: m.WhitePaper })));
const FullAudit        = lazy(() => import("@/pages/FullAudit").then(m => ({ default: m.FullAudit })));
const EscrowAudit      = lazy(() => import("@/pages/EscrowAudit").then(m => ({ default: m.EscrowAudit })));
const SupportPage     = lazy(() => import("@/pages/Support").then(m => ({ default: m.SupportPage })));
const TutorialsPage   = lazy(() => import("@/pages/Tutorials").then(m => ({ default: m.TutorialsPage })));
const WebSettings     = lazy(() => import("@/pages/Settings").then(m => ({ default: m.WebSettings })));
const StatusPage      = lazy(() => import("@/pages/StatusPage").then(m => ({ default: m.StatusPage })));

/* Mobile */
const MobileMarkets   = lazy(() => import("@/pages/mobile/MobileMarkets").then(m => ({ default: m.MobileMarkets })));
const MobilePortfolio      = lazy(() => import("@/pages/mobile/MobilePortfolio").then(m => ({ default: m.MobilePortfolio })));
const MobileCoinWallet     = lazy(() => import("@/pages/mobile/MobileCoinWallet").then(m => ({ default: m.MobileCoinWallet })));
const MobileWalletPortfolio = lazy(() => import("@/pages/mobile/MobileWalletPortfolio").then(m => ({ default: m.MobileWalletPortfolio })));
const MobileSettings  = lazy(() => import("@/pages/mobile/MobileSettings").then(m => ({ default: m.MobileSettings })));
const UserApiKeys     = lazy(() => import("@/pages/UserApiKeys").then(m => ({ default: m.UserApiKeys })));
const MobileTrade     = lazy(() => import("@/pages/mobile/MobileTrade").then(m => ({ default: m.MobileTrade })));
const MobileLiquidity = lazy(() => import("@/pages/mobile/MobileLiquidity").then(m => ({ default: m.MobileLiquidity })));
const GenesisLiquidity = lazy(() => import("@/pages/GenesisLiquidity"));
const MobileGenesis    = lazy(() => import("@/pages/mobile/MobileGenesis"));
const KeeperProfile    = lazy(() => import("@/pages/KeeperProfile").then(m => ({ default: m.KeeperProfile })));
const MobileHandCashBridge = lazy(() => import("@/pages/mobile/MobileHandCashBridge").then(m => ({ default: m.MobileHandCashBridge })));
const MobileQRScanner  = lazy(() => import("@/pages/mobile/MobileQRScanner").then(m => ({ default: m.MobileQRScanner })));
const MobileStaking    = lazy(() => import("@/pages/mobile/MobileStaking").then(m => ({ default: m.MobileStaking })));
const PredictionTrading = lazy(() => import("@/pages/Prediction").then(m => ({ default: m.PredictionTrading })));

/* Admin — single chunk group for the whole admin section */
const AdminLogin          = lazy(() => import("@/pages/admin/Login").then(m => ({ default: m.AdminLogin })));
const AdminDashboard      = lazy(() => import("@/pages/admin/Dashboard").then(m => ({ default: m.AdminDashboard })));
const AdminSetupGuide     = lazy(() => import("@/pages/admin/SetupGuide").then(m => ({ default: m.AdminSetupGuide })));
const AdminUsers          = lazy(() => import("@/pages/admin/Users").then(m => ({ default: m.AdminUsers })));
const AdminAdmins         = lazy(() => import("@/pages/admin/Admins").then(m => ({ default: m.AdminAdmins })));
const AdminTradePairs     = lazy(() => import("@/pages/admin/TradePairs").then(m => ({ default: m.AdminTradePairs })));
const AdminApiSettings    = lazy(() => import("@/pages/admin/ApiSettings").then(m => ({ default: m.AdminApiSettings })));
const AdminContractBuilder = lazy(() => import("@/pages/admin/ContractBuilder").then(m => ({ default: m.AdminContractBuilder })));
const AdminThemes         = lazy(() => import("@/pages/admin/Themes").then(m => ({ default: m.AdminThemes })));
const AdminTransactions   = lazy(() => import("@/pages/admin/Transactions").then(m => ({ default: m.AdminTransactions })));
const AdminFeeWallet      = lazy(() => import("@/pages/admin/FeeWallet").then(m => ({ default: m.AdminFeeWallet })));
const AdminBotProfit      = lazy(() => import("@/pages/admin/BotProfit").then(m => ({ default: m.AdminBotProfit })));
const AdminArbBot         = lazy(() => import("@/pages/admin/ArbBot").then(m => ({ default: m.AdminArbBot })));
const AdminSeededPool     = lazy(() => import("@/pages/admin/SeededPool"));
const AdminTreasury       = lazy(() => import("@/pages/admin/Treasury").then(m => ({ default: m.AdminTreasury })));
const AdminSiteSettings   = lazy(() => import("@/pages/admin/SiteSettings").then(m => ({ default: m.AdminSiteSettings })));
const AdminHomeBuilder    = lazy(() => import("@/pages/admin/HomeBuilder").then(m => ({ default: m.AdminHomeBuilder })));
const AdminFeatureFlags   = lazy(() => import("@/pages/admin/FeatureFlags").then(m => ({ default: m.AdminFeatureFlags })));
const AdminSecuritySettings = lazy(() => import("@/pages/admin/SecuritySettings").then(m => ({ default: m.AdminSecuritySettings })));
const AdminFeeConfig      = lazy(() => import("@/pages/admin/FeeConfig").then(m => ({ default: m.AdminFeeConfig })));
const AdminAnnouncements  = lazy(() => import("@/pages/admin/Announcements").then(m => ({ default: m.AdminAnnouncements })));
const AdminEmailInbox     = lazy(() => import("@/pages/admin/EmailInbox").then(m => ({ default: m.AdminEmailInbox })));
const AdminSystemHealth   = lazy(() => import("@/pages/admin/SystemHealth").then(m => ({ default: m.AdminSystemHealth })));
const AdminOperatorGates  = lazy(() => import("@/pages/admin/OperatorGates").then(m => ({ default: m.AdminOperatorGates })));
const AdminLiquidityBot   = lazy(() => import("@/pages/admin/LiquidityBot").then(m => ({ default: m.AdminLiquidityBot })));
const AdminCopyVault      = lazy(() => import("@/pages/admin/CopyVaultAdmin").then(m => ({ default: m.AdminCopyVault })));
const AdminPrediction     = lazy(() => import("@/pages/admin/PredictionAdmin"));
const AdminTradingView    = lazy(() => import("@/pages/admin/TradingViewAdmin").then(m => ({ default: m.AdminTradingView })));
const AdminLogsPage          = lazy(() => import("@/pages/admin/AdminLogs").then(m => ({ default: m.AdminLogsPage })));
const AdminLEIncome          = lazy(() => import("@/pages/admin/LEIncome").then(m => ({ default: m.AdminLEIncome })));
const AdminProfits           = lazy(() => import("@/pages/admin/Profits").then(m => ({ default: m.AdminProfits })));
const AdminFinanceHistory    = lazy(() => import("@/pages/admin/FinanceHistory").then(m => ({ default: m.AdminFinanceHistory })));
const AdminSupportSettings   = lazy(() => import("@/pages/admin/SupportSettings").then(m => ({ default: m.AdminSupportSettings })));
const AdminSupportInbox      = lazy(() => import("@/pages/admin/SupportInbox").then(m => ({ default: m.AdminSupportInbox })));
const AdminSupportChats      = lazy(() => import("@/pages/admin/SupportChats").then(m => ({ default: m.AdminSupportChats })));
const SupportThreadPage      = lazy(() => import("@/pages/SupportThread").then(m => ({ default: m.SupportThread })));
const AdminApiMonitor        = lazy(() => import("@/pages/admin/ApiMonitor").then(m => ({ default: m.ApiMonitor })));
const AdminTradeAnalytics    = lazy(() => import("@/pages/admin/TradeAnalytics").then(m => ({ default: m.AdminTradeAnalytics })));
const AdminWithdrawals       = lazy(() => import("@/pages/admin/Withdrawals").then(m => ({ default: m.AdminWithdrawals })));
const AdminStripeOrders      = lazy(() => import("@/pages/admin/StripeOrders").then(m => ({ default: m.AdminStripeOrders })));
const AdminIntegrations      = lazy(() => import("@/pages/admin/Integrations").then(m => ({ default: m.AdminIntegrations })));
const AdminMintBurn          = lazy(() => import("@/pages/admin/MintBurn").then(m => ({ default: m.AdminMintBurn })));
const AdminLedgerManager     = lazy(() => import("@/pages/admin/LedgerManager").then(m => ({ default: m.AdminLedgerManager })));
const AdminDbSync            = lazy(() => import("@/pages/admin/DbSync").then(m => ({ default: m.AdminDbSync })));
const AdminCexConnections    = lazy(() => import("@/pages/admin/CexConnections").then(m => ({ default: m.AdminCexConnections })));
const AdminDiagnostics       = lazy(() => import("@/pages/admin/Diagnostics"));
const AdminBsvIntents        = lazy(() => import("@/pages/admin/BsvIntents").then(m => ({ default: m.AdminBsvIntents })));
const AdminApiServerControl  = lazy(() => import("@/pages/admin/ApiServerControl").then(m => ({ default: m.ApiServerControl })));
const AdminStatusPage        = lazy(() => import("@/pages/admin/AdminStatus").then(m => ({ default: m.AdminStatusPage })));

/* ─── Error Boundary — catches render errors, shows friendly fallback ─── */
class AppErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error };
  }
  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error("[OrahDEX] Render error:", error, info.componentStack);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-background text-foreground p-8">
          <div className="text-center max-w-md">
            <div className="w-16 h-16 rounded-full bg-red-500/10 border border-red-500/30 flex items-center justify-center mx-auto mb-4">
              <span className="text-xl font-black text-red-400" aria-hidden="true">!</span>
            </div>
            <h1 className="text-xl font-bold mb-2">Something went wrong</h1>
            <p className="text-muted-foreground text-sm mb-6">
              {this.state.error?.message ?? "An unexpected error occurred."}
            </p>
            <button
              onClick={() => { this.setState({ hasError: false, error: null }); window.location.reload(); }}
              className="px-5 py-2.5 bg-primary text-primary-foreground rounded-lg font-semibold text-sm hover:brightness-110 transition-all"
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/* ─── QueryClient — aggressive caching + smart retry with exponential back-off ─── */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        // 4xx errors (bad request, auth, not found) will not self-heal — skip retries
        const status = (error as { status?: number })?.status;
        if (status !== undefined && status >= 400 && status < 500) return false;
        // Network failures and 5xx get up to 3 retries
        return failureCount < 3;
      },
      retryDelay: (attempt) =>
        // Exponential back-off: 1 s → 2 s → 4 s, capped at 30 s, with ±500 ms jitter
        Math.min(1_000 * 2 ** attempt + Math.random() * 500, 30_000),
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,   // Re-fetch stale data automatically when API comes back
      staleTime: 30_000,          // 30 s — data considered fresh; no re-fetch during this window
      gcTime: 5 * 60_000,         // 5 min — keep unused data in memory cache
    },
  },
});

/* ─── Skeleton shown while a lazy chunk is downloading ─── */
function PageSkeleton() {
  return (
    <div className="flex-1 flex flex-col gap-3 p-4 animate-pulse">
      {/* Top bar skeleton */}
      <div className="flex items-center gap-2 mb-1">
        <div className="h-7 w-28 rounded-lg bg-muted/40" />
        <div className="h-5 w-16 rounded-md bg-muted/30" />
        <div className="ml-auto h-5 w-20 rounded-md bg-muted/30" />
      </div>
      {/* Chart area */}
      <div className="h-48 rounded-xl bg-muted/25 relative overflow-hidden">
        <div className="absolute inset-0 bg-gradient-to-r from-transparent via-muted/10 to-transparent -translate-x-full animate-[shimmer_1.4s_infinite]" />
      </div>
      {/* Two columns */}
      <div className="flex gap-3">
        <div className="flex-1 flex flex-col gap-2">
          {[1,2,3,4].map(i => (
            <div key={i} className="h-8 rounded-lg bg-muted/25" />
          ))}
        </div>
        <div className="flex-1 flex flex-col gap-2">
          {[1,2,3,4].map(i => (
            <div key={i} className="h-8 rounded-lg bg-muted/20" />
          ))}
        </div>
      </div>
      {/* Bottom row */}
      <div className="flex gap-2 mt-1">
        <div className="flex-1 h-10 rounded-xl bg-primary/10" />
        <div className="flex-1 h-10 rounded-xl bg-muted/20" />
      </div>
    </div>
  );
}

function RequireAdminAuth({ children }: { children: ReactNode }) {
  const { isAuthenticated, restoreSession } = useAdminAuthStore();
  const [location, navigate] = useLocation();
  const [checkingSession, setCheckingSession] = useState(!isAuthenticated);

  useEffect(() => {
    if (isAuthenticated) {
      setCheckingSession(false);
      return;
    }
    let active = true;
    setCheckingSession(true);
    void restoreSession().finally(() => {
      if (active) setCheckingSession(false);
    });
    return () => { active = false; };
  }, [isAuthenticated, restoreSession]);

  useEffect(() => {
    if (!checkingSession && !isAuthenticated) {
      const redirect = location && location !== "/admin/login" ? `?redirect=${encodeURIComponent(location)}` : "";
      navigate(`/admin/login${redirect}`);
    }
  }, [checkingSession, isAuthenticated, location, navigate]);

  if (checkingSession || !isAuthenticated) return null;
  return <>{children}</>;
}

function RedirectTo({ href }: { href: string }) {
  const [, navigate] = useLocation();
  useEffect(() => { navigate(href, { replace: true }); }, []);
  return null;
}

/* Tiny helper to keep route definitions DRY */
function AdminRoute({ children }: { children: ReactNode }) {
  return (
    <RequireAdminAuth>
      <Suspense fallback={<PageSkeleton />}>
        <AdminLayout>
          <Suspense fallback={<PageSkeleton />}>{children}</Suspense>
        </AdminLayout>
      </Suspense>
    </RequireAdminAuth>
  );
}

function Router() {
  const isMobile = useIsMobile();
  const [location] = useLocation();
  const search = useSearch();
  useEffect(() => { rememberAppPage(location, search); }, [location, search]);
  usePageMeta();

  const { refresh: refreshBsvBalance } = useBsvBalance();
  const balanceRefreshKey = useWalletStore((s) => s.balanceRefreshKey);
  useTxTracker();

  // Auto-lock wallet after 10 minutes of inactivity — emits "orahdex:wallet-lock"
  useInactivityLock();

  useEffect(() => {
    if (balanceRefreshKey > 0) refreshBsvBalance();
  }, [balanceRefreshKey, refreshBsvBalance]);

  useEffect(() => {
    applyStoredTheme();

    const eth = (window as any).ethereum;

    const { network, address, disconnect, provider: storedProvider } = useWalletStore.getState();
    // Skip the injected-wallet liveness check for:
    //   • orah-wallet → in-app self-custodial wallet, address derived locally
    //                   from the PIN/passkey secret — never depends on window.ethereum
    //   • reown → WalletConnect session managed by AppKit; window.ethereum may
    //             belong to a completely different injected wallet (e.g. MetaMask
    //             desktop) whose eth_accounts would overwrite the WC address.
    if (network === "evm" && storedProvider !== "orah-wallet" && storedProvider !== "reown") {
      if (!eth) {
        disconnect();
      } else {
        eth.request({ method: "eth_accounts" })
          .then(async (accounts: string[]) => {
            if (!accounts?.length) {
              disconnect();
            } else if (accounts[0] && accounts[0].toLowerCase() !== address?.toLowerCase()) {
              // Always sync — even if we have an old stored address from a different account
              const chainHex: string = await eth.request({ method: "eth_chainId" });
              useWalletStore.getState().connect({
                address: accounts[0], provider: "metamask", network: "evm",
                chainId: parseInt(chainHex, 16),
              });
            }
          })
          .catch(() => disconnect());
      }
    }

    const onAccountsChanged = async (accounts: string[]) => {
      const { provider: p } = useWalletStore.getState();
      // Orah Wallet and Reown/WalletConnect are self-contained — their addresses
      // must not be overwritten by window.ethereum accountsChanged events.
      // For Reown: some mobile wallets emit accountsChanged on the injected
      // provider when the WC session switches chains, which would silently
      // swap the user's identity if we do not guard here.
      if (p === "orah-wallet") return;
      if (p === "reown") return;
      if (!accounts.length) {
        useWalletStore.getState().disconnect();
      } else {
        const chainHex: string = await eth.request({ method: "eth_chainId" }).catch(() => "0x1");
        const chainId = parseInt(chainHex, 16);
        useWalletStore.getState().connect({ address: accounts[0], provider: p ?? "metamask", network: "evm", chainId });
        const { fetchEvmBalance } = await import("@/lib/reown").catch(() => ({ fetchEvmBalance: async () => null }));
        const bal = await fetchEvmBalance(accounts[0], chainId);
        if (bal !== null) useWalletStore.getState().setBalance(bal);
      }
    };

    const onChainChanged = async (chainHex: string) => {
      const { address: addr, provider: p } = useWalletStore.getState();
      // This listener belongs to window.ethereum. Reown/WalletConnect has its
      // own connector-scoped chain listener in usePairNetworkSync; an unrelated
      // injected wallet must not overwrite that selected session's chain.
      if (!addr || p === "orah-wallet" || p === "reown") return;
      const chainId = parseInt(chainHex, 16);
      useWalletStore.getState().setBalance(null);
      useWalletStore.getState().connect({ address: addr, provider: p ?? "metamask", network: "evm", chainId });
      const { fetchEvmBalance } = await import("@/lib/reown").catch(() => ({ fetchEvmBalance: async () => null }));
      const bal = await fetchEvmBalance(addr, chainId);
      if (bal !== null) useWalletStore.getState().setBalance(bal);
    };

    if (eth) {
      eth.on?.("accountsChanged", onAccountsChanged);
      eth.on?.("chainChanged", onChainChanged);
    }

    return () => {
      if (eth) {
        eth.removeListener?.("accountsChanged", onAccountsChanged);
        eth.removeListener?.("chainChanged", onChainChanged);
      }
    };
  }, []);

  // Single Reown account subscription — syncs AppKit connected wallet to walletStore
  useEffect(() => {
    let unsub: (() => void) | undefined;

    import("@/lib/reown-appkit").then(async ({ subscribeReownAccount, restoreWalletSessionSilently }) => {
      // After refresh, silently restore a still-valid Reown session before
      // subscribing: subscribing first fires a disconnected callback that
      // would clear the persisted wallet. Restore only runs when the user
      // was connected via Reown (an intentional disconnect clears that),
      // and only reconnects already-authorized connectors, so no wallet
      // app popup/deeplink occurs on load.
      let restoreUnavailable = false;
      if (useWalletStore.getState().provider === "reown") {
        const status = await restoreWalletSessionSilently(
          useWalletStore.getState().address,
        ).catch(() => "unavailable" as const);
        // Transient restore failure (AppKit not ready in time) must not wipe
        // the persisted wallet on the first disconnected callback; an
        // expired/revoked session ("no-session") still clears normally.
        restoreUnavailable = status === "unavailable";
      }
      unsub = subscribeReownAccount((address, chainId, isSocialOrEmail) => {
        if (address) {
          const { provider, address: storedAddress } = useWalletStore.getState();
          const handCashLinkedAlongsideEvm = provider === "handcash"
            && localStorage.getItem("orahdex-handcash-link-only") === "1";
          // The subscription resolves the active signer's live chain. A saved
          // network preference must not override it after a wallet handoff.
          const resolved = resolveReownAccountSync({
            provider,
            storedAddress,
            incomingAddress: address,
            incomingChainId: chainId,
            storedChainPreference: null,
            handCashLinkedAlongsideEvm,
          });
          if (!resolved) return;

          // AppKit reports the live connected signer. Sync account changes too,
          // so an old persisted address cannot block a newly selected wallet.
          // Orders still require a fresh account-and-chain check before submit.
          if (!provider && isSocialOrEmail) {
            useWalletModalStore.getState().openOrahWallet();
          }
          useWalletStore.getState().connect({
            address: resolved.address,
            provider: "reown",
            network: "evm",
            chainId: resolved.chainId,
          });
        } else {
          if (restoreUnavailable) {
            restoreUnavailable = false;
          } else if (useWalletStore.getState().provider === "reown") {
            useWalletStore.getState().disconnect();
          }
        }
      });
    }).catch(() => {});
    return () => { unsub?.(); };
  }, []);

  // ── Restore HandCash as a primary wallet or linked BSV address ────────────
  // Keep the EVM connection selected when HandCash was linked from the BSV row.
  useEffect(() => {
    const hc = useHandCashStore.getState();
    if (hc.authToken && hc.profile) {
      const wallet = useWalletStore.getState();
      const hasEvmWallet = wallet.network === "evm" && !!wallet.address;
      const linkOnly = localStorage.getItem("orahdex-handcash-link-only") === "1" || hasEvmWallet;
      if (linkOnly) {
        localStorage.setItem("orahdex-handcash-link-only", "1");
        void linkHandCashReceivingAddress(hc.profile.handle).catch(() => {});
      } else {
        useWalletStore.getState().connect({
          address:  `$${hc.profile.handle}`,
          provider: "handcash",
          network:  "bsv",
        });
      }
      hc.fetchBalance();
    }
  }, []);

  // ── HandCash OAuth callback — runs once on mount ─────────────────────────
  // HandCash redirects back to the app with ?authToken=<token> after the user
  // authorises.  We read it, fetch the profile, store it, then clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hcToken = params.get("authToken");
    if (!hcToken) return;
    // HC-01: accept the callback only when it echoes the exact
    // single-use state this browser generated for this connect
    // attempt within the last 10 minutes. An unsolicited or replayed
    // ?authToken= link must not connect/link someone else's account.
    // The pending record is consumed before any check, so it can
    // never be reused; future timestamps are rejected.
    const pendingRaw = localStorage.getItem("orahdex-handcash-pending");
    localStorage.removeItem("orahdex-handcash-pending");
    let pending: { state?: unknown; issuedAt?: unknown } | null = null;
    try { pending = pendingRaw ? JSON.parse(pendingRaw) : null; } catch { pending = null; }
    // HC-02: a legacy plain-timestamp pending marker (pre-state
    // builds) parses as a number, has no state, and is rejected —
    // there is no legacy fallback resolver for callback binding.
    const callbackState = params.get("state");
    const now = Date.now();
    const stateBound =
      !!pending &&
      typeof pending.state === "string" &&
      /^[A-Za-z0-9_-]{43,64}$/.test(pending.state) &&
      typeof pending.issuedAt === "number" &&
      Number.isFinite(pending.issuedAt) &&
      pending.issuedAt <= now + 60 * 1000 &&
      now - pending.issuedAt <= 10 * 60 * 1000 &&
      callbackState === pending.state;
    if (!stateBound) {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("authToken");
      cleanUrl.searchParams.delete("state");
      window.history.replaceState({}, "", cleanUrl.toString());
      toast({
        title: "HandCash connection ignored",
        description: "Start the HandCash connection from the wallet menu so we can verify it was you.",
        variant: "destructive",
      });
      return;
    }
    // Remove the credential before any API call or navigation can expose it.
    const callbackUrl = new URL(window.location.href);
    callbackUrl.searchParams.delete("authToken");
    callbackUrl.searchParams.delete("state");
    window.history.replaceState({}, "", callbackUrl.toString());

    (async () => {
      try {
        const { API_BASE } = await import("@/lib/api");
        const res = await fetch(`${API_BASE}/handcash/profile`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ authToken: hcToken }),
        });
        if (!res.ok) {
          const failure = await res.json().catch(() => null);
          // Show only server-owned connection messages, not arbitrary provider errors.
          const knownCodes = [
            "HANDCASH_ACCESS_REJECTED", "HANDCASH_RATE_LIMITED",
            "HANDCASH_PROVIDER_UNAVAILABLE", "HANDCASH_PROFILE_INVALID",
            "HANDCASH_CONNECTION_FAILED", "HANDCASH_PERMISSION_MISSING",
            "HANDCASH_CREDENTIAL_PAIR_INCOMPLETE",
          ];
          throw new Error(
            knownCodes.includes(failure?.code) && typeof failure?.error === "string"
              ? failure.error
              : res.status === 503
                ? "HandCash is not configured or available on this server. The server app ID and secret need checking."
                : "Could not verify your HandCash connection. The server returned an error; this does not mean you declined approval.",
          );
        }
        if (res.ok) {
          const profile = await res.json();
          useHandCashStore.getState().setAuth(hcToken, profile);
          const wallet = useWalletStore.getState();
          const hasEvmWallet = wallet.network === "evm" && !!wallet.address;
          const linkOnly = localStorage.getItem("orahdex-handcash-link-only") === "1" || hasEvmWallet;
          if (linkOnly) {
            localStorage.setItem("orahdex-handcash-link-only", "1");
            await linkHandCashReceivingAddress(profile.handle);
          } else {
            localStorage.removeItem("orahdex-handcash-link-only");
            wallet.connect({
              address:  `$${profile.handle}`,
              provider: "handcash",
              network:  "bsv",
            });
          }
          // Kick off balance fetch in background
          useHandCashStore.getState().fetchBalance();
        }
      } catch (error) {
        toast({
          title: "HandCash connection failed",
          description: error instanceof Error ? error.message : "Please reconnect to HandCash.",
          variant: "destructive",
        });
      }

      // Clean the authToken param from the URL
      const url = new URL(window.location.href);
      url.searchParams.delete("authToken");
      window.history.replaceState({}, "", url.toString());
    })();
  }, []);

  return (
    <Switch>
      {/* ── Admin login ── */}
      <Route path="/admin/login">
        <Suspense fallback={<PageSkeleton />}><AdminLogin /></Suspense>
      </Route>

      {/* ── Admin panel routes ── */}
      <Route path="/admin">         <AdminRoute><AdminDashboard /></AdminRoute></Route>
      <Route path="/admin/setup">   <AdminRoute><AdminSetupGuide /></AdminRoute></Route>
      <Route path="/admin/users">   <AdminRoute><AdminUsers /></AdminRoute></Route>
      <Route path="/admin/admins">  <AdminRoute><AdminAdmins /></AdminRoute></Route>
      <Route path="/admin/pairs">   <AdminRoute><AdminTradePairs /></AdminRoute></Route>
      <Route path="/admin/api">     <AdminRoute><AdminApiSettings /></AdminRoute></Route>
      <Route path="/admin/contracts"><AdminRoute><AdminContractBuilder /></AdminRoute></Route>
      <Route path="/admin/themes">  <AdminRoute><AdminThemes /></AdminRoute></Route>
      <Route path="/admin/transactions"><AdminRoute><AdminTransactions /></AdminRoute></Route>

      <Route path="/admin/withdrawals"><AdminRoute><AdminWithdrawals /></AdminRoute></Route>
      <Route path="/admin/stripe-orders"><AdminRoute><AdminStripeOrders /></AdminRoute></Route>
      <Route path="/admin/ledger">    <AdminRoute><AdminLedgerManager /></AdminRoute></Route>
      <Route path="/admin/db-sync">   <AdminRoute><AdminDbSync /></AdminRoute></Route>
      <Route path="/admin/treasury">  <AdminRoute><AdminTreasury /></AdminRoute></Route>
      <Route path="/admin/mint-burn"><AdminRoute><AdminMintBurn /></AdminRoute></Route>
      <Route path="/admin/fee-wallet"><AdminRoute><AdminFeeWallet /></AdminRoute></Route>
      <Route path="/admin/bot-profit"><AdminRoute><AdminBotProfit /></AdminRoute></Route>
      <Route path="/admin/arb-bot">  <AdminRoute><AdminArbBot /></AdminRoute></Route>
      <Route path="/admin/seeded-pool"> <AdminRoute><AdminSeededPool /></AdminRoute></Route>
      <Route path="/admin/site">    <AdminRoute><AdminSiteSettings /></AdminRoute></Route>
      <Route path="/admin/home">    <AdminRoute><AdminHomeBuilder /></AdminRoute></Route>
      <Route path="/admin/features"><AdminRoute><AdminFeatureFlags /></AdminRoute></Route>
      <Route path="/admin/security"><AdminRoute><AdminSecuritySettings /></AdminRoute></Route>
      <Route path="/admin/fees">    <AdminRoute><AdminFeeConfig /></AdminRoute></Route>
      <Route path="/admin/announcements"><AdminRoute><AdminAnnouncements /></AdminRoute></Route>
      <Route path="/admin/mail">          <AdminRoute><AdminEmailInbox /></AdminRoute></Route>
      <Route path="/admin/integrations"> <AdminRoute><AdminIntegrations /></AdminRoute></Route>
      <Route path="/admin/health">    <AdminRoute><AdminSystemHealth /></AdminRoute></Route>
      <Route path="/admin/operator-gates"><AdminRoute><AdminOperatorGates /></AdminRoute></Route>
      <Route path="/admin/liquidity"> <AdminRoute><AdminLiquidityBot /></AdminRoute></Route>
      <Route path="/admin/copy-vaults"><AdminRoute><AdminCopyVault /></AdminRoute></Route>
      <Route path="/admin/prediction"><AdminRoute><AdminPrediction /></AdminRoute></Route>
      <Route path="/admin/tradingview"><AdminRoute><AdminTradingView /></AdminRoute></Route>
      <Route path="/admin/logs">        <AdminRoute><AdminLogsPage /></AdminRoute></Route>
      <Route path="/admin/support">         <AdminRoute><AdminSupportSettings /></AdminRoute></Route>
      <Route path="/admin/support/inbox">  <AdminRoute><AdminSupportInbox /></AdminRoute></Route>
      <Route path="/admin/support/chats">  <AdminRoute><AdminSupportChats /></AdminRoute></Route>
      <Route path="/admin/api-monitor"><AdminRoute><AdminApiMonitor /></AdminRoute></Route>
      <Route path="/admin/trade-analytics"><AdminRoute><AdminTradeAnalytics /></AdminRoute></Route>
      <Route path="/admin/le-income">     <AdminRoute><AdminLEIncome /></AdminRoute></Route>
      <Route path="/admin/profits">      <AdminRoute><AdminProfits /></AdminRoute></Route>
      <Route path="/admin/finance-history"><AdminRoute><AdminFinanceHistory /></AdminRoute></Route>
      <Route path="/admin/cex-connections"><AdminRoute><AdminCexConnections /></AdminRoute></Route>
      <Route path="/admin/diagnostics">   <AdminRoute><AdminDiagnostics /></AdminRoute></Route>
      <Route path="/admin/bsv-intents">  <AdminRoute><AdminBsvIntents /></AdminRoute></Route>
      <Route path="/admin/server-control"><AdminRoute><AdminApiServerControl /></AdminRoute></Route>
      <Route path="/admin/status">        <AdminRoute><AdminStatusPage /></AdminRoute></Route>

      {/* ── Landing page ── */}
      <Route path="/home">
        <Suspense fallback={<PageSkeleton />}><LandingPage /></Suspense>
      </Route>

      {/* Provider quote comparison; exact network is encoded after selection. */}
      <Route path="/exchange">
        <Suspense fallback={<PageSkeleton />}><ExchangePage /></Suspense>
      </Route>
      <Route path="/exchange/:pair">
        <Suspense fallback={<PageSkeleton />}><ExchangePage /></Suspense>
      </Route>

      {/* ── Root: landing page ── */}
      <Route path="/">
        <Suspense fallback={<PageSkeleton />}><LandingPage /></Suspense>
      </Route>

      {/* ── Redirects ── */}
      <Route path="/nft"><RedirectTo href="/markets" /></Route>
      <Route path="/spot"><RedirectTo href={getLastTradeRoute()} /></Route>
      <Route path="/trade"><RedirectTo href={getLastTradeRoute()} /></Route>
      <Route path="/futures"><RedirectTo href={getNavigationDestination("/futures")} /></Route>

      {/* ── Standalone legal / info pages (no nav wrapper) ── */}
      <Route path="/status">
        <Suspense fallback={<PageSkeleton />}><StatusPage /></Suspense>
      </Route>
      <Route path="/terms">
        <Suspense fallback={<PageSkeleton />}><TermsOfService /></Suspense>
      </Route>
      <Route path="/privacy">
        <Suspense fallback={<PageSkeleton />}><PrivacyPolicy /></Suspense>
      </Route>
      <Route path="/whitepaper">
        <Suspense fallback={<PageSkeleton />}><WhitePaper /></Suspense>
      </Route>
      <Route path="/full-audit">
        <Suspense fallback={<PageSkeleton />}><FullAudit /></Suspense>
      </Route>
      <Route path="/escrow-audit">
        <Suspense fallback={<PageSkeleton />}><EscrowAudit /></Suspense>
      </Route>
      <Route path="/support">
        <Suspense fallback={<PageSkeleton />}><SupportPage /></Suspense>
      </Route>
      <Route path="/tutorials">
        <Suspense fallback={<PageSkeleton />}><TutorialsPage /></Suspense>
      </Route>
      <Route path="/support/thread/:id">
        {(params) => (
          <Suspense fallback={<PageSkeleton />}>
            <SupportThreadPage ticketId={params.id ?? "0"} />
          </Suspense>
        )}
      </Route>

      {/* ── Mobile layout ── */}
      {isMobile && (
        <Route>
          <Suspense fallback={<PageSkeleton />}>
          <MobileLayout>
            <Suspense fallback={<PageSkeleton />}>
              <MobileTabKeeper />
            </Suspense>
          </MobileLayout>
          </Suspense>
        </Route>
      )}

      {/* ── Desktop layout ── */}
      {!isMobile && (
        <Route>
          <Suspense fallback={<PageSkeleton />}>
            <Layout>
              <Suspense fallback={<PageSkeleton />}>
                <Switch>
                  <Route path="/explorer"      component={ExplorerPage} />
                  <Route path="/markets"        component={Markets} />
                  <Route path="/trade/:symbol"  component={SpotTrading} />
                  <Route path="/futures/:symbol" component={FuturesTrading} />
                  <Route path="/dex"            component={DexHub} />
                  <Route path="/swap"           component={SwapPage} />
                  <Route path="/liquidity"      component={Liquidity} />
                  <Route path="/genesis"        component={GenesisLiquidity} />
                  <Route path="/p2p"            component={P2P} />
                  <Route path="/bridge"><RedirectTo href="/swap" /></Route>
                  <Route path="/copy"           component={CopyTrading} />
                  <Route path="/fees"           component={RevenuePage} />
                  <Route path="/keeper"         component={KeeperProfile} />
                  <Route path="/wallet">{() => <WalletPage />}</Route>
                  <Route path="/portfolio"      component={Portfolio} />
                  <Route path="/portfolio/:coin">
                    {(params) => <MobileCoinWallet coin={params.coin ?? "BTC"} />}
                  </Route>
                  <Route path="/staking"        component={MobileStaking} />
                  <Route path="/prediction"     component={PredictionTrading} />
                  <Route path="/sovereign"      component={SovereignOverviewPage} />
                  <Route path="/settings"           component={WebSettings} />
                  <Route path="/settings/api-keys" component={UserApiKeys} />
                  <Route component={NotFound} />
                </Switch>
              </Suspense>
            </Layout>
          </Suspense>
        </Route>
      )}
    </Switch>
  );
}

function AppContent() {
  // No wallet signature is ever requested on page load/refresh. Internal
  // BSV/EVM provisioning and account reads sign only from explicit user
  // actions (see provisionInternalBsvWallet / sign-once orders UI).

  return (
    <>
      <GlassMotionController />
      <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
        <GithubPreviewRouter />
      </WouterRouter>
      <Toaster />
      <PinPromptModal />
      {/* Wallet chooser — always mounted so it works across all layouts */}
      <WalletChooserDialog />
      {/* OrahWallet passkey dialog — opens after social/email login */}
      <OrahWalletDialogGlobal />
    </>
  );
}

function GithubPreviewRouter() {
  const [location] = useLocation();
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  const liveUrl = githubPreviewLiveUrl(window.location.hostname, `${base}${location}`, import.meta.env.BASE_URL);
  useEffect(() => {
    if (liveUrl) window.location.replace(liveUrl);
  }, [liveUrl]);
  return liveUrl ? null : <Router />;
}

function OrahWalletDialogGlobal() {
  const isOpen = useWalletModalStore((s) => s.isOrahWalletOpen);
  const close  = useWalletModalStore((s) => s.closeOrahWallet);
  return <OrahWalletDialog open={isOpen} onClose={close} />;
}

function App() {
  return (
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <AppContent />
        </TooltipProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  );
}

export default App;
