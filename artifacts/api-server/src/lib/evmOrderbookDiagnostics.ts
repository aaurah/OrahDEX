export function hasOrderbookRelayerGasReserve(
  balanceWei: string | null,
  gasPriceWei: bigint | null,
): boolean | null {
  if (balanceWei == null || gasPriceWei == null || gasPriceWei <= 0n) return null;
  try {
    return BigInt(balanceWei) >= gasPriceWei * 2_000_000n;
  } catch {
    return null;
  }
}

export type OrderbookRelayerStatus =
  | "ready" | "not_checked" | "relayer_unavailable"
  | "balance_unreadable" | "gas_price_unreadable" | "insufficient_gas";

/** Read-only probe. Never return balances, gas prices, keys or upstream errors. */
export async function checkOrderbookRelayerGasReserve(
  readBalance: () => Promise<bigint>,
  readGasPrice: () => Promise<bigint>,
): Promise<OrderbookRelayerStatus> {
  const [balance, gasPrice] = await Promise.allSettled([
    Promise.resolve().then(readBalance), Promise.resolve().then(readGasPrice),
  ]);
  if (balance.status !== "fulfilled" || balance.value < 0n) return "balance_unreadable";
  if (gasPrice.status !== "fulfilled" || gasPrice.value <= 0n) return "gas_price_unreadable";
  return hasOrderbookRelayerGasReserve(balance.value.toString(), gasPrice.value)
    ? "ready" : "insufficient_gas";
}
