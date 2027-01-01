import { useState, useEffect } from "react";
import { useSEO } from "@/hooks/useSEO";
import { AlertTriangle } from "lucide-react";
import { cachedWalletReadHeaders } from "@/lib/walletReadProof";
import { useWalletStore } from "@/store/useWalletStore";
import { useLiquidityStore } from "@/store/useLiquidityStore";

const LP_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export function Liquidity() {
  useSEO({
    title: "Liquidity deposits unavailable",
    description: "OrahDEX liquidity deposits and withdrawals are paused until wallet balances and settlement can be independently verified.",
    keywords: "OrahDEX liquidity status",
    url: "/liquidity",
  });

  const { address: walletAddress } = useWalletStore();
  const { getUserPositions } = useLiquidityStore();
  const localRecords = walletAddress ? Object.entries(getUserPositions(walletAddress)) : [];
  const [serverRecords, setServerRecords] = useState<any[] | null>(null);
  const [serverRecordsFailed, setServerRecordsFailed] = useState(false);

  useEffect(() => {
    if (!walletAddress) {
      setServerRecords([]);
      setServerRecordsFailed(false);
      return;
    }
    let cancelled = false;
    setServerRecords(null);
    setServerRecordsFailed(false);
    fetch(`${LP_BASE}/api/lp/positions?walletAddress=${encodeURIComponent(walletAddress)}`, { cache: "no-store", headers: cachedWalletReadHeaders(walletAddress) })
      .then(async response => {
        if (!response.ok) throw new Error("Could not load saved liquidity records");
        return response.json();
      })
      .then(data => {
        if (!cancelled) setServerRecords(Array.isArray(data) ? data : (Array.isArray(data.positions) ? data.positions : []));
      })
      .catch(() => {
        if (!cancelled) setServerRecordsFailed(true);
      });
    return () => { cancelled = true; };
  }, [walletAddress]);

  return (
    <main className="min-h-screen bg-background p-4 md:p-6">
      <section className="mx-auto max-w-3xl rounded-2xl border border-yellow-500/25 bg-yellow-500/5 p-5">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-yellow-400" />
          <div>
            <h1 className="text-lg font-semibold text-foreground">Liquidity deposits and withdrawals are disabled</h1>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              OrahDEX cannot currently verify wallet balances, pool ownership, deposit settlement, or withdrawal recovery. No new liquidity action can be started here; no APR or rewards are promised.
            </p>
          </div>
        </div>

        <div className="mt-5 border-t border-yellow-500/15 pt-4">
          <h2 className="text-sm font-semibold text-foreground">Saved liquidity records</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Records are preserved as history only. They are not proof of funds, pool shares, or withdrawable balances.
          </p>
          {!walletAddress ? (
            <p className="mt-3 text-xs text-muted-foreground">Connect the wallet used for these records to view its saved entries.</p>
          ) : (
            <>
              <div className="mt-3 space-y-2">
                {localRecords.map(([poolId, record]) => (
                  <div key={`local-${poolId}`} className="rounded-xl border border-border/60 bg-background/60 p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{poolId}</span>
                      <span className="text-yellow-300">Browser record · unverified</span>
                    </div>
                    <div className="mt-1 text-muted-foreground">
                      Recorded units: {record.lpTokens} · no OrahDEX withdrawal or reward is available
                    </div>
                    {record.txHash && <div className="mt-1 break-all text-muted-foreground">Transaction reference: {record.txHash}</div>}
                  </div>
                ))}
                {serverRecords?.map((record, index) => (
                  <div key={`server-${record.id ?? index}`} className="rounded-xl border border-border/60 bg-background/60 p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">{record.pool ?? record.coin ?? "Liquidity record"}</span>
                      <span className="text-yellow-300">Server simulation · unfunded</span>
                    </div>
                    <div className="mt-1 text-muted-foreground">
                      No verified deposit, rewards, or withdrawal. Recorded amount: {record.amount ?? "—"}
                    </div>
                  </div>
                ))}
              </div>
              {serverRecords === null && !serverRecordsFailed && <p className="mt-3 text-xs text-muted-foreground">Loading saved server records…</p>}
              {serverRecordsFailed && <p className="mt-3 text-xs text-muted-foreground">Server records could not be loaded; browser-saved entries remain visible.</p>}
              {localRecords.length === 0 && serverRecords?.length === 0 && <p className="mt-3 text-xs text-muted-foreground">No saved records were found for this wallet.</p>}
            </>
          )}
        </div>
      </section>
    </main>
  );
}
