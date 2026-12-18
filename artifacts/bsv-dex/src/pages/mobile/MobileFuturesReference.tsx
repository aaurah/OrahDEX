import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlignJustify, AlertTriangle, RefreshCw } from "lucide-react";
import { CoinLogo } from "@/components/CoinLogo";
import { MobileMarketSelector } from "@/components/mobile/MobileMarketSelector";

const API_BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type FuturesReference = {
  symbol: string;
  baseAsset: string;
  markPrice: number;
  source: "hyperliquid";
  executionAvailable: false;
};

export function MobileFuturesReference({ symbol }: { symbol: string }) {
  const [selectorOpen, setSelectorOpen] = useState(false);
  const base = symbol.split(/[/-]/)[0]?.toUpperCase() ?? "";
  const referenceQuery = useQuery({
    queryKey: ["mobile-futures-reference", base],
    queryFn: async (): Promise<FuturesReference | null> => {
      const response = await fetch(`${API_BASE}/api/futures/markets`, { cache: "no-store" });
      if (!response.ok) throw new Error("External futures references are unavailable.");
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error("Invalid futures reference response.");
      return data.find((market: any) =>
        market?.source === "hyperliquid" &&
        market?.executionAvailable === false &&
        String(market?.baseAsset ?? "").toUpperCase() === base &&
        Number(market?.markPrice) > 0
      ) ?? null;
    },
    enabled: Boolean(base),
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: 1,
  });
  const market = referenceQuery.data;
  const markPrice = Number(market?.markPrice);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <header className="mobile-trade-header flex shrink-0 items-center gap-3 px-3 py-3 backdrop-blur-xl">
        <button
          type="button"
          onClick={() => setSelectorOpen(true)}
          className="shrink-0 p-1.5 text-muted-foreground"
          aria-label="Select futures reference market"
        >
          <AlignJustify size={19} />
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <CoinLogo symbol={base} size={20} />
          <span className="truncate text-base font-bold">{base}/USDT-PERP</span>
          <span className="shrink-0 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[9px] font-bold text-sky-300">
            REFERENCE
          </span>
        </div>
      </header>

      <main className="flex-1 space-y-4 overflow-y-auto px-4 py-4 pb-24">
        <section className="rounded-2xl border border-border bg-card p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">External mark price</p>
          {referenceQuery.isPending ? (
            <p className="mt-3 text-sm text-muted-foreground">Loading external reference…</p>
          ) : referenceQuery.isError ? (
            <p className="mt-3 text-sm text-muted-foreground">External reference unavailable.</p>
          ) : market && Number.isFinite(markPrice) && markPrice > 0 ? (
            <>
              <p className="mt-2 text-3xl font-bold tabular-nums">
                ${markPrice.toLocaleString(undefined, { maximumFractionDigits: 8 })}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">Source: Hyperliquid · reference data only</p>
            </>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">No live external reference is available for {base}.</p>
          )}
        </section>

        <section className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-300" />
            <div>
              <h1 className="text-sm font-bold text-amber-100">Futures execution is disabled</h1>
              <p className="mt-2 text-xs leading-relaxed text-amber-100/80">
                This page shows an external market reference, not OrahDEX liquidity or an executable quote.
                Opening, closing, and funding futures positions are unavailable.
              </p>
            </div>
          </div>
        </section>

        <button
          type="button"
          onClick={() => void referenceQuery.refetch()}
          disabled={referenceQuery.isFetching}
          className="flex w-full items-center justify-center gap-2 rounded-xl border border-border px-4 py-3 text-sm font-semibold text-muted-foreground disabled:opacity-50"
        >
          <RefreshCw size={15} className={referenceQuery.isFetching ? "animate-spin" : ""} />
          Refresh reference
        </button>
      </main>

      <MobileMarketSelector
        open={selectorOpen}
        onClose={() => setSelectorOpen(false)}
        currentSymbol={`${base}/USDT-PERP`}
        defaultCat="futures"
        mode="futures"
      />
    </div>
  );
}
