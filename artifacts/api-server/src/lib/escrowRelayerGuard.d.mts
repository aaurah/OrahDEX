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
  rows: Array<{ nonce: number; status: string; txFound: boolean }>;
  chainPendingNonce: number;
}): { allowed: boolean; clear: number[]; reason: string | null };
export function isFundingRefUniqueViolation(error: unknown): boolean;
