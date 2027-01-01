import { useRememberedView } from "@/hooks/useRememberedView";
import { cachedWalletReadHeaders } from "@/lib/walletReadProof";
import { useState, useEffect } from "react";
import { Flame, AlertTriangle, Shield, Droplets } from "lucide-react";
import { cn } from "@/lib/utils";
import { useWalletStore } from "@/store/useWalletStore";

const API_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export function MobileStaking() {
  const [tab, setTab] = useRememberedView<"liquidity" | "earn" | "providers">("staking.tab", "liquidity", ["liquidity", "earn", "providers"]);
  const { address } = useWalletStore();
  const [legacyPositions, setLegacyPositions] = useState<any[] | null>(null);
  const [legacyPositionsFailed, setLegacyPositionsFailed] = useState(false);

  useEffect(() => {
    if (tab !== "earn" || !address) {
      setLegacyPositions(null);
      setLegacyPositionsFailed(false);
      return;
    }
    let cancelled = false;
    setLegacyPositions(null);
    setLegacyPositionsFailed(false);
    fetch(`${API_BASE}/api/staking/positions?walletAddress=${encodeURIComponent(address)}`, { cache: "no-store", headers: cachedWalletReadHeaders(address) })
      .then(async response => {
        if (!response.ok) throw new Error("Could not load legacy staking records");
        return response.json();
      })
      .then(data => {
        if (!cancelled) setLegacyPositions(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (!cancelled) setLegacyPositionsFailed(true);
      });
    return () => { cancelled = true; };
  }, [tab, address]);

  const TABS = [
    { id: "liquidity" as const, label: "Liquidity", icon: <Droplets size={13} /> },
    { id: "earn"      as const, label: "Staking",   icon: <Flame size={13} />    },
    { id: "providers" as const, label: "Providers", icon: <Shield size={13} />   },
  ];

  return (
    <div className="flex flex-col h-full overflow-hidden bg-[var(--color-bg)]">
      {/* Header */}
      <div className="px-4 pt-4 pb-2 border-b border-[var(--color-border)]">
        <div className="flex items-center gap-2 mb-3">
          <Droplets size={20} className="text-blue-400" />
          <h1 className="text-lg font-bold text-[var(--color-text)]">Staking &amp; Liquidity</h1>
        </div>
        {/* Tab bar */}
        <div className="flex gap-1 bg-[var(--color-surface)] rounded-xl p-1">
          {TABS.map(t => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={cn(
                "flex-1 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1",
                tab === t.id
                  ? "bg-blue-500 text-white shadow"
                  : "text-[var(--color-text-secondary)] hover:text-[var(--color-text)]"
              )}
            >
              {t.icon}{t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {tab === "liquidity" ? (
          <UnavailableFeature title="Liquidity deposits are disabled">
            No live liquidity pool, wallet balance check, or on-chain deposit and withdrawal settlement is configured. No funds or rewards are held here.
          </UnavailableFeature>
        ) : tab === "earn" ? (
          <>
            <UnavailableFeature title="Native staking is disabled">
              OrahDEX cannot verify a funded staking deposit or pay rewards. Existing position records are off-chain simulations and are not withdrawable.
            </UnavailableFeature>
            <div className="px-5 pb-5">
              <h3 className="mb-2 text-sm font-semibold text-[var(--color-text)]">Saved staking records</h3>
              {!address ? (
                <p className="text-xs text-[var(--color-text-secondary)]">Connect the wallet used for these records to inspect its saved history. No sample positions are shown.</p>
              ) : legacyPositions === null && !legacyPositionsFailed ? (
                <p className="text-xs text-[var(--color-text-secondary)]">Loading saved records…</p>
              ) : legacyPositionsFailed ? (
                <p className="text-xs text-[var(--color-text-secondary)]">Saved records could not be loaded.</p>
              ) : legacyPositions?.length ? (
                <div className="space-y-2">
                  {legacyPositions.map((position, index) => (
                    <div key={position.id ?? index} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--color-text)]">{position.coin} · {position.amount} recorded</span>
                        <span className="text-yellow-400">Simulation · unfunded</span>
                      </div>
                      <div className="mt-1 text-[var(--color-text-secondary)]">
                        No verified deposit, rewards, or unstake is available. Saved status: {position.legacyStatus ?? "unknown"}.
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[var(--color-text-secondary)]">No saved staking records were found for this wallet.</p>
              )}
            </div>
          </>
        ) : (
          <UnavailableFeature title="Provider listings are not verified">
            OrahDEX does not verify provider availability, rates, eligibility, or custody terms. No provider recommendations or estimated returns are shown here.
          </UnavailableFeature>
        )}
      </div>
    </div>
  );
}

function UnavailableFeature({ title, children }: { title: string; children: string }) {
  return (
    <div className="p-5">
      <div className="rounded-2xl border border-yellow-500/25 bg-yellow-500/5 p-4">
        <div className="flex items-start gap-3">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-yellow-400" />
          <div>
            <h2 className="text-sm font-semibold text-[var(--color-text)]">{title}</h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--color-text-secondary)]">{children}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Liquidity Tab ─────────────────────────────────────────────────────────────




// ── Providers Tab ─────────────────────────────────────────────────────────────




// ── Earn Tab (Native OrahDEX staking) ────────────────────────────────────────




// ── Shared stat card ─────────────────────────────────────────────────────────
