import { useState, useEffect } from "react";
import {
  Link2, Shield, Percent, Zap, DollarSign, Bell,
  Activity, LogOut, Info, FileText, ChevronRight,
  CheckCircle2,
  Moon, Sun, Smartphone, Monitor, Palette, BookOpen,
  Headphones, MessageCircle, HelpCircle, Mail, Search, X,
  Settings as SettingsIcon, Key, Volume2, KeyRound, Wallet as WalletIcon,
} from "lucide-react";
import { API_BASE } from "@/lib/api";
import { getImportedWallet } from "@/lib/walletPin";
import { listPasskeyWallets } from "@/lib/passkeyWallet";
import { isPrfProtectedPasskeyBackup } from "@/lib/passkeyCrypto";
import { RevealSecretSheet } from "@/components/wallet/RevealSecretSheet";
import { ImportedWalletRecoveryDialog } from "@/components/wallet/ImportedWalletRecoveryDialog";
import { NotificationAdvancedRows } from "@/components/NotificationAdvancedRows";
import { useLocation } from "wouter";
import { AndroidAppSettings, SettingsTabs, useSettingsTab, tabId, panelId } from "@/components/settings/AndroidAppSettings";
import { useWalletStore } from "@/store/useWalletStore";
import { SocialBar } from "@/components/SocialBar";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import { useThemeStore, type Theme } from "@/store/useThemeStore";
import { useSettingsStore, FIAT_CURRENCIES, CRYPTO_QUOTE_CURRENCIES } from "@/store/useSettingsStore";
import { usePriceAlertsStore } from "@/store/usePriceAlertsStore";
import { PriceAlertsDialog } from "@/components/PriceAlertsDialog";
import { SlippagePicker, LeveragePicker } from "@/components/TradingDefaultsPickers";
import { cn, getProviderLabel } from "@/lib/utils";
import { BrandLogo } from "@/components/BrandLogo";
import { useVerifiedAdminSession } from "@/hooks/useVerifiedAdminSession";

const THEMES: { id: Theme; label: string; Icon: any; color: string }[] = [
  { id: "dark",   label: "Dark",   Icon: Moon,       color: "#6366f1" },
  { id: "light",  label: "Light",  Icon: Sun,        color: "#f59e0b" },
  { id: "amoled", label: "Amoled", Icon: Smartphone, color: "#22c55e" },
  { id: "system", label: "System", Icon: Monitor,    color: "#64748b" },
];

function Toggle({ value, onChange, loading = false }: { value: boolean; onChange: (v: boolean) => void; loading?: boolean }) {
  return (
    <button
      onClick={() => !loading && onChange(!value)}
      disabled={loading}
      className={cn(
        "w-11 h-6 rounded-full transition-colors relative shrink-0",
        value ? "bg-primary/60" : "bg-muted",
        loading ? "opacity-60 cursor-wait" : ""
      )}
    >
      <div
        className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform shadow ${
          value ? "translate-x-5" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

function Row({
  icon: Icon, iconColor = "#EAB308", label, value, onClick, rightEl, danger = false,
}: {
  icon: any; iconColor?: string; label: string; value?: string;
  onClick?: () => void; rightEl?: React.ReactNode; danger?: boolean;
}) {
  const inner = (
    <>
      <div
        className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
        style={{ backgroundColor: iconColor + "20" }}
      >
        <Icon size={15} style={{ color: iconColor }} />
      </div>
      <div className="flex-1 min-w-0">
        <p className={`text-sm font-medium ${danger ? "text-red-500" : "text-foreground"}`}>{label}</p>
        {value && <p className="text-xs text-muted-foreground mt-0.5 truncate">{value}</p>}
      </div>
      {rightEl ?? (onClick ? <ChevronRight size={14} className="text-muted-foreground shrink-0" /> : null)}
    </>
  );

  if (rightEl) {
    return (
      <div className="flex items-center gap-3 px-4 py-3.5 w-full" onClick={onClick}>
        {inner}
      </div>
    );
  }
  return (
    <button className="flex items-center gap-3 px-4 py-3.5 w-full text-left hover:bg-secondary/30 transition-colors" onClick={onClick}>
      {inner}
    </button>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-widest px-1 mb-2 mt-6">{title}</p>
      <div className="bg-card border border-border rounded-2xl overflow-hidden divide-y divide-border">
        {children}
      </div>
    </div>
  );
}

type SystemStatus = "operational" | "degraded" | "outage" | "loading";

function useSystemStatus(): SystemStatus {
  const [status, setStatus] = useState<SystemStatus>("loading");
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/health`, { cache: "no-store" })
      .then(r => r.ok ? r.json() : null)
      .then((d) => {
        if (cancelled) return;
        if (!d) { setStatus("degraded"); return; }
        const anyDead = d.services?.some((s: any) => s.status === "dead");
        const anyDeg  = d.services?.some((s: any) => s.status === "degraded" || s.status === "stuck");
        setStatus(anyDead ? "outage" : anyDeg ? "degraded" : "operational");
      })
      .catch(() => { if (!cancelled) setStatus("degraded"); });
    return () => { cancelled = true; };
  }, []);
  return status;
}

export function WebSettings() {
  const { address, provider, network, disconnect } = useWalletStore();
  const isVerifiedAdmin = useVerifiedAdminSession();
  const { open: openWallet } = useWalletModalStore();
  const { theme, setTheme } = useThemeStore();
  const { quoteCurrency, setQuoteCurrency } = useSettingsStore();
  const systemStatus = useSystemStatus();
  const slippageBps = useSettingsStore((s) => s.slippageBps);
  const setSlippageBps = useSettingsStore((s) => s.setSlippageBps);
  const defaultLeverage = useSettingsStore((s) => s.defaultLeverage);
  const setDefaultLeverage = useSettingsStore((s) => s.setDefaultLeverage);
  const [showSlippage, setShowSlippage] = useState(false);
  const [showLeverage, setShowLeverage] = useState(false);
  const soundEnabled = useSettingsStore((s) => s.soundEnabled);
  const setSoundEnabled = useSettingsStore((s) => s.setSoundEnabled);
  const hapticsEnabled = useSettingsStore((s) => s.hapticsEnabled);
  const setHapticsEnabled = useSettingsStore((s) => s.setHapticsEnabled);
  const [, navigate] = useLocation();
  const [settingsTab, setSettingsTab] = useSettingsTab();
  const alertsEnabled = usePriceAlertsStore((s) => s.enabled);
  const setAlertsEnabled = usePriceAlertsStore((s) => s.setEnabled);
  const alertsCount = usePriceAlertsStore((s) => s.alerts.length);
  const activeAlerts = usePriceAlertsStore((s) => s.alerts.filter((a) => a.triggeredAt === null).length);
  const [showAlerts, setShowAlerts] = useState(false);
  const [showCurrencyPicker, setShowCurrencyPicker] = useState(false);
  const [currencySearch, setCurrencySearch] = useState("");
  const [revealOpen, setRevealOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const imported = address ? getImportedWallet(address) : null;
  const passkeyOwned = address
    ? listPasskeyWallets().some(w => w.address.toLowerCase() === address.toLowerCase())
    : false;
  const legacyPasskeyOwned = address
    ? listPasskeyWallets().some(w =>
        w.address.toLowerCase() === address.toLowerCase() &&
        !isPrfProtectedPasskeyBackup(w.encryptedKey),
      )
    : false;
  const canBackup = !!imported || passkeyOwned;

  const handleDisconnect = async () => {
    if (window.confirm("Disconnect your wallet?")) {
      if (provider === "reown") {
        import("@/lib/reown-appkit").then(({ disconnectReown }) => disconnectReown()).catch(() => {});
      }
      disconnect();
    }
  };

  return (
    <div className="min-h-full bg-background">
      <div className="max-w-2xl mx-auto px-4 py-8 pb-16">
        {/* Page header */}
        <div className="flex items-center gap-3 mb-6">
          <div className="w-9 h-9 rounded-2xl bg-primary/10 flex items-center justify-center">
            <SettingsIcon size={18} className="text-primary" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground">Settings</h1>
            <p className="text-xs text-muted-foreground">Manage your account, trading preferences & appearance</p>
          </div>
        </div>

        <SettingsTabs value={settingsTab} onChange={setSettingsTab} className="" />
        {settingsTab === "android-app" ? (
          <AndroidAppSettings />
        ) : (
        <div role="tabpanel" id={panelId("general")} aria-labelledby={tabId("general")} data-testid="panel-settings-general">
        {/* ── Wallet ── */}
        <Section title="Wallet">
          {address ? (
            <>
              <Row
                icon={Link2}
                label="Connected Wallet"
                value={`${getProviderLabel(provider)} · ${address.slice(0, 14)}...${address.slice(-6)}`}
              />
              <Row
                icon={Shield}
                label="Network"
                value={network === "evm" ? "EVM (Ethereum Compatible)" : network === "bsv" ? "Bitcoin SV" : network === "tron" ? "TRON" : network === "sol" ? "Solana" : String(network)}
              />
              <Row
                icon={WalletIcon}
                iconColor="#22c55e"
                label="Open wallet"
                value="All chains, send / receive, swap, history"
                onClick={() => navigate("/wallet")}
              />
              {canBackup && (
                <Row
                  icon={KeyRound}
                  iconColor="#f59e0b"
                  label="Back up wallet"
                  value={`Reveal recovery phrase / private key · ${imported?.protectedBy === "pin" ? "PIN" : "passkey"} required`}
                  onClick={() => setRevealOpen(true)}
                />
              )}
              {imported && (
                <Row
                  icon={Shield}
                  iconColor="#22c55e"
                  label="Set up cross-device recovery"
                  value="Create a secure passkey backup for this imported wallet"
                  onClick={() => setRecoveryOpen(true)}
                />
              )}
              {legacyPasskeyOwned && (
                <Row
                  icon={Shield}
                  iconColor="#f59e0b"
                  label="Upgrade passkey recovery"
                  value="Save this wallet’s recovery phrase, then protect it with a different passkey. The old cloud backup stays untouched."
                  onClick={() => setRevealOpen(true)}
                />
              )}
              <Row
                icon={LogOut}
                iconColor="#ef4444"
                label="Disconnect Wallet"
                onClick={handleDisconnect}
                danger
              />
            </>
          ) : (
            <Row icon={Link2} label="Connect Wallet" value="Click to connect your wallet" onClick={openWallet} />
          )}
        </Section>

        {/* ── Trading ── */}
        <Section title="Trading">
          <Row
            icon={Percent}
            label="Default Slippage"
            value={`${(slippageBps / 100).toString()}% · used on market orders`}
            onClick={() => setShowSlippage(true)}
          />
          <Row
            icon={Zap}
            label="Default Leverage"
            value={`${defaultLeverage}x · pre-fills Futures & Prediction`}
            onClick={() => setShowLeverage(true)}
          />
          <Row
            icon={DollarSign}
            label="Quote Currency"
            value={quoteCurrency}
            onClick={() => { setShowCurrencyPicker(true); setCurrencySearch(""); }}
          />
        </Section>

        {/* ── Preferences ── */}
        <Section title="Preferences">
          {/* Theme picker */}
          <div className="px-4 py-4">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0" style={{ backgroundColor: "#6366f120" }}>
                <Palette size={15} style={{ color: "#6366f1" }} />
              </div>
              <div>
                <p className="text-sm font-medium text-foreground">Appearance</p>
                <p className="text-xs text-muted-foreground">Choose your display theme</p>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-2">
              {THEMES.map(({ id, label, Icon, color }) => {
                const active = theme === id;
                return (
                  <button
                    key={id}
                    onClick={() => setTheme(id)}
                    className={cn(
                      "flex flex-col items-center justify-center gap-2 py-4 rounded-xl border transition-all",
                      active
                        ? "border-primary/60 bg-primary/10"
                        : "border-border bg-secondary/30 hover:bg-secondary/60"
                    )}
                  >
                    <Icon size={20} style={{ color: active ? color : undefined }} className={active ? "" : "text-muted-foreground"} />
                    <span className={cn("text-xs font-semibold", active ? "text-foreground" : "text-muted-foreground")}>
                      {label}
                    </span>
                    {active && <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: color }} />}
                  </button>
                );
              })}
            </div>
          </div>
          <Row
            icon={Bell}
            label="Price Alerts"
            value={
              alertsCount === 0
                ? "Tap to set a target price for any coin"
                : `${activeAlerts} active · ${alertsCount} total · tap to manage`
            }
            onClick={() => setShowAlerts(true)}
            rightEl={
              <span onClick={(e) => e.stopPropagation()}>
                <Toggle value={alertsEnabled} onChange={setAlertsEnabled} />
              </span>
            }
          />
          <Row
            icon={Volume2}
            label="Notification Sound"
            value="Play a chime when new alerts arrive"
            rightEl={<Toggle value={soundEnabled} onChange={setSoundEnabled} />}
          />
          <Row
            icon={Activity}
            label="Haptic Feedback"
            value="Vibrate on notifications (mobile, system permitting)"
            rightEl={<Toggle value={hapticsEnabled} onChange={setHapticsEnabled} />}
          />
          <NotificationAdvancedRows Row={Row} Toggle={Toggle} />
        </Section>

        {/* ── API Access ── */}
        <Section title="API Access">
          <Row
            icon={Key}
            iconColor="#6366f1"
            label="API Keys"
            value="Generate keys for bots & integrations"
            onClick={() => navigate("/settings/api-keys")}
          />
        </Section>

        {isVerifiedAdmin && (
          <Section title="Administration">
            <Row
              icon={Shield}
              iconColor="#f59e0b"
              label="Admin Panel"
              value="Open the administration dashboard"
              onClick={() => navigate("/admin")}
            />
          </Section>
        )}

        {/* ── Support ── */}
        <Section title="Support">
          <Row
            icon={Headphones}
            iconColor="#22c55e"
            label="Help Centre"
            value="FAQs, guides & contact form"
            onClick={() => navigate("/support")}
          />
          <Row
            icon={MessageCircle}
            iconColor="#6366f1"
            label="Live Chat"
            value="Contact OrahDEX Support"
            onClick={() => navigate("/support")}
          />
          <Row
            icon={Mail}
            iconColor="#3b82f6"
            label="Email Support"
            value="support@orahdex.com"
            onClick={() => window.open("mailto:support@orahdex.com")}
          />
          <Row
            icon={HelpCircle}
            iconColor="#a855f7"
            label="FAQ"
            value="Browse common questions"
            onClick={() => navigate("/support#faq")}
          />
        </Section>

        {/* ── About ── */}
        <Section title="About">
          <Row icon={Info} label="Version" value="8.0.0" />
          <Row
            icon={Activity}
            iconColor={
              systemStatus === "operational" ? "#22c55e"
              : systemStatus === "degraded"   ? "#eab308"
              : systemStatus === "outage"     ? "#ef4444"
              : "#64748b"
            }
            label="System Status"
            value={
              systemStatus === "operational" ? "All systems operational"
              : systemStatus === "degraded"   ? "Partial degradation"
              : systemStatus === "outage"     ? "Service disruption"
              : "Checking…"
            }
            onClick={() => navigate("/status")}
            rightEl={
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    "w-2 h-2 rounded-full",
                    systemStatus === "operational" ? "bg-green-400 animate-pulse"
                    : systemStatus === "degraded"   ? "bg-yellow-400"
                    : systemStatus === "outage"     ? "bg-red-400"
                    : "bg-slate-500 animate-pulse"
                  )}
                />
                <ChevronRight size={14} className="text-muted-foreground shrink-0" />
              </div>
            }
          />
          <Row icon={BookOpen} iconColor="#4ade80" label="White Paper" value="OrahDEX project white paper" onClick={() => navigate("/whitepaper")} />
          <Row icon={Shield} iconColor="#f5a623" label="Full Audit" value="All modules — 1 critical, 4 high, 5 medium, 6 low" onClick={() => navigate("/full-audit")} />
          <Row icon={Shield} iconColor="#f5a623" label="Escrow & Balance Audit" value="Trading escrow — 3 high, 3 medium, 3 low" onClick={() => navigate("/escrow-audit")} />
          <Row icon={FileText} label="Terms of Service" onClick={() => navigate("/terms")} />
          <Row icon={Shield} label="Privacy Policy" onClick={() => navigate("/privacy")} />
        </Section>

        </div>
        )}

        {/* Branding footer */}
        <div className="flex flex-col items-center py-10 gap-1.5">
          <BrandLogo textSize="text-2xl" tooltip={false} />
          <p className="text-xs font-semibold text-green-400 tracking-widest uppercase mt-0.5">
            Trade Means DEX
          </p>
          <p className="text-[11px] text-muted-foreground mt-1 tracking-wide">
            BSV settlement · Route-specific custody
          </p>
          <SocialBar iconSize="sm" className="mt-3 max-w-sm" />
          <div className="flex items-center gap-1 mt-3">
            <span className="w-1 h-1 rounded-full bg-green-400 animate-pulse" />
            <span className="text-[10px] text-green-400/60 font-medium">Live</span>
          </div>
        </div>
      </div>

      <PriceAlertsDialog open={showAlerts} onOpenChange={setShowAlerts} />
      <SlippagePicker
        open={showSlippage}
        onClose={() => setShowSlippage(false)}
        valueBps={slippageBps}
        onSave={setSlippageBps}
      />
      <LeveragePicker
        open={showLeverage}
        onClose={() => setShowLeverage(false)}
        value={defaultLeverage}
        onSave={setDefaultLeverage}
      />

      {/* Quote Currency Picker Modal */}
      {showCurrencyPicker && (() => {
        const q = currencySearch.toLowerCase();
        const filteredCrypto = CRYPTO_QUOTE_CURRENCIES.filter(c =>
          c.code.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)
        );
        const filteredFiat = FIAT_CURRENCIES.filter(c =>
          c.code.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)
        );
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-sm">
            <div className="w-full max-w-md bg-card border border-border rounded-2xl shadow-2xl flex flex-col overflow-hidden" style={{ maxHeight: "80vh" }}>
              {/* Header */}
              <div className="flex items-center gap-3 px-4 py-4 border-b border-border shrink-0">
                <button
                  onClick={() => setShowCurrencyPicker(false)}
                  className="w-8 h-8 rounded-xl bg-secondary/50 flex items-center justify-center shrink-0"
                >
                  <X size={16} className="text-foreground" />
                </button>
                <div className="flex-1">
                  <h2 className="text-base font-bold text-foreground">Quote Currency</h2>
                  <p className="text-[11px] text-muted-foreground">Prices displayed in selected currency</p>
                </div>
              </div>

              {/* Search */}
              <div className="px-4 py-3 shrink-0">
                <div className="flex items-center gap-2 bg-secondary/40 border border-border rounded-xl px-3 py-2.5">
                  <Search size={14} className="text-muted-foreground shrink-0" />
                  <input
                    type="text"
                    placeholder="Search currency..."
                    value={currencySearch}
                    onChange={e => setCurrencySearch(e.target.value)}
                    className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
                    autoFocus
                  />
                  {currencySearch && (
                    <button onClick={() => setCurrencySearch("")}>
                      <X size={13} className="text-muted-foreground" />
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable list */}
              <div className="flex-1 overflow-y-auto px-4 pb-6">
                {filteredCrypto.length > 0 && (
                  <>
                    <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-2 mt-1">Crypto</p>
                    <div className="bg-background border border-border rounded-2xl overflow-hidden divide-y divide-border mb-4">
                      {filteredCrypto.map(c => (
                        <button
                          key={c.code}
                          onClick={() => { setQuoteCurrency(c.code); setShowCurrencyPicker(false); }}
                          className={cn(
                            "w-full flex items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-secondary/40",
                            quoteCurrency === c.code ? "bg-primary/10" : ""
                          )}
                        >
                          <span className="text-lg w-7 text-center">{c.flag}</span>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold text-foreground">{c.code}</p>
                            <p className="text-xs text-muted-foreground truncate">{c.name}</p>
                          </div>
                          <span className="text-sm font-mono text-muted-foreground shrink-0">{c.symbol}</span>
                          {quoteCurrency === c.code && (
                            <CheckCircle2 size={15} className="text-primary shrink-0" />
                          )}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {filteredFiat.length > 0 && (
                  <>
                    <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-widest mb-2">World Currencies</p>
                    <div className="bg-background border border-border rounded-2xl overflow-hidden divide-y divide-border">
                      {filteredFiat.map(c => (
                        <button
                          key={c.code}
                          onClick={() => { setQuoteCurrency(c.code); setShowCurrencyPicker(false); }}
                          className={cn(
                            "w-full flex items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-secondary/40",
                            quoteCurrency === c.code ? "bg-primary/10" : ""
                          )}
                        >
                          <span className="text-lg w-7 text-center">{c.flag}</span>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-semibold text-foreground">{c.code}</p>
                            <p className="text-xs text-muted-foreground truncate">{c.name}</p>
                          </div>
                          <span className="text-sm font-mono text-muted-foreground shrink-0">{c.symbol}</span>
                          {quoteCurrency === c.code && (
                            <CheckCircle2 size={15} className="text-primary shrink-0" />
                          )}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {filteredCrypto.length === 0 && filteredFiat.length === 0 && (
                  <div className="text-center py-10 text-muted-foreground text-sm">No currencies found</div>
                )}
              </div>
            </div>
          </div>
        );
      })()}
      <RevealSecretSheet open={revealOpen} onClose={() => setRevealOpen(false)} address={address ?? null} />
      <ImportedWalletRecoveryDialog
        open={recoveryOpen}
        onOpenChange={setRecoveryOpen}
        address={address ?? null}
      />
    </div>
  );
}
