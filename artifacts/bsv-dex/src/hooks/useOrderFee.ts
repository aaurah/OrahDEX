import { useQuery } from "@tanstack/react-query";
import { resolveOrderFee, type OrderFee } from "@/lib/orderFee";

/**
 * FE02: fetch the per-market taker fee for `symbol` (markets.taker_fee via
 * GET /markets/:symbol — the same value the matching engine charges) and
 * resolve it against the Ethereum escrow fee when that route is the one
 * that will settle the order.
 */
export function useOrderFee(input: {
  apiBase: string;
  symbol: string;
  walletOrderbookAvailable: boolean;
  escrowFeeBps?: unknown;
}): OrderFee & { pending: boolean } {
  const { apiBase, symbol } = input;
  const query = useQuery({
    queryKey: ["order-fee-market", symbol],
    queryFn: async (): Promise<{ symbol?: unknown; takerFee?: unknown }> => {
      const response = await fetch(
        `${apiBase.replace(/\/$/, "")}/markets/${encodeURIComponent(symbol)}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error("Market fee configuration could not be read");
      return await response.json() as { symbol?: unknown; takerFee?: unknown };
    },
    // The escrow fee governs the wallet route; no market lookup is needed.
    enabled: Boolean(symbol) && !input.walletOrderbookAvailable,
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false,
  });

  // A fee for a different pair must never label this order.
  const marketTakerFee =
    query.data && typeof query.data.symbol === "string" &&
    query.data.symbol.toUpperCase() === symbol.toUpperCase()
      ? query.data.takerFee
      : undefined;

  return {
    ...resolveOrderFee({
      walletOrderbookAvailable: input.walletOrderbookAvailable,
      escrowFeeBps: input.escrowFeeBps,
      marketTakerFee,
    }),
    pending: !input.walletOrderbookAvailable && query.isPending,
  };
}
