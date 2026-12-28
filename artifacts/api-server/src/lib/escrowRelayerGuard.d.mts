export interface OnchainOrderState {
  maker: string; baseToken: string; quoteToken: string;
  remainingBaseAmount: bigint; remainingEscrowAmount: bigint;
  limitPriceX18: bigint; expiresAt: number | bigint; side: number; active: boolean;
}
export function validateSettlementBinding(p: {
  symbol: string; base: string; quote: string;
  buyerAddress: string; sellerAddress: string;
  buyOrderKey: string; sellOrderKey: string;
  baseTokenAddress: string; quoteTokenAddress: string;
  baseAmountRaw: bigint; grossQuoteAmountRaw: bigint; fillPriceRaw: bigint;
  buyOrder: OnchainOrderState; sellOrder: OnchainOrderState; nowSeconds: number;
}): true;
export function assertPriorsNotUndercounted(
  supplied: Record<string, string>, authoritative: Record<string, string>,
): true;
export function broadcastAfterProof<T>(p: {
  retainProof: () => Promise<void>; assertPolicy: () => void; send: () => Promise<T>;
}): Promise<T>;
export function decideNonceAllocation(p: {
  rows: Array<{ nonce: number; status: string; txFound?: boolean; txState?: string }>;
  chainPendingNonce: number;
}): { allowed: boolean; clear: number[]; clearStates: Record<number, string>; reason: string | null };
export function isFundingRefUniqueViolation(error: unknown): boolean;
export function reconstructCumulativeExecutedNotional(p: {
  cumulativeFilledRaw: bigint;
  events: Array<{ settlementId?: string; baseAmountRaw: bigint; grossQuoteAmountRaw: bigint; verified: boolean }>;
}): { known: boolean; totalRaw: bigint | null };
export function recoveredExecutedTotalRaw(p: {
  previousFilledRaw: bigint; previousTotalRaw: bigint | null;
  cumulativeFilledRaw: bigint; eventBaseRaw: bigint; eventGrossRaw: bigint;
}): bigint | null;
export function planRecoveredOrderUpdate(p: {
  row: { status: string; txid?: string | null; matchedOrderId?: string | null };
  txHash: string; counterOrderId?: string;
  originalRaw: bigint; remainingRaw: bigint; active: boolean;
  previousFilledRaw: bigint; previousTotalRaw: bigint | null;
  eventBaseRaw: bigint; eventGrossRaw: bigint; receiptSuccess?: boolean;
}): {
  action: "update" | "preserve" | "reject"; reason?: string; status?: string;
  cumulativeFilledRaw?: bigint; totalRaw?: bigint | null;
  preserveTxid?: boolean; preserveMatchedOrderId?: boolean;
};
export function classifySettlementEvidence(state: string): {
  evidenceState: string; wasRealBroadcast: boolean | null;
};
