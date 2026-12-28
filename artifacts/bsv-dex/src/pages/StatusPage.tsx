import { useState, useEffect, useCallback } from "react";
import {
  CheckCircle2, AlertTriangle, XCircle, RefreshCw, Activity, Zap, Globe,
  ChevronDown, ChevronUp, Clock, Timer, AlertCircle, Server, Cpu, Wifi, Layers,
} from "lucide-react";
import { API_BASE } from "@/lib/api";
const STATUS_API_BASE = (import.meta.env.VITE_STATUS_API_BASE ?? "").trim().replace(/\/$/, "") || API_BASE;
import { BrandLogo } from "@/components/BrandLogo";
import { cn } from "@/lib/utils";
import { getOrderEngineStatus, ORDER_ENGINE_STATUS_QUERY } from "@/lib/orderEngineStatus";
import type { OrderEngineReadiness } from "@/lib/orderEngineStatus";

interface HealthService {
  name: string;
  status: "ok" | "healthy" | "degraded" | "dead" | "stuck" | "starting";
  consecutiveFails: number;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  avgDurationMs: number;
  staleSinceMs: number | null;
}

interface HealthData {
  status: "ok" | "degraded" | "outage" | "starting" | "unknown";
  uptime: number;
  timestamp: string;
  services: HealthService[];
  alerts?: string[];
}

interface DisplayService {
  id: string;
  name: string;
  group: string;
  currentStatus: "operational" | "degraded" | "outage" | "starting" | "unknown" | "ready" | "disabled";
  detail?: string;
  raw?: HealthService;
}

function svcStatus(svc: HealthService | undefined): "operational" | "degraded" | "outage" | "starting" | "unknown" {
  if (!svc) return "unknown";
  if (svc.status === "ok" || svc.status === "healthy") return "operational";
  if (svc.status === "degraded" || svc.status === "stuck") return "degraded";
  if (svc.status === "dead") return "outage";
  if (svc.status === "starting") return "starting";
  return "unknown";
}

function buildServices(
  health: HealthData | null,
  bsvChain: { online: boolean; blockHeight: number } | null,
  readiness: OrderEngineReadiness | null,
): DisplayService[] {
  const find = (name: string) => health?.services?.find(s => s.name === name);
  const make = (
    id: string, name: string, group: string,
    status: DisplayService["currentStatus"],
    detail?: string, raw?: HealthService,
  ): DisplayService => ({ id, name, group, currentStatus: status, detail, raw });

  const platformStatus: "operational" | "degraded" | "outage" | "unknown" = !health ? "unknown"
    : health.status === "ok" ? "operational"
    : health.status === "degraded" ? "degraded"
    : health.status === "outage" ? "outage"
    : "unknown";
  const apiStatus = health ? "operational" : "unknown";

  const bsvStatus: "operational" | "degraded" | "outage" | "unknown" =
    bsvChain?.online === true  ? "operational"
    : bsvChain?.online === false ? "outage"
    : "unknown";
  const orderEngine = getOrderEngineStatus(readiness);

  return [
    make("platform", "OrahDEX Platform", "Core Platform", platformStatus),
    make("api",      "REST API",         "Core Platform",  apiStatus,
      health ? `Instance up ${Math.floor((health.uptime ?? 0) / 60)} min` : undefined),
    make("order-engine", "Order Engine", "Trading Engine", orderEngine.status, orderEngine.detail),
    make("price-feed",   "Price Feed",   "Trading Engine", svcStatus(find("price-updater")),   undefined, find("price-updater")),
    make("arb-engine",   "Arb Engine",   "Trading Engine", svcStatus(find("ArbBot")),          undefined, find("ArbBot")),

    make("simpleswap-catalog", "Catalog Sync (SimpleSwap)",   "Bridge Integrations", svcStatus(find("ss-catalog-sync")),  undefined, find("ss-catalog-sync")),
    make("simpleswap",   "API Pairs (Secondary)", "Bridge Integrations", svcStatus(find("ss-pairs-sync")), undefined, find("ss-pairs-sync")),

    make("bsv-chain",  "BSV Network",  "Blockchain", bsvStatus,
      bsvChain?.blockHeight ? `Block ${bsvChain.blockHeight.toLocaleString()}` : undefined,
      find("bsv-deposit-watcher")),
    make("evm-chains", "EVM Networks", "Blockchain", svcStatus(find("evm-deposit-watcher")), undefined, find("evm-deposit-watcher")),
  ];
}

const GROUP_ICONS: Record<string, React.ReactNode> = {
  "Core Platform":       <Globe className="w-3.5 h-3.5" />,
  "Trading Engine":      <Zap className="w-3.5 h-3.5" />,
  "Bridge Integrations": <Layers className="w-3.5 h-3.5" />,
  "Blockchain":          <Activity className="w-3.5 h-3.5" />,
};

function CurrentStatusTrack({ status }: { status: DisplayService["currentStatus"] }) {
  const color = status === "operational" || status === "ready" ? "bg-emerald-400"
    : status === "degraded" ? "bg-yellow-400"
    : status === "outage" ? "bg-red-400"
    : status === "starting" ? "bg-sky-400"
    : "bg-muted-foreground/50";
  return (
    <div className="space-y-1.5">
      <div className={cn("h-1.5 rounded-full opacity-80", color)} />
      <p className="text-[10px] text-muted-foreground/70">
        Current check only · historical uptime is not tracked
      </p>
    </div>
  );
}

function StatusBadge({ status }: { status: DisplayService["currentStatus"] }) {
  if (status === "disabled") return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground bg-muted/30 border border-border rounded-full px-2.5 py-1">
      <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground" />Disabled
    </span>
  );
  if (status === "operational") return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-400 bg-emerald-400/10 border border-emerald-400/20 rounded-full px-2.5 py-1">
      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />Operational
    </span>
  );
  if (status === "degraded") return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-yellow-400 bg-yellow-400/10 border border-yellow-400/20 rounded-full px-2.5 py-1">
      <span className="w-1.5 h-1.5 rounded-full bg-yellow-400" />Degraded
    </span>
  );
  if (status === "outage") return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-400 bg-red-400/10 border border-red-400/20 rounded-full px-2.5 py-1">
      <span className="w-1.5 h-1.5 rounded-full bg-red-400" />Outage
    </span>
  );
  if (status === "starting") return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-400 bg-sky-400/10 border border-sky-400/20 rounded-full px-2.5 py-1">
      <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />Starting
    </span>
  );
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground bg-muted/30 border border-border rounded-full px-2.5 py-1">
      <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground" />Unknown
    </span>
  );
}

function OverallIcon({ overall }: { overall: "operational" | "degraded" | "outage" | "unknown" }) {
  if (overall === "operational") return (
    <div className="w-14 h-14 rounded-full bg-emerald-500/15 border-2 border-emerald-500/40 flex items-center justify-center">
      <CheckCircle2 className="w-7 h-7 text-emerald-400" />
    </div>
  );
  if (overall === "degraded") return (
    <div className="w-14 h-14 rounded-full bg-yellow-500/15 border-2 border-yellow-500/40 flex items-center justify-center">
      <AlertTriangle className="w-7 h-7 text-yellow-400" />
    </div>
  );
  if (overall === "unknown") return (
    <div className="w-14 h-14 rounded-full bg-muted/20 border-2 border-border flex items-center justify-center">
      <Activity className="w-7 h-7 text-muted-foreground" />
    </div>
  );
  return (
    <div className="w-14 h-14 rounded-full bg-red-500/15 border-2 border-red-500/40 flex items-center justify-center">
      <XCircle className="w-7 h-7 text-red-400" />
    </div>
  );
}

function relTs(iso: string | null): string {
  if (!iso) return "Never";
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 5)   return "just now";
  if (diff < 60)  return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function fmtDur(ms: number): string {
  if (!ms || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function MetricPill({ label, value, highlight }: { label: string; value: string; highlight?: "warn" | "danger" | "ok" }) {
  return (
    <div className={cn(
      "flex flex-col items-center gap-0.5 px-3 py-2 rounded-lg border text-center min-w-[70px]",
      highlight === "danger" ? "bg-red-500/10 border-red-500/20"
      : highlight === "warn" ? "bg-yellow-500/10 border-yellow-500/20"
      : highlight === "ok"   ? "bg-emerald-500/10 border-emerald-500/20"
      : "bg-muted/20 border-border/60"
    )}>
      <span className={cn(
        "text-xs font-bold",
        highlight === "danger" ? "text-red-400"
        : highlight === "warn" ? "text-yellow-400"
        : highlight === "ok"   ? "text-emerald-400"
        : "text-foreground"
      )}>{value}</span>
      <span className="text-[10px] text-muted-foreground uppercase tracking-wider">{label}</span>
    </div>
  );
}

function ServiceRow({ svc }: { svc: DisplayService }) {
  const [expanded, setExpanded] = useState(false);
  const hasMetrics = !!svc.raw;

  return (
    <div className="py-4" data-testid={`status-${svc.id}`}>
      <div
        className={cn("flex items-center justify-between mb-2.5", hasMetrics && "cursor-pointer group")}
        onClick={() => hasMetrics && setExpanded(e => !e)}
      >
        <div className="flex items-center gap-2.5">
          {svc.currentStatus === "operational" || svc.currentStatus === "ready" ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : svc.currentStatus === "degraded" ? (
            <AlertTriangle className="w-4 h-4 text-yellow-400 shrink-0" />
          ) : svc.currentStatus === "outage" ? (
            <XCircle className="w-4 h-4 text-red-400 shrink-0" />
          ) : svc.currentStatus === "starting" ? (
            <Clock className="w-4 h-4 text-sky-400 shrink-0" />
          ) : (
            <div className="w-4 h-4 rounded-full border border-muted-foreground shrink-0" />
          )}
          <span className="text-sm font-medium text-foreground">{svc.name}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className={cn(
            "text-sm font-semibold",
            svc.currentStatus === "operational" || svc.currentStatus === "ready" ? "text-[#4F63EF]"
            : svc.currentStatus === "degraded"  ? "text-yellow-400"
            : svc.currentStatus === "starting"  ? "text-sky-400"
            : svc.currentStatus === "unknown" || svc.currentStatus === "disabled" ? "text-muted-foreground"
            : "text-red-400"
          )}>
            {svc.currentStatus === "operational" ? "Operational"
              : svc.currentStatus === "ready" ? "Ready"
              : svc.currentStatus === "disabled" ? "Disabled"
              : svc.currentStatus === "degraded" ? "Degraded"
              : svc.currentStatus === "outage" ? "Outage"
              : svc.currentStatus === "starting" ? "Starting"
              : "Unknown"}
          </span>
          {hasMetrics && (
            expanded
              ? <ChevronUp className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground transition-colors" />
              : <ChevronDown className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground transition-colors" />
          )}
        </div>
      </div>

      {svc.detail && <p className="text-xs text-muted-foreground mb-2.5 leading-relaxed">{svc.detail}</p>}
      <CurrentStatusTrack status={svc.currentStatus} />

      {expanded && svc.raw && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap gap-2">
            <MetricPill
              label="Last Success"
              value={relTs(svc.raw.lastSuccessAt)}
              highlight={!svc.raw.lastSuccessAt ? "danger" : undefined}
            />
            <MetricPill
              label="Last Run"
              value={relTs(svc.raw.lastRunAt)}
            />
            <MetricPill
              label="Avg Duration"
              value={fmtDur(svc.raw.avgDurationMs)}
            />
            <MetricPill
              label="Consec. Fails"
              value={String(svc.raw.consecutiveFails)}
              highlight={svc.raw.consecutiveFails > 3 ? "danger" : svc.raw.consecutiveFails > 0 ? "warn" : "ok"}
            />
            {svc.raw.staleSinceMs !== null && svc.raw.staleSinceMs > 0 && (
              <MetricPill
                label="Stale For"
                value={fmtDur(svc.raw.staleSinceMs)}
                highlight={svc.raw.staleSinceMs > 60000 ? "danger" : "warn"}
              />
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="font-mono bg-muted/30 border border-border/50 rounded px-1.5 py-0.5">
              {svc.raw.name}
            </span>
            <span>·</span>
            <span className={cn(
              "font-semibold",
              svc.raw.status === "ok" || svc.raw.status === "healthy" ? "text-emerald-400"
              : svc.raw.status === "dead" ? "text-red-400"
              : "text-yellow-400"
            )}>
              {svc.raw.status.toUpperCase()}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

function InternalMonitorRow({ svc }: { svc: HealthService }) {
  const statusColor =
    svc.status === "ok" || svc.status === "healthy" ? "text-emerald-400"
    : svc.status === "dead"  ? "text-red-400"
    : svc.status === "stuck" ? "text-orange-400"
    : "text-yellow-400";
  const dot =
    svc.status === "ok" || svc.status === "healthy" ? "bg-emerald-400"
    : svc.status === "dead"  ? "bg-red-400 animate-pulse"
    : svc.status === "stuck" ? "bg-orange-400 animate-pulse"
    : "bg-yellow-400";

  return (
    <div className="py-3 grid grid-cols-[1fr_auto] gap-x-3 items-start">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", dot)} />
          <span className="text-xs font-mono text-foreground truncate">{svc.name}</span>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-1.5 pl-3.5">
          <span className="text-[10px] text-muted-foreground flex items-center gap-1">
            <Clock className="w-2.5 h-2.5" />Last run: {relTs(svc.lastRunAt)}
          </span>
          <span className="text-[10px] text-muted-foreground flex items-center gap-1">
            <CheckCircle2 className="w-2.5 h-2.5" />Last ok: {relTs(svc.lastSuccessAt)}
          </span>
          <span className="text-[10px] text-muted-foreground flex items-center gap-1">
            <Timer className="w-2.5 h-2.5" />Avg: {fmtDur(svc.avgDurationMs)}
          </span>
          {svc.consecutiveFails > 0 && (
            <span className="text-[10px] text-red-400 font-medium flex items-center gap-1">
              <AlertCircle className="w-2.5 h-2.5" />{svc.consecutiveFails} fails
            </span>
          )}
        </div>
      </div>
      <span className={cn("text-[10px] font-bold uppercase tracking-wide shrink-0 mt-0.5", statusColor)}>
        {svc.status}
      </span>
    </div>
  );
}

export function StatusPage() {
  const [health, setHealth]     = useState<HealthData | null>(null);
  const [tradingReadiness, setTradingReadiness] = useState<OrderEngineReadiness | null>(null);
  const [bsvChain, setBsvChain] = useState<{ online: boolean; blockHeight: number } | null>(null);
  const [loading, setLoading]   = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [refreshing, setRefreshing]   = useState(false);
  const [statusRefreshKey, setStatusRefreshKey] = useState(0);
  const [pairCounts, setPairCounts] = useState<{ active: number; total: number } | null>(null);
  const [pairCountsLoading, setPairCountsLoading] = useState(true);

  const fetchHealth = useCallback(async (showRefresh = false) => {
    if (showRefresh) setRefreshing(true);
    try {
      const r = await fetch(`${STATUS_API_BASE}/health`, { cache: "no-store" });
      if (r.ok) {
        const d: HealthData = await r.json();
        setHealth(d);
        setLastUpdated(new Date());
      } else {
        setHealth(null);
        setLastUpdated(null);
      }
    } catch {
      setHealth(null);
      setLastUpdated(null);
    }
    finally { setLoading(false); setRefreshing(false); }
  }, []);

  useEffect(() => {
    fetchHealth();
    const t = setInterval(() => fetchHealth(), 30_000);
    return () => clearInterval(t);
  }, [fetchHealth]);

  useEffect(() => {
    let cancelled = false;
    let controller: AbortController | undefined;
    let pending = false;
    const fetchReadiness = async () => {
      if (pending) return;
      pending = true;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 15_000);
      try {
        const response = await fetch(`${STATUS_API_BASE}/order-engine/status?${ORDER_ENGINE_STATUS_QUERY}`, {
          cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error("Readiness unavailable");
        const data: OrderEngineReadiness = await response.json();
        if (!cancelled) setTradingReadiness(data);
      } catch {
        if (!cancelled) setTradingReadiness(null);
      } finally {
        clearTimeout(timeout);
        pending = false;
      }
    };
    void fetchReadiness();
    const timer = setInterval(fetchReadiness, 30_000);
    return () => { cancelled = true; clearInterval(timer); controller?.abort(); };
  }, [statusRefreshKey]);

  useEffect(() => {
    let cancelled = false;
    const fetchBsvStatus = async () => {
      try {
        const response = await fetch(`${STATUS_API_BASE}/bsv-status`, { cache: "no-store" });
        if (!response.ok) throw new Error("BSV status unavailable");
        const data = await response.json();
        if (!cancelled && typeof data?.online === "boolean") {
          setBsvChain({
            online: data.online,
            blockHeight: Number.isFinite(Number(data.blockHeight)) ? Number(data.blockHeight) : 0,
          });
        }
      } catch {
        if (!cancelled) setBsvChain(null);
      }
    };
    fetchBsvStatus();
    const timer = setInterval(fetchBsvStatus, 30_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const fetchPairCounts = async () => {
      try {
        const response = await fetch(`${STATUS_API_BASE}/letsexchange/pairs/count?all=true`, { cache: "no-store" });
        if (!response.ok) throw new Error("Exchange pair counts unavailable");
        const data = await response.json();
        const active = Number(data?.activeExchangePairs);
        const total = Number(data?.totalExchangePairs);
        if (
          !cancelled &&
          Number.isSafeInteger(active) &&
          Number.isSafeInteger(total) &&
          active >= 0 &&
          total >= active
        ) {
          setPairCounts({ active, total });
        }
      } catch {
        if (!cancelled) setPairCounts(null);
      } finally {
        if (!cancelled) setPairCountsLoading(false);
      }
    };
    fetchPairCounts();
    const timer = setInterval(fetchPairCounts, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const services = buildServices(health, bsvChain, tradingReadiness);
  const anyOutage   = services.some(s => s.currentStatus === "outage");
  const anyDegraded = services.some(s => s.currentStatus === "degraded");
  const overall: "operational" | "degraded" | "outage" | "unknown" =
    loading || !health || health.status === "starting" || health.status === "unknown" ? "unknown"
    : anyOutage || health.status === "outage" ? "outage"
    : anyDegraded || health.status === "degraded" ? "degraded"
    : health.status === "ok" ? "operational" : "unknown";

  const overallLabel =
    overall === "operational" ? "All Monitored Services Operational"
    : overall === "degraded"  ? "Partial System Degradation"
    : overall === "outage"    ? "System Outage Detected"
    : loading ? "Checking Status…" : health ? "Checks Starting" : "Status Unavailable";

  const groups = ["Core Platform", "Trading Engine", "Bridge Integrations", "Blockchain"];

  const relativeTime = (d: Date | null) => {
    if (!d) return "—";
    const diff = Math.floor((Date.now() - d.getTime()) / 1000);
    if (diff < 5)   return "just now";
    if (diff < 60)  return `${diff}s ago`;
    return `${Math.floor(diff / 60)}m ago`;
  };

  const fmtUptime = (sec: number) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
    if (h > 0)   return `${h}h ${m}m`;
    return `${m}m`;
  };

  const alerts = health?.alerts ?? [];

  return (
    <div className="min-h-screen bg-background">
      {/* Top bar */}
      <div className="border-b border-border/50 bg-card/50 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-2xl mx-auto px-4 py-3 flex items-center justify-between">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-3">
              <BrandLogo textSize="text-base" tooltip={false} />
              <span className="text-xs text-muted-foreground font-medium border-l border-border pl-3">Status</span>
            </div>
            {pairCounts !== null && (
              <div className="pl-0.5" data-testid="status-exchange-pair-counts">
                <div className="text-[10px] text-muted-foreground/80">
                  {pairCounts.active.toLocaleString()} active / {pairCounts.total.toLocaleString()} configured market pairs
                </div>
                <div className="text-[9px] text-muted-foreground/60">
                  Configured counts do not establish that order execution is available
                </div>
              </div>
            )}
            {!pairCountsLoading && pairCounts === null && (
              <span className="pl-0.5 text-[10px] text-amber-400" data-testid="status-exchange-pair-count-unavailable">
                Exchange pair count unavailable
              </span>
            )}
          </div>
          <a href="/" className="text-xs text-muted-foreground hover:text-foreground transition-colors">
            ← Back to OrahDEX
          </a>
        </div>
      </div>

      <div className="max-w-2xl mx-auto px-4 pb-16">

        {/* Alert banner */}
        {alerts.length > 0 && (
          <div className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
            <div className="flex items-center gap-2 mb-1">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span className="text-sm font-semibold text-red-400">Active Alerts</span>
            </div>
            <ul className="space-y-0.5 pl-6 list-disc">
              {alerts.map((a, i) => (
                <li key={i} className="text-xs text-red-300/80">{a}</li>
              ))}
            </ul>
          </div>
        )}

        {/* Hero section */}
        <div className="py-10 flex flex-col items-center gap-4 text-center">
          <OverallIcon overall={overall} />
          <div>
            <h1 className="text-2xl font-bold text-foreground">{overallLabel}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {overall === "operational"  ? "Monitored service checks are healthy. Service health does not mean trading, deposits, withdrawals or provider execution are enabled — they may remain disabled independently."
               : overall === "degraded"  ? "Some services are experiencing issues. Our team is investigating."
               : overall === "outage"    ? "We are aware of the issue and working to restore service."
               : loading ? "Fetching live status data…"
               : health ? "Some service checks have not completed their first run yet."
               : "Live service status could not be confirmed."}
            </p>
          </div>
          <div className="flex items-center gap-3 text-xs text-muted-foreground mt-1">
            <span>
              {(() => {
                const serverTime = health?.timestamp ? new Date(health.timestamp) : null;
                const serverValid = serverTime !== null && !Number.isNaN(serverTime.getTime());
                const stale = serverValid && Date.now() - serverTime.getTime() > 90_000;
                return `Server observed: ${serverValid ? relativeTime(serverTime) : "unavailable"}${stale ? " (stale)" : ""} · Retrieved by your browser: ${relativeTime(lastUpdated)}`;
              })()}
            </span>
            <button
              onClick={() => { void fetchHealth(true); setStatusRefreshKey(key => key + 1); }}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-muted/30 border border-border hover:bg-muted/60 transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${refreshing ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* System metrics strip */}
        {health && (
          <div className="mb-4 grid grid-cols-3 gap-3">
            <div className="rounded-xl border border-border bg-card px-4 py-3 flex items-center gap-3">
              <Server className="w-4 h-4 text-[#4F63EF] shrink-0" />
              <div>
                <p className="text-xs text-muted-foreground">Instance Uptime</p>
                <p className="text-sm font-bold text-foreground">{fmtUptime(health.uptime)}</p>
              </div>
            </div>
            <div className="rounded-xl border border-border bg-card px-4 py-3 flex items-center gap-3">
              <Cpu className="w-4 h-4 text-emerald-400 shrink-0" />
              <div>
                <p className="text-xs text-muted-foreground">BSV Block</p>
                <p className="text-sm font-bold text-foreground">
                  {bsvChain?.blockHeight
                    ? `#${bsvChain.blockHeight.toLocaleString()}`
                    : "—"}
                </p>
              </div>
            </div>
            <div className="rounded-xl border border-border bg-card px-4 py-3 flex items-center gap-3">
              <Wifi className="w-4 h-4 text-sky-400 shrink-0" />
              <div>
                <p className="text-xs text-muted-foreground">BSV Network</p>
                <p className={cn(
                  "text-sm font-bold",
                  bsvChain?.online ? "text-emerald-400" : bsvChain ? "text-red-400" : "text-muted-foreground"
                )}>
                  {bsvChain?.online ? "Online" : bsvChain ? "Offline" : "—"}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Service groups */}
        {groups.map(group => {
          const groupServices  = services.filter(s => s.group === group);
          // "Unknown" means no check data for that component (e.g. a feature
          // that is not configured). It must not drag the whole group into
          // Unknown while every monitored service in it is operational.
          const known          = groupServices.filter(s => s.currentStatus !== "unknown");
          const groupOutage    = known.some(s => s.currentStatus === "outage");
          const groupDegraded  = known.some(s => s.currentStatus === "degraded");
          const groupStarting  = known.some(s => s.currentStatus === "starting");
          const groupDisabled  = known.some(s => s.currentStatus === "disabled");
          const groupUnknown   = known.length === 0 || groupServices.some(s => s.id === "order-engine" && s.currentStatus === "unknown");
          const groupOverall   = groupOutage ? "outage" : groupDegraded ? "degraded" : groupStarting ? "starting" : groupDisabled ? "disabled" : groupUnknown ? "unknown" : "operational";

          return (
            <div key={group} className="mb-4 rounded-2xl border border-border bg-card overflow-hidden">
              <div className="px-5 py-3 border-b border-border/60 flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <span className="text-muted-foreground">{GROUP_ICONS[group]}</span>
                  {group}
                </div>
                <StatusBadge status={groupOverall} />
              </div>
              <div className="px-5 divide-y divide-border/40">
                {groupServices.map(svc => (
                  <ServiceRow key={svc.id} svc={svc} />
                ))}
              </div>
            </div>
          );
        })}

        {/* Internal monitors — all raw services */}
        {health?.services && health.services.length > 0 && (
          <div className="mb-4 rounded-2xl border border-border bg-card overflow-hidden">
            <div className="px-5 py-3 border-b border-border/60 flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Activity className="w-3.5 h-3.5 text-muted-foreground" />
                Internal Monitors
              </div>
              <span className="text-xs text-muted-foreground">{health.services.length} workers</span>
            </div>
            <div className="px-5 divide-y divide-border/30">
              {health.services.map(svc => (
                <InternalMonitorRow key={svc.name} svc={svc} />
              ))}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="mt-6 text-center text-xs text-muted-foreground/50 space-y-1">
          <p>OrahDEX System Status · Auto-refreshes every 30 s</p>
          {health?.timestamp && (
            <p>Server time: {new Date(health.timestamp).toUTCString()}</p>
          )}
        </div>
      </div>
    </div>
  );
}
