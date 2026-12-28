const UINT256_MAX = (1n << 256n) - 1n;

export function encodeExactApprovalData(spenderAddress: string, amount: bigint): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{40}$/.test(spenderAddress)) {
    throw new Error("ERC-20 spender must be a valid EVM address.");
  }
  if (amount <= 0n || amount >= UINT256_MAX) {
    throw new Error("ERC-20 approval must be a positive exact amount below uint256 max.");
  }
  return `0x095ea7b3${spenderAddress.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}`;
}

export function calculateMinimumOut(quotedAmount: bigint, slippageBps: number): bigint {
  if (quotedAmount <= 0n) throw new Error("A positive output quote is required before a swap.");
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("Slippage must be an integer from 0 to 9999 basis points.");
  }
  const minimum = quotedAmount - (quotedAmount * BigInt(slippageBps)) / 10_000n;
  if (minimum <= 0n) throw new Error("The minimum output must be positive.");
  return minimum;
}
