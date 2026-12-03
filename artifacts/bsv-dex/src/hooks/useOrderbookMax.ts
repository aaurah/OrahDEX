import { useQuery } from "@tanstack/react-query";
import { estimateNativeOrderbookMaxGas } from "@/lib/escrow";
import { maxBuyBaseUnits } from "@/lib/orderAmountMath";

export function useOrderbookMax(params: {
  enabled: boolean; address?: string | null; chainId?: number | null;
  escrowAddress?: string; side: "buy" | "sell"; base: string; quote: string;
  price: string; priceRaw: bigint; baseRaw: bigint; quoteRaw: bigint; feeBps?: number;
}) {
  const nativeSpend = (params.side === "buy" ? params.quote : params.base).toUpperCase() === "ETH";
  const feeKnown = typeof params.feeBps === "number" && Number.isInteger(params.feeBps) &&
    params.feeBps >= 0 && params.feeBps <= 200;
  const enabled = params.enabled && nativeSpend && params.chainId === 1 &&
    !!params.address && !!params.escrowAddress && params.priceRaw > 0n && feeKnown;
  const query = useQuery({
    queryKey: ["orderbook-max-gas", params.address?.toLowerCase(), params.chainId,
      params.escrowAddress?.toLowerCase(), params.side, params.base, params.quote, params.price],
    enabled,
    queryFn: async () => {
      try {
        return await estimateNativeOrderbookMaxGas({
          from: params.address!, chainId: params.chainId!, escrowAddress: params.escrowAddress!,
          side: params.side, base: params.base, quote: params.quote, price: params.price,
        });
      } catch {
        throw new Error("Live network fees could not be verified. MAX stays unavailable; retry when the fee estimate is available.");
      }
    },
    retry: false, staleTime: 10_000, gcTime: 30_000, refetchInterval: enabled ? 15_000 : false,
  });
  const ready = !nativeSpend || (enabled && !query.isError && !!query.data &&
    Date.now() - query.data.observedAt <= 30_000);
  const reserve = ready && nativeSpend ? query.data!.reserve : 0n;
  const raw = params.side === "buy" ? params.quoteRaw : params.baseRaw;
  const balance = nativeSpend && query.data && query.data.nativeBalance < raw
    ? query.data.nativeBalance : raw;
  const maxBaseRaw = !ready ? 0n : params.side === "buy"
    ? maxBuyBaseUnits(balance, params.priceRaw, reserve, feeKnown ? BigInt(params.feeBps!) : 0n)
    : balance > reserve ? balance - reserve : 0n;
  return {
    ready, maxBaseRaw, reserve, nativeSpend,
    pending: enabled && query.isPending,
    error: query.isError ? query.error.message : null,
  };
}
