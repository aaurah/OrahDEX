export interface GasBudgetClient {
  estimateGas: (transaction: {
    account: `0x${string}`; to: `0x${string}`; data: `0x${string}`; value?: bigint;
  }) => Promise<bigint>;
  estimateFeesPerGas: () => Promise<{ maxFeePerGas?: bigint }>;
  getBalance: (parameters: { address: `0x${string}`; blockTag: "pending" }) => Promise<bigint>;
}

export interface Erc20SellGasClient {
  readAllowance: () => Promise<bigint>;
  estimateApprovalGas: () => Promise<bigint>;
  estimateLockGas: () => Promise<bigint>;
  estimateFeesPerGas: () => Promise<{ maxFeePerGas?: bigint }>;
  getGasPrice: () => Promise<bigint>;
  getNativeBalance: () => Promise<bigint>;
}

export function calculatePaddedGasReserve(params: {
  gasUnits: bigint;
  maxFeePerGas: bigint;
  transactionCount: number;
}) {
  if (
    params.gasUnits <= 0n ||
    params.maxFeePerGas <= 0n ||
    !Number.isInteger(params.transactionCount) ||
    params.transactionCount < 1
  ) {
    throw new Error("A positive live gas and fee estimate is required");
  }
  // Double estimated gas and fee cap, with a per-transaction base intrinsic
  // allowance. This stays conservative across the separate approval and lock.
  const gasLimit = params.gasUnits * 2n + BigInt(params.transactionCount) * 21_000n;
  return {
    gasLimit,
    reserve: gasLimit * params.maxFeePerGas * 2n,
  };
}

export async function readErc20SellGasBudget(
  client: Erc20SellGasClient,
  requiredAllowance: bigint,
  conservativeLockGasUnits = 150_000n,
) {
  if (requiredAllowance <= 0n || conservativeLockGasUnits <= 0n) {
    throw new Error("A positive sell amount and lock gas estimate are required");
  }
  const allowance = await client.readAllowance();
  const approvalRequired = allowance < requiredAllowance;
  const [approvalGasUnits, lockGasUnits] = await Promise.all([
    approvalRequired ? client.estimateApprovalGas() : Promise.resolve(0n),
    approvalRequired
      ? Promise.resolve(conservativeLockGasUnits)
      : client.estimateLockGas(),
  ]);
  if ((approvalRequired && approvalGasUnits <= 0n) || lockGasUnits <= 0n) {
    throw new Error("A positive approval and escrow gas estimate is required");
  }

  const [fees, nativeBalance] = await Promise.all([
    client.estimateFeesPerGas(),
    client.getNativeBalance(),
  ]);
  const maxFeePerGas = fees.maxFeePerGas ?? await client.getGasPrice();
  if (maxFeePerGas <= 0n || nativeBalance < 0n) {
    throw new Error("A positive live Ethereum gas price and wallet balance are required");
  }

  const gasUnits = approvalGasUnits + lockGasUnits;
  const transactionCount = approvalRequired ? 2 : 1;
  const { reserve, gasLimit } = calculatePaddedGasReserve({
    gasUnits,
    maxFeePerGas,
    transactionCount,
  });
  return {
    allowance,
    requiredAllowance,
    approvalRequired,
    approvalGasUnits,
    lockGasUnits,
    gasUnits,
    gasLimit,
    maxFeePerGas,
    nativeBalance,
    reserve,
    observedAt: Date.now(),
  };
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
  const { reserve, gasLimit } = calculatePaddedGasReserve({
    gasUnits: gas,
    maxFeePerGas: fees.maxFeePerGas,
    transactionCount: 1,
  });
  return { reserve, nativeBalance, gasLimit, observedAt: Date.now() };
}
