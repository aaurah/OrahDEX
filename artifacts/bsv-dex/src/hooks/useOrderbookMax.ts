import { useQuery } from "@tanstack/react-query";
import {
  estimateErc20OrderbookSellGas,
  estimateNativeOrderbookMaxGas,
} from "@/lib/escrow";
import { maxBuyBaseUnits } from "@/lib/orderAmountMath";

export function useOrderbookMax(params: {
  enabled: boolean; address?: string | null; chainId?: number | null;
  escrowAddress?: string; side: "buy" | "sell"; base: string; quote: string;
  price: string; priceRaw: bigint; baseRaw: bigint; quoteRaw: bigint;
  sellQuantityRaw?: bigint; feeBps?: number;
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
  const requiresErc20SellGas =
    params.enabled && params.side === "sell" && params.base.toUpperCase() !== "ETH";
  const sellGasInputValid =
    typeof params.sellQuantityRaw === "bigint" &&
    params.sellQuantityRaw > 0n &&
    params.priceRaw > 0n;
  const sellGasQueryEnabled =
    requiresErc20SellGas &&
    sellGasInputValid &&
    params.chainId === 1 &&
    !!params.address &&
    !!params.escrowAddress;
  const sellGasQuery = useQuery({
    queryKey: [
      "orderbook-erc20-sell-gas",
      params.address?.toLowerCase(),
      params.chainId,
      params.escrowAddress?.toLowerCase(),
      params.base.toUpperCase(),
      params.quote.toUpperCase(),
      params.sellQuantityRaw?.toString(),
      params.priceRaw.toString(),
    ],
    enabled: sellGasQueryEnabled,
    queryFn: async () => {
      try {
        return await estimateErc20OrderbookSellGas({
          from: params.address!,
          escrowAddress: params.escrowAddress!,
          chainId: params.chainId!,
          base: params.base,
          quote: params.quote,
          quantityRaw: params.sellQuantityRaw!,
          priceRaw: params.priceRaw,
        });
      } catch {
        throw new Error("Ethereum Mainnet gas could not be verified. ERC-20 Sell stays disabled.");
      }
    },
    retry: false,
    staleTime: 5_000,
    gcTime: 30_000,
    refetchInterval: sellGasQueryEnabled ? 5_000 : false,
  });
  const sellGasDataFresh =
    !!sellGasQuery.data && Date.now() - sellGasQuery.data.observedAt <= 15_000;
  const sellGasInsufficient =
    sellGasDataFresh && sellGasQuery.data!.nativeBalance < sellGasQuery.data!.reserve;
  const sellGasReady = !requiresErc20SellGas ||
    (sellGasDataFresh && !sellGasQuery.isError && !sellGasInsufficient);
  const sellGasError = sellGasQuery.isError
    ? sellGasQuery.error.message
    : requiresErc20SellGas && !sellGasInputValid
      ? "Enter a valid sell amount and price to check Ethereum gas."
      : sellGasInsufficient
        ? "Insufficient ETH in your connected wallet to pay Ethereum Mainnet gas for token approval and escrow deposit."
        : null;
  return {
    ready, maxBaseRaw, reserve, nativeSpend,
    pending: enabled && query.isPending,
    error: query.isError ? query.error.message : null,
    sellGasReady,
    sellGasPending: sellGasQueryEnabled && !sellGasDataFresh && !sellGasQuery.isError,
    sellGasInsufficient,
    sellGasError,
    sellGasReserve: sellGasQuery.data?.reserve ?? 0n,
    sellGasBalance: sellGasQuery.data?.nativeBalance ?? 0n,
    sellGasApprovalRequired: sellGasQuery.data?.approvalRequired ?? false,
  };
}
