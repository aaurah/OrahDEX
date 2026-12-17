import { useState, useEffect } from "react";
import { useLocation } from "wouter";
import { BarChart2, Briefcase, Settings, ArrowRightLeft, Layers, Sun, Moon, MonitorSmartphone, Circle, MessageCircle, QrCode, Image, Target, TrendingUp, Copy, Waves, Users, Flame, Blocks, BookOpen, Plus, X } from "lucide-react";

import { BrandLogo } from "@/components/BrandLogo";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { useWalletStore } from "@/store/useWalletStore";
import { WalletOptionsDropdown } from "@/components/WalletOptionsDropdown";
import { useThemeStore, type Theme } from "@/store/useThemeStore";
import { ChatWidget } from "@/components/ChatWidget";
import { getNavigationDestination } from "@/lib/navigationMemory";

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

const NAV_DESCRIPTIONS: Record<string, string> = {
  "/markets": "Browse live markets",
  "/explorer": "Follow on-chain activity",
  "/staking": "Stake and earn rewards",
  "/dex": "Explore the market hub",
  "/nft": "Collect and trade NFTs",
  "/p2p": "Trade directly with people",
  "/copy": "Follow skilled traders",
  "/wallet": "Manage your assets",
  "/settings": "Personalize your app",
  "/tutorials": "Learn how OrahDEX works",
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

  useEffect(() => {
    setMoreOpen(false);
  }, [location]);

  useEffect(() => {
    if (!moreOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [moreOpen]);

  const isActive = (tab: { matchPrefix: string }) => {
    if (location === "/" && tab.matchPrefix === "/markets") return true;
    return location.startsWith(tab.matchPrefix);
  };

  const cycleTheme = () => {
    const idx = THEME_CYCLE.indexOf(theme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    setTheme(next);
  };

  const { icon: ThemeIcon, label: themeLabel } = THEME_META[theme];

  return (
    <div className="mobile-app-shell flex flex-col h-full bg-background overflow-hidden">

      <div className="shrink-0 bg-card">
        <div className="flex items-center h-12">
          <button
            onClick={() => navigate("/swap")}
            className="flex items-center h-full px-2 active:opacity-70 transition-opacity shrink-0"
          >
            <BrandLogo textSize="text-2xl" suffix={location.startsWith("/nft") ? "NFT" : "DEX"} />
          </button>

          <div className="flex-1" />

          <button
            onClick={cycleTheme}
            title={`Theme: ${themeLabel}`}
            className="w-9 h-9 flex items-center justify-center rounded-xl bg-secondary/60 text-muted-foreground active:bg-secondary transition-colors shrink-0 mr-2"
          >
            <ThemeIcon size={18} className="text-foreground/80" />
          </button>

          <button
            onClick={() => navigate("/qr-scan")}
            title="QR Scanner"
            className="w-9 h-9 flex items-center justify-center rounded-xl bg-secondary/60 text-muted-foreground active:bg-secondary transition-colors shrink-0 mr-1.5"
          >
            <QrCode size={17} className="text-foreground/80" />
          </button>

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

      <div className="flex-1 overflow-y-auto overscroll-contain relative pb-28">
        {children}
      </div>

      {moreOpen && (
        <>
          <button
            type="button"
            aria-label="Close more navigation"
            data-testid="button-close-more-backdrop"
            onClick={() => setMoreOpen(false)}
            className="fixed inset-0 z-[50] bg-black/25 backdrop-blur-[2px]"
          />
          <nav
            aria-label="More navigation"
            id="mobile-more-navigation"
            data-testid="mobile-more-navigation"
            className="fixed z-[60] left-4 right-4 overflow-y-auto rounded-[24px] border border-white/10 bg-[#101313]/90 p-2.5 text-white shadow-2xl shadow-black/40 backdrop-blur-2xl"
            style={{
              bottom: "calc(env(safe-area-inset-bottom, 0px) + 91px)",
              maxHeight: "min(82dvh, 760px)",
            }}
          >
            <div className="flex items-center justify-between px-2 pb-2 pt-1">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/45">Explore OrahDEX</p>
                <p className="mt-0.5 text-sm font-semibold text-white/90">More destinations</p>
              </div>
              <span className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-1 text-[10px] text-white/55">10 pages</span>
            </div>
            <div className="flex flex-col gap-0.5">
              {NAV_TABS.slice(4).map((tab) => {
                const active = isActive(tab);
                return (
                  <button
                    key={tab.path}
                    type="button"
                    onClick={() => {
                      navigate(getNavigationDestination(tab.path, true));
                      setMoreOpen(false);
                    }}
                    aria-label={`${tab.label}: ${NAV_DESCRIPTIONS[tab.path]}`}
                    aria-current={active ? "page" : undefined}
                    data-testid={`mobile-more-${tab.path.slice(1)}`}
                    className={`flex min-w-0 items-center gap-3 rounded-2xl px-3 py-3 text-left transition-colors ${
                      active ? "bg-primary/10 text-primary" : "text-white/80 hover:bg-white/[0.08] active:bg-white/[0.12]"
                    }`}
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.09] bg-white/[0.06] text-primary">
                      <tab.Icon size={18} strokeWidth={1.9} />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13px] font-semibold text-white/90">{tab.label}</span>
                      <span className="mt-0.5 block text-[11px] leading-tight text-white/50">{NAV_DESCRIPTIONS[tab.path]}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </nav>
        </>
      )}

      <div
        className="fixed z-[70] left-4 right-4 flex items-center gap-3"
        style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 12px)" }}
      >
        <nav
          aria-label="Primary navigation"
          data-testid="mobile-bottom-navigation"
          className="flex min-w-0 flex-1 items-center rounded-full border border-white/[0.11] bg-[#111515]/80 p-1.5 text-white shadow-[0_12px_40px_rgba(0,0,0,0.38)] backdrop-blur-2xl"
        >
          {NAV_TABS.slice(0, 4).map((tab) => {
            const active = isActive(tab);
            return (
              <button
                key={tab.path}
                type="button"
                onClick={() => {
                  navigate(getNavigationDestination(tab.path, true));
                  setMoreOpen(false);
                }}
                aria-label={tab.label}
                aria-current={active ? "page" : undefined}
                data-testid={`mobile-primary-${tab.path.slice(1)}`}
                className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-full py-2 text-[10px] font-semibold transition-colors active:scale-[0.97] ${
                  active ? "bg-primary/[0.16] text-primary" : "text-white/60 hover:bg-white/[0.06] hover:text-white/90"
                }`}
              >
                <tab.Icon size={19} strokeWidth={active ? 2.35 : 1.9} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
        <button
          type="button"
          onClick={() => setMoreOpen((open) => !open)}
          aria-label={moreOpen ? "Close more navigation" : "Open more navigation"}
          aria-expanded={moreOpen}
          data-testid="button-mobile-more"
          className="flex h-[64px] w-[64px] shrink-0 items-center justify-center rounded-full border border-white/[0.13] bg-[#111515]/80 text-white/90 shadow-[0_12px_40px_rgba(0,0,0,0.38)] backdrop-blur-2xl transition-colors hover:bg-white/[0.13] active:scale-95"
        >
          {moreOpen ? <X size={21} /> : <Plus size={23} />}
        </button>
      </div>

      {!chatOpen && !moreOpen && !location.startsWith("/nft") && (
        <button
          onClick={() => setChatOpen(true)}
          title="Live Support"
          aria-label="Open live support"
          data-testid="button-mobile-support"
          className="z-50 rounded-full shadow-2xl bg-gradient-to-br from-primary/90 to-primary flex items-center justify-center active:scale-95 transition-transform"
          style={{ position: "fixed", right: 16, bottom: "calc(env(safe-area-inset-bottom, 0px) + 82px)", width: 44, height: 44 }}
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
