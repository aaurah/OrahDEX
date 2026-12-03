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
