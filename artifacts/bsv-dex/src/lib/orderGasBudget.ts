export interface GasBudgetClient {
  estimateGas: (transaction: {
    account: `0x${string}`; to: `0x${string}`; data: `0x${string}`; value?: bigint;
  }) => Promise<bigint>;
  estimateFeesPerGas: () => Promise<{ maxFeePerGas?: bigint }>;
  getBalance: (parameters: { address: `0x${string}`; blockTag: "pending" }) => Promise<bigint>;
}

export async function readOrderGasBudget(
  client: GasBudgetClient,
  transaction: { account: `0x${string}`; to: `0x${string}`; data: `0x${string}`; value?: bigint },
) {
  const [gas, fees, nativeBalance] = await Promise.all([
    client.estimateGas(transaction),
    client.estimateFeesPerGas(),
    client.getBalance({ address: transaction.account, blockTag: "pending" }),
  ]);
  if (gas <= 0n || !fees.maxFeePerGas || fees.maxFeePerGas <= 0n || nativeBalance < 0n) {
    throw new Error("A positive live gas and fee estimate is required");
  }
  // Match the existing wallet gas padding, allow calldata variation, and
  // reserve fee-cap headroom. This is a conservative budget, not a gas charge.
  const gasLimit = gas * 2n + 21_000n;
  const reserve = gasLimit * fees.maxFeePerGas * 2n;
  return { reserve, nativeBalance, gasLimit, observedAt: Date.now() };
}
