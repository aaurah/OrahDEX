import { useRef, useState } from "react";
import {
  Smartphone, ShieldAlert, Download, KeyRound, RefreshCw, Fingerprint,
  BellOff, Maximize2, Info, Settings as SettingsIcon,
} from "lucide-react";
import { ANDROID_RELEASE } from "@/lib/androidRelease";
import { isAndroidDownloadAvailable } from "@/lib/mobileA11y.mjs";
import { cn } from "@/lib/utils";

export type SettingsTabId = "general" | "android-app";

const TABS: { id: SettingsTabId; label: string; Icon: any }[] = [
  { id: "general", label: "General", Icon: SettingsIcon },
  { id: "android-app", label: "Android App", Icon: Smartphone },
];

export function readInitialSettingsTab(): SettingsTabId {
  if (typeof window === "undefined") return "general";
  const t = new URLSearchParams(window.location.search).get("tab");
  return t === "android-app" ? "android-app" : "general";
}

export function useSettingsTab() {
  const [tab, setTabState] = useState<SettingsTabId>(readInitialSettingsTab);
  const setTab = (next: SettingsTabId) => {
    setTabState(next);
    try {
      const url = new URL(window.location.href);
      if (next === "general") url.searchParams.delete("tab");
      else url.searchParams.set("tab", next);
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    } catch { /* ignore */ }
  };
  return [tab, setTab] as const;
}

export const tabId = (id: SettingsTabId) => `settings-tab-${id}`;
export const panelId = (id: SettingsTabId) => `settings-panel-${id}`;

export function SettingsTabs({
  value, onChange, className,
}: { value: SettingsTabId; onChange: (t: SettingsTabId) => void; className?: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: React.KeyboardEvent, i: number) => {
    let n = -1;
    if (e.key === "ArrowRight") n = (i + 1) % TABS.length;
    else if (e.key === "ArrowLeft") n = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = TABS.length - 1;
    if (n < 0) return;
    e.preventDefault();
    onChange(TABS[n].id);
    refs.current[n]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label="Settings sections"
      data-testid="tabs-settings"
      className={cn("grid grid-cols-2 gap-1 p-1 bg-secondary/40 border border-border rounded-2xl", className)}
    >
      {TABS.map(({ id, label, Icon }, i) => {
        const active = value === id;
        return (
          <button
            key={id}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="tab"
            id={tabId(id)}
            aria-selected={active}
            aria-controls={panelId(id)}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(id)}
            onKeyDown={(e) => onKey(e, i)}
            data-testid={`tab-settings-${id}`}
            className={cn(
              "flex items-center justify-center gap-2 py-2 rounded-xl text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
              active ? "bg-card text-foreground shadow-sm border border-border" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon size={14} className={active ? "text-primary" : ""} />
            {label}
          </button>
        );
      })}
    </div>
  );
}

function Block({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) {
  return (
    <section aria-label={title} data-testid={testId}>
      <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-widest px-1 mb-2 mt-6">{title}</p>
      <div className="bg-card border border-border rounded-2xl overflow-hidden divide-y divide-border">{children}</div>
    </section>
  );
}

function Item({ icon: Icon, color = "#EAB308", title, children, testId }: {
  icon: any; color?: string; title: string; children: React.ReactNode; testId?: string;
}) {
  return (
    <div className="flex gap-3 px-4 py-3.5" data-testid={testId}>
      <div className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0" style={{ backgroundColor: color + "20" }}>
        <Icon size={15} style={{ color }} aria-hidden="true" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <div className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{children}</div>
      </div>
    </div>
  );
}

export function AndroidAppSettings({ compact = false }: { compact?: boolean }) {
  const r = ANDROID_RELEASE;
  const apkUrl = r.apkUrl;
  // Download is offered only with complete signing evidence (published
  // status + APK URL + APK hash + certificate fingerprint).
  const pending = !isAndroidDownloadAvailable(r) || !apkUrl;
  return (
    <div
      role="tabpanel"
      id={panelId("android-app")}
      aria-labelledby={tabId("android-app")}
      tabIndex={0}
      data-testid="panel-settings-android-app"
      className={cn("focus-visible:outline-none", compact && "px-4")}
    >
      {/* Recovery warning */}
      <div
        role="alert"
        data-testid="alert-android-recovery-warning"
        className="mt-5 rounded-2xl border border-red-500/40 bg-red-500/10 p-4 flex gap-3"
      >
        <ShieldAlert size={20} className="text-red-500 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="text-xs leading-relaxed text-foreground">
          <p className="text-sm font-bold text-red-500 mb-1">Verify wallet recovery first</p>
          <p>Do not uninstall the app or clear app or browser data until you have verified you can recover your wallet. Removing local data can permanently remove access to wallets stored on this device.</p>
          <p className="mt-1.5 font-semibold">Never share your recovery phrase or private key with anyone, including OrahDEX support.</p>
        </div>
      </div>

      <Block title="Release" testId="section-android-release">
        <div className="px-4 py-4 flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
            <Smartphone size={18} className="text-primary" aria-hidden="true" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-foreground" data-testid="text-android-version">
              OrahDEX for Android v{r.version}
            </p>
            <p className="text-xs text-muted-foreground" data-testid="text-android-delivery">
              {r.delivery === "TWA" ? "Trusted Web Activity (TWA)" : r.delivery}
            </p>
          </div>
          <span
            data-testid="status-android-release"
            className={cn(
              "text-[10px] font-bold uppercase tracking-widest px-2 py-1 rounded-lg shrink-0",
              pending ? "bg-yellow-500/15 text-yellow-500" : "bg-green-500/15 text-green-500",
            )}
          >
            {pending ? "Pending" : String(r.downloadStatus)}
          </span>
        </div>
        <div className="px-4 py-3 space-y-2 text-xs">
          <div className="flex justify-between gap-3">
            <span className="text-muted-foreground">Package</span>
            <span className="font-mono text-foreground break-all text-right" data-testid="text-android-package">{r.packageName}</span>
          </div>
          <div>
            <span className="text-muted-foreground">Signing certificate SHA-256</span>
            <p className="font-mono text-[11px] text-foreground break-all mt-1" data-testid="text-android-cert-sha256">
              {r.certificateSha256 || "Not published"}
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">APK SHA-256</span>
            <p className="font-mono text-[11px] text-foreground break-all mt-1" data-testid="text-android-apk-sha256">
              {r.sha256 || "Not published"}
            </p>
          </div>
          <div>
            <span className="text-muted-foreground">Source</span>
            <p className="mt-1">
              <a
                href={r.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="link-android-release-notes"
                className="text-primary underline underline-offset-2"
              >
                GitHub release {r.releaseUrl.split("/tag/")[1] ?? ""}
              </a>
            </p>
          </div>
        </div>
        <div className="px-4 py-4">
          {pending || !apkUrl ? (
            <button
              type="button"
              disabled
              aria-disabled="true"
              aria-describedby="android-download-reason"
              data-testid="button-android-download"
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-muted text-muted-foreground text-sm font-semibold cursor-not-allowed opacity-80"
            >
              <Download size={15} aria-hidden="true" />
              Download pending
            </button>
          ) : (
            <a
              href={apkUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-describedby="android-download-reason"
              data-testid="link-android-download"
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors"
            >
              <Download size={15} aria-hidden="true" />
              Download APK v{r.version}
            </a>
          )}
          <p id="android-download-reason" className="text-[11px] text-muted-foreground mt-2 leading-relaxed" data-testid="text-android-download-reason">
            {pending
              ? "No signed APK has been verified and published at an authorized public location yet. Do not install OrahDEX APKs from links shared in chats, forums or build systems. This page will offer the download once it is published."
              : `Served from the OrahDEX GitHub releases page. Before installing, confirm the package is ${r.packageName} and the APK SHA-256 above matches. Do not install OrahDEX APKs from links shared in chats, forums or build systems.`}
          </p>
        </div>
      </Block>

      <Block title="Install and update" testId="section-android-install">
        <Item icon={Download} color="#22c55e" title="Installing" testId="text-android-install-steps">
          <ol className="list-decimal pl-4 space-y-0.5">
            <li>Download {`OrahDEX for Android v${r.version}`} only from this page or the GitHub release it links to.</li>
            <li>Check that the package is {r.packageName}, the APK SHA-256 matches, and the signing certificate matches the SHA-256 above.</li>
            <li>Allow installation from that source in Android settings, install, then reopen OrahDEX.</li>
            <li>Verify your wallet recovery before relying on the app.</li>
          </ol>
        </Item>
        <Item icon={RefreshCw} color="#3b82f6" title="Updating" testId="text-android-update-steps">
          Install the newer APK over the existing app. Updates must be signed with the same signing key; Android will refuse an update signed by a different key. Never uninstall to work around a signature error, as that can remove local wallet data.
        </Item>
        <Item icon={KeyRound} color="#f59e0b" title="Same signing key required" testId="text-android-signing-key">
          If an update is signed by a different certificate, stop and contact support@orahdex.com. A different key may indicate a tampered build.
        </Item>
      </Block>

      <Block title="Requirements and limits" testId="section-android-requirements">
        <Item icon={Fingerprint} color="#6366f1" title="PRF-capable browser and passkey provider" testId="text-android-prf">
          Passkey wallets require a browser and passkey provider that support the WebAuthn PRF extension. If PRF is unavailable, OrahDEX will not fall back to weaker encryption; there is no encryption downgrade.
        </Item>
        <Item icon={Maximize2} color="#a855f7" title="Fullscreen and TWA verification" testId="text-android-twa">
          This release wraps orahdex.com in an Android WebView, so it is not a Trusted Web Activity and fullscreen depends on the app itself rather than Digital Asset Links verification. Fullscreen and origin display have not been verified on devices.
        </Item>
        <Item icon={BellOff} color="#64748b" title="Notifications" testId="text-android-notifications">
          Notifications need browser and Android permission. The current desktop notification path is not verified for Android; mobile delivery needs service-worker notification support. Background push is not implemented.
        </Item>
        <Item icon={Info} color="#EAB308" title="Security model" testId="text-android-security">
          The Android app wraps the OrahDEX web app. Wallet protection uses your existing PIN or passkey; no native biometric feature is provided by the app.
        </Item>
      </Block>
    </div>
  );
}
