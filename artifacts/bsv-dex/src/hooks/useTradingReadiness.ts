import { useQuery } from "@tanstack/react-query";
import type { TradingReadinessResponse } from "@/lib/ethereumOrderbookReadiness";

export {
  getEthereumOrderbookBlockerMessage,
} from "@/lib/ethereumOrderbookReadiness";
export type { TradingReadinessResponse } from "@/lib/ethereumOrderbookReadiness";

export interface UseTradingReadinessOptions {
  walletChainId?: number | null;
  walletAddress?: string | null;
  enabled?: boolean;
  refetchIntervalMs?: number;
}

export function useTradingReadiness(
  apiBase: string,
  symbol: string,
  options: UseTradingReadinessOptions = {},
) {
  const {
    walletChainId = null,
    walletAddress = null,
    enabled = true,
    refetchIntervalMs = 5_000,
  } = options;
  const normalizedWalletAddress = walletAddress?.trim().toLowerCase() || null;
  return useQuery({
    queryKey: [
      "trading-route-readiness",
      symbol,
      walletChainId ?? null,
      normalizedWalletAddress,
    ],
    queryFn: async (): Promise<TradingReadinessResponse> => {
      const params = new URLSearchParams({ symbol });
      if (walletChainId != null) params.set("walletChainId", String(walletChainId));
      if (normalizedWalletAddress) params.set("walletAddress", normalizedWalletAddress);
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
