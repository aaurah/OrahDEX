export interface ExternalEvmCounterOrder {
  walletAddress: string;
  networkType?: string | null;
  fundingRef?: string | null;
  chainId?: number | null;
}

export function isSameChainExternalEvmCounterOrder(
  candidate: ExternalEvmCounterOrder,
  incomingChainId: number | null | undefined,
  botAddress: string,
): boolean {
  if (candidate.walletAddress === botAddress) return false;
  if (
    incomingChainId == null ||
    candidate.chainId == null ||
    candidate.chainId !== incomingChainId
  ) return false;

  const fundingRef = candidate.fundingRef ?? "";
  return (
    fundingRef.startsWith("evm-sig:") ||
    fundingRef.startsWith("evm-balance:") ||
    (
      candidate.walletAddress.startsWith("0x") &&
      (candidate.networkType ?? "evm") === "evm" &&
      !fundingRef.startsWith("ledger:") &&
      !fundingRef.startsWith("margin:")
    )
  );
}
