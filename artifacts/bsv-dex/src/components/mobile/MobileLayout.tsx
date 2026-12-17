import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { BarChart2, Briefcase, Settings, ArrowRightLeft, Layers, Sun, Moon, MonitorSmartphone, Circle, MessageCircle, QrCode, Image, Target, TrendingUp, Copy, Waves, Users, Wallet, Flame, Blocks, BookOpen, Bell, Plus, X } from "lucide-react";

import { BrandLogo } from "@/components/BrandLogo";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { useWalletStore } from "@/store/useWalletStore";
import { WalletOptionsDropdown } from "@/components/WalletOptionsDropdown";
import { useThemeStore, type Theme } from "@/store/useThemeStore";
import { ChatWidget } from "@/components/ChatWidget";
import { getNavigationDestination } from "@/lib/navigationMemory";
import { GlassMotionToggle } from "@/components/GlassMotionController";
import { useNotificationStore } from "@/store/useNotificationStore";

const NAV_TABS = [
  { path: "/swap",                       matchPrefix: "/swap",       label: "Exchange",   Icon: Waves },
  { path: "/trade",                      matchPrefix: "/trade",      label: "Trade",      Icon: ArrowRightLeft },
  { path: "/futures",                   matchPrefix: "/futures",    label: "Futures",    Icon: TrendingUp },
  { path: "/prediction",                 matchPrefix: "/prediction", label: "Predict",    Icon: Target },
  { path: "/markets",                    matchPrefix: "/markets",    label: "Markets",    Icon: BarChart2 },
  { path: "/explorer",                   matchPrefix: "/explorer",   label: "Explorer",   Icon: Blocks },
  { path: "/staking",                    matchPrefix: "/staking",    label: "Stake",      Icon: Flame },
  { path: "/dex",                        matchPrefix: "/dex",        label: "Mkt Hub",    Icon: Layers },
  { path: "/nft",                        matchPrefix: "/nft",        label: "NFT",        Icon: Image },
  { path: "/p2p",                        matchPrefix: "/p2p",         label: "P2P",        Icon: Users },
  { path: "/copy",                       matchPrefix: "/copy",       label: "Copy Trade", Icon: Copy },
  { path: "/wallet",                     matchPrefix: "/wallet",     label: "Wallet",     Icon: Briefcase },
  { path: "/settings",                   matchPrefix: "/settings",   label: "Settings",   Icon: Settings },
  { path: "/tutorials",                  matchPrefix: "/tutorials",  label: "Guides",     Icon: BookOpen },
];

const PRIMARY_NAV_TABS = NAV_TABS.slice(0, 4);
const MORE_NAV_TABS = NAV_TABS.slice(4);
const MORE_NAV_DESCRIPTIONS: Record<string, string> = {
  "/markets": "Browse live prices and trading pairs",
  "/explorer": "Inspect blocks and on-chain activity",
  "/staking": "Explore staking options and rewards",
  "/dex": "Discover tokens and decentralized markets",
  "/nft": "Browse digital collectibles",
  "/p2p": "Trade directly with other users",
  "/copy": "Follow copy-trading strategies",
  "/wallet": "Manage wallets and assets",
  "/settings": "Manage app preferences",
  "/tutorials": "Learn how to use OrahDEX",
};

const THEME_CYCLE: Theme[] = ["dark", "light", "amoled", "system"];

const THEME_META: Record<Theme, { icon: React.ComponentType<{ size: number; className?: string }>; label: string }> = {
  dark:   { icon: Moon,              label: "Dark"   },
  light:  { icon: Sun,               label: "Light"  },
  amoled: { icon: Circle,            label: "AMOLED" },
  system: { icon: MonitorSmartphone, label: "System" },
};

export function MobileLayout({ children }: { children: React.ReactNode }) {
  const [location, navigate] = useLocation();
  const { open: openWallet } = useWalletModalStore();
  const { address } = useWalletStore();
  const { theme, setTheme } = useThemeStore();
  const unreadNotifications = useNotificationStore((s) => s.notifications.filter((notification) => !notification.read).length);
  const [chatOpen, setChatOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    const handler = () => setChatOpen(true);
    window.addEventListener("mobile:openChat", handler);
    return () => window.removeEventListener("mobile:openChat", handler);
  }, []);

  /* Sync Reown AppKit modal theme whenever OrahDEX theme changes on mobile */
  useEffect(() => {
    import("@/lib/reown-appkit").then(({ syncReownTheme }) => {
      syncReownTheme(theme as "dark" | "light" | "amoled" | "system");
    }).catch(() => {});
  }, [theme]);

  const isActive = (tab: { matchPrefix: string }) => {
    if (location === "/" && tab.matchPrefix === "/markets") return true;
    return location.startsWith(tab.matchPrefix);
  };

  const moreTabActive = MORE_NAV_TABS.some(isActive);
  useEffect(() => { setMoreOpen(false); }, [location]);
  useEffect(() => {
    if (!moreOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [moreOpen]);

  const cycleTheme = () => {
    const idx = THEME_CYCLE.indexOf(theme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    setTheme(next);
  };

  const { icon: ThemeIcon, label: themeLabel } = THEME_META[theme];

  return (
    <div className="mobile-app-shell relative flex flex-col h-full bg-background overflow-hidden">

      <div className="glass-nav relative z-50 shrink-0">
        <div className="flex items-center h-12">
          <button
            onClick={() => navigate("/swap")}
            className="flex items-center h-full px-2 active:opacity-70 transition-opacity shrink-0"
          >
            <BrandLogo textSize="text-2xl" suffix={location.startsWith("/nft") ? "NFT" : "DEX"} />
          </button>

          <button
            onClick={cycleTheme}
            title={`Theme: ${themeLabel}`}
            className="ml-auto w-9 h-9 flex items-center justify-center rounded-xl bg-secondary/60 text-muted-foreground active:bg-secondary transition-colors shrink-0 mr-2"
          >
            <ThemeIcon size={18} className="text-foreground/80" />
          </button>

          <GlassMotionToggle />

          <button
            onClick={() => navigate("/qr-scan")}
            title="QR Scanner"
            className="w-9 h-9 flex items-center justify-center rounded-xl bg-secondary/60 text-muted-foreground active:bg-secondary transition-colors shrink-0 mr-1.5"
          >
            <QrCode size={17} className="text-foreground/80" />
          </button>

          {location.startsWith("/trade") && (
            <button
              onClick={() => window.dispatchEvent(new Event("orahdex:open-mobile-notifications"))}
              title="Notifications"
              aria-label={`Open notifications${unreadNotifications ? `, ${unreadNotifications} unread` : ""}`}
              className="relative w-9 h-9 flex items-center justify-center rounded-xl text-muted-foreground active:bg-secondary transition-colors shrink-0 mr-1"
            >
              <Bell size={17} className="text-foreground/80" />
              {unreadNotifications > 0 && (
                <span className="absolute top-1 right-1 min-w-3.5 h-3.5 px-0.5 rounded-full bg-primary text-primary-foreground text-[8px] font-bold flex items-center justify-center leading-none">
                  {unreadNotifications > 9 ? "9+" : unreadNotifications}
                </span>
              )}
            </button>
          )}

          <div className="shrink-0 pr-3">
            {address ? (
              <WalletOptionsDropdown compact />
            ) : (
              <button
                onClick={() => openWallet()}
                className="flex items-center gap-1.5 bg-gradient-to-r from-red-500 to-primary text-white px-3.5 py-[7px] rounded-lg text-[12px] font-semibold shadow-md shadow-primary/20 active:opacity-80 transition-opacity"
              >
                Connect
              </button>
            )}
          </div>
        </div>

      </div>

      <div className="flex-1 overflow-y-auto overscroll-contain relative">
        {children}
      </div>

      <div
        className="relative z-50 shrink-0"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom, 0px), 8px)" }}
      >
        <div className="mx-3 mb-2 mt-2 flex items-center gap-2">
          <nav
            aria-label="Primary navigation"
            className="glass-motion-surface flex min-w-0 flex-1 items-center gap-1 rounded-full border border-border/40 bg-background/40 p-1.5 shadow-lg backdrop-blur-xl"
          >
            {PRIMARY_NAV_TABS.map((tab) => {
              const active = isActive(tab);
              return (
                <button
                  key={tab.path}
                  onClick={() => navigate(getNavigationDestination(tab.path, true))}
                  aria-label={tab.label}
                  aria-current={active ? "page" : undefined}
                  title={tab.label}
                  className={`flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full border transition-all duration-200 active:scale-95 ${
                    active
                      ? "border-primary/25 bg-primary/15 text-primary shadow-[0_0_18px_hsl(var(--primary)/0.14)]"
                      : "border-transparent text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                  }`}
                >
                  <tab.Icon size={19} strokeWidth={active ? 2.4 : 1.9} aria-hidden="true" />
                  <span className="max-w-full truncate px-1 text-[9px] font-medium leading-none">{tab.label}</span>
                </button>
              );
            })}
          </nav>
          <button
            type="button"
            onClick={() => setMoreOpen((open) => !open)}
            aria-label={moreOpen ? "Close more navigation" : "Open more navigation"}
            aria-expanded={moreOpen}
            title={moreOpen ? "Close menu" : "More"}
            className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-full border shadow-lg transition-all active:scale-95 ${
              moreOpen || moreTabActive
                ? "border-primary/40 bg-primary/15 text-primary"
                : "border-border/50 bg-background/70 text-foreground hover:bg-secondary/60"
            }`}
          >
            {moreOpen ? <X size={26} /> : <Plus size={27} strokeWidth={1.8} />}
          </button>
        </div>
      </div>

      {moreOpen && (
        <div className="absolute inset-0 z-[60]">
          <button
            type="button"
            aria-label="Close navigation menu"
            className="absolute inset-0 h-full w-full bg-black/45 backdrop-blur-[2px]"
            onClick={() => setMoreOpen(false)}
          />
          <section
            role="dialog"
            aria-modal="true"
            aria-label="More navigation"
            className="absolute left-3 right-3 max-h-[62dvh] overflow-y-auto rounded-[2rem] border border-border/50 bg-background/95 p-3 shadow-2xl backdrop-blur-2xl"
            style={{ bottom: "calc(max(env(safe-area-inset-bottom, 0px), 8px) + 84px)" }}
          >
            {MORE_NAV_TABS.map((tab) => {
              const active = isActive(tab);
              return (
                <button
                  key={tab.path}
                  type="button"
                  onClick={() => {
                    setMoreOpen(false);
                    navigate(getNavigationDestination(tab.path, true));
                  }}
                  aria-current={active ? "page" : undefined}
                  className={`flex min-h-[68px] w-full items-center gap-4 rounded-2xl px-3 py-2.5 text-left transition-colors ${
                    active ? "bg-primary/10 text-primary" : "text-foreground hover:bg-secondary/50"
                  }`}
                >
                  <tab.Icon size={23} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold leading-tight">{tab.label}</span>
                    <span className="mt-1 block text-xs leading-snug text-muted-foreground">
                      {MORE_NAV_DESCRIPTIONS[tab.path]}
                    </span>
                  </span>
                </button>
              );
            })}
          </section>
        </div>
      )}

      {!chatOpen && !location.startsWith("/nft") && (
        <button
          onClick={() => setChatOpen(true)}
          title="Live Support"
          className="z-50 rounded-full shadow-2xl bg-gradient-to-br from-primary/90 to-primary flex items-center justify-center active:scale-95 transition-transform"
          style={{ position: "fixed", right: 16, bottom: "calc(max(env(safe-area-inset-bottom, 0px), 8px) + 68px)", width: 48, height: 48 }}
        >
          <MessageCircle size={20} className="text-white" />
        </button>
      )}
      {!location.startsWith("/nft") && (
        <ChatWidget open={chatOpen} onClose={() => setChatOpen(false)} />
      )}
    </div>
  );
}
