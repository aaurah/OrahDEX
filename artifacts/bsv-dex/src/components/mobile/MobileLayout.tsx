import { useState, useEffect, useRef } from "react";
import { useLocation } from "wouter";
import { BarChart2, Briefcase, Settings, ArrowRightLeft, Layers, Sun, Moon, MonitorSmartphone, Circle, MessageCircle, QrCode, Image, Target, TrendingUp, Copy, Waves, Users, Wallet, Flame, Blocks, BookOpen } from "lucide-react";

import { BrandLogo } from "@/components/BrandLogo";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { useWalletStore } from "@/store/useWalletStore";
import { WalletOptionsDropdown } from "@/components/WalletOptionsDropdown";
import { useThemeStore, type Theme } from "@/store/useThemeStore";
import { ChatWidget } from "@/components/ChatWidget";
import { getNavigationDestination } from "@/lib/navigationMemory";
import { GlassMotionToggle } from "@/components/GlassMotionController";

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
  const navScrollRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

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

  const activeIdx = NAV_TABS.findIndex(t => isActive(t));

  useEffect(() => {
    const el = tabRefs.current[activeIdx];
    if (el && navScrollRef.current) {
      const container = navScrollRef.current;
      const scrollLeft = el.offsetLeft - container.offsetWidth / 2 + el.offsetWidth / 2;
      container.scrollTo({ left: Math.max(0, scrollLeft), behavior: "smooth" });
    }
  }, [activeIdx]);

  const cycleTheme = () => {
    const idx = THEME_CYCLE.indexOf(theme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    setTheme(next);
  };

  const { icon: ThemeIcon, label: themeLabel } = THEME_META[theme];

  return (
    <div className="mobile-app-shell flex flex-col h-full bg-background overflow-hidden">

      <div className="glass-nav relative z-50 shrink-0 bg-card">
        <div className="flex items-center h-12">
          <button
            onClick={() => navigate("/swap")}
            className="flex items-center h-full px-2 active:opacity-70 transition-opacity shrink-0"
          >
            <BrandLogo textSize="text-2xl" suffix={location.startsWith("/nft") ? "NFT" : "DEX"} />
          </button>

          <div className="glass-nav-motion-gap flex-1" />

          <button
            onClick={cycleTheme}
            title={`Theme: ${themeLabel}`}
            className="glass-bar-control w-9 h-9 flex items-center justify-center rounded-xl bg-transparent text-muted-foreground hover:bg-secondary/60 active:bg-secondary transition-colors shrink-0 mr-2"
          >
            <ThemeIcon size={18} className="text-foreground/80" />
          </button>

          <GlassMotionToggle />

          <button
            onClick={() => navigate("/qr-scan")}
            title="QR Scanner"
            className="glass-bar-control w-9 h-9 flex items-center justify-center rounded-xl bg-transparent text-muted-foreground hover:bg-secondary/60 active:bg-secondary transition-colors shrink-0 mr-1.5"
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

      <div className="flex-1 overflow-y-auto overscroll-contain relative">
        {children}
      </div>

      <div
        className="shrink-0"
        style={{ paddingBottom: "max(env(safe-area-inset-bottom, 0px), 8px)" }}
      >
        <nav
          aria-label="Primary navigation"
          className="glass-motion-surface mx-3 mb-2 mt-2 flex items-center gap-1.5 overflow-x-auto rounded-full border border-border/40 bg-background/40 px-1.5 py-1.5 shadow-lg backdrop-blur-xl no-scrollbar"
          ref={navScrollRef}
          style={{
            scrollbarWidth: "none",
            msOverflowStyle: "none",
            WebkitOverflowScrolling: "touch",
          }}
        >
          {NAV_TABS.map((tab, i) => {
            const active = isActive(tab);
            return (
              <button
                key={tab.path}
                ref={el => { tabRefs.current[i] = el; }}
                onClick={() => navigate(getNavigationDestination(tab.path, true))}
                data-testid={tab.path === "/tutorials" ? "button-mobile-guides" : undefined}
                aria-label={tab.label}
                aria-current={active ? "page" : undefined}
                title={tab.label}
                className={`
                  glass-bar-control flex h-11 shrink-0 items-center justify-center rounded-full
                  transition-all duration-200
                  ${active
                    ? "w-14 border border-primary/30 bg-primary/15 text-primary shadow-[0_0_18px_hsl(var(--primary)/0.16)]"
                    : "w-11 border border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                  }
                `}
              >
                <tab.Icon size={20} strokeWidth={active ? 2.5 : 1.9} aria-hidden="true" />
                <span className="sr-only">{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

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
