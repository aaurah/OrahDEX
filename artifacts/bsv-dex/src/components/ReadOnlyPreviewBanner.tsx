import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";
import { installReadOnlyPreviewGuards } from "@/lib/readOnlyPreview";

export function ReadOnlyPreviewBanner() {
  useEffect(() => {
    installReadOnlyPreviewGuards();
  }, []);
  const { data, isPending, isError } = useQuery({
    queryKey: ["read-only-preview-market-freshness"],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/markets?limit=1`, { cache: "no-store" });
      if (!response.ok) throw new Error("Market provider is unavailable.");
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error("Market provider response is invalid.");
      return rows[0] ?? null;
    },
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });
  const timestamp = data?.updatedAt ? new Date(data.updatedAt) : null;
  const updatedLabel = timestamp && Number.isFinite(timestamp.getTime())
    ? timestamp.toLocaleTimeString()
    : null;
  const marketStatus = isPending
    ? "checking public spot data…"
    : isError || !data
      ? "market data unavailable; no estimate substituted"
      : `${data.source === "kraken-spot-24h" ? "Kraken spot" : data.source ?? "Public spot"}${updatedLabel ? ` · updated ${updatedLabel}` : " · update time unavailable"}`;
  return (
    <div
      role="status"
      className="sticky top-0 z-[10000] border-b border-emerald-400/30 bg-[#06140d]/95 px-3 py-1.5 text-center text-[11px] font-medium tracking-wide text-emerald-200 backdrop-blur"
      style={{ paddingTop: "max(0.375rem, env(safe-area-inset-top))" }}
    >
      Independent read-only preview · {marketStatus} · signing, orders, swaps and withdrawals are disabled
    </div>
  );
}
