import { useState, useEffect } from "react";
import { Droplets } from "lucide-react";
import { cachedWalletReadHeaders } from "@/lib/walletReadProof";
import { useWalletStore } from "@/store/useWalletStore";
import { useLiquidityStore } from "@/store/useLiquidityStore";

const LP_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type LegacyLiquidityApiRecord = {
  id: string;
  pool: string;
  coin: string;
  amount: string;
  status: string;
  legacyStatus?: string;
  startedAt?: string;
};

export function MobileLiquidity() {
  const { address: walletAddress } = useWalletStore();
  const { getUserPositions } = useLiquidityStore();
  const [legacyPositions, setLegacyPositions] = useState<LegacyLiquidityApiRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const localPositions = walletAddress ? Object.entries(getUserPositions(walletAddress)) : [];

  useEffect(() => {
    if (!walletAddress) {
      setLegacyPositions([]);
      setLoadError(null);
      return;
    }

    let active = true;
    setIsLoading(true);
    setLoadError(null);
    fetch(`${LP_BASE}/api/lp/positions?walletAddress=${encodeURIComponent(walletAddress)}`, { cache: "no-store", headers: cachedWalletReadHeaders(walletAddress) })
      .then(async response => {
        if (!response.ok) throw new Error("Could not load saved records");
        return response.json();
      })
      .then(data => {
        if (active) setLegacyPositions(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (active) setLoadError("Saved server-side records could not be loaded.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => { active = false; };
  }, [walletAddress]);

  return (
    <div className="flex h-full flex-col bg-background">
      <header className="shrink-0 border-b border-border px-4 py-4">
        <div className="flex items-center gap-2">
          <Droplets size={18} className="text-primary" />
          <h1 className="text-base font-bold">Liquidity</h1>
        </div>
      </header>

      <main className="flex-1 space-y-4 overflow-y-auto px-4 py-4 pb-24">
        <div className="rounded-xl border border-yellow-500/30 bg-yellow-500/10 p-3 text-xs leading-relaxed text-yellow-100">
          <strong>Liquidity deposits and withdrawals are disabled.</strong> No active funded pool or verified settlement is available. Existing records are history only; they do not represent funds, rewards, or withdrawable balances.
        </div>

        {!walletAddress ? (
          <p className="text-sm text-muted-foreground">Connect a wallet to review saved legacy records.</p>
        ) : (
          <>
            <section className="space-y-2">
              <h2 className="text-sm font-semibold">Saved server records</h2>
              {isLoading && <p className="text-xs text-muted-foreground">Loading saved records…</p>}
              {loadError && <p className="text-xs text-destructive">{loadError}</p>}
              {!isLoading && !loadError && legacyPositions.length === 0 && (
                <p className="text-xs text-muted-foreground">No saved server records were found.</p>
              )}
              {legacyPositions.map((position, index) => (
                <article key={position.id || index} className="rounded-xl border border-border bg-card p-3">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-sm font-medium">{position.pool} · {position.coin}</p>
                    <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-[10px] text-muted-foreground">Simulation · unfunded</span>
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">Recorded amount: {position.amount}</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">Previous status: {position.legacyStatus ?? position.status}. No withdrawal or reward is available.</p>
                </article>
              ))}
            </section>

            <section className="space-y-2">
              <h2 className="text-sm font-semibold">Local entries</h2>
              {localPositions.length === 0 ? (
                <p className="text-xs text-muted-foreground">No local liquidity entries were found.</p>
              ) : localPositions.map(([poolId, position]) => (
                <article key={poolId} className="rounded-xl border border-border bg-card p-3">
                  <p className="text-sm font-medium">{poolId}</p>
                  <p className="mt-2 text-xs text-muted-foreground">Recorded LP tokens: {position.lpTokens}</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">Local history only. This entry is not proof of a deposit or current balance.</p>
                </article>
              ))}
            </section>
          </>
        )}
      </main>
    </div>
  );
}
