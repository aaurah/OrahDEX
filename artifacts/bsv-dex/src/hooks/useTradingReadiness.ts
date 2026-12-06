import { useQuery } from "@tanstack/react-query";
import type { TradingReadinessResponse } from "@/lib/ethereumOrderbookReadiness";

export {
  getEthereumOrderbookBlockerMessage,
} from "@/lib/ethereumOrderbookReadiness";
export type { TradingReadinessResponse } from "@/lib/ethereumOrderbookReadiness";

export function useTradingReadiness(
  apiBase: string,
  symbol: string,
  walletChainId: number | null | undefined,
  enabled = true,
  refetchIntervalMs = 5_000,
) {
  return useQuery({
    queryKey: ["trading-route-readiness", apiBase.replace(/\/$/, ""), symbol, walletChainId ?? null],
    queryFn: async (): Promise<TradingReadinessResponse> => {
      const params = new URLSearchParams({ symbol });
      if (walletChainId != null) params.set("walletChainId", String(walletChainId));
      const response = await fetch(
        `${apiBase.replace(/\/$/, "")}/trading/readiness?${params.toString()}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error("Ethereum orderbook readiness could not be verified.");
      return response.json();
    },
    enabled: enabled && Boolean(symbol),
    staleTime: 0,
    refetchInterval: enabled ? refetchIntervalMs : false,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: true,
    retry: false,
  });
}
