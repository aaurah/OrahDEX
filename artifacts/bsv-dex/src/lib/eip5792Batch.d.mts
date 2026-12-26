export function atomicBatchSupported(capabilities: unknown, chainId: number): boolean;
export function buildAtomicSendCallsParams(params: {
  from: string;
  chainId: number;
  calls: Array<{ to: string; value?: bigint; data: `0x${string}` }>;
}): Array<{
  version: string;
  chainId: string;
  from: string;
  atomicRequired: boolean;
  calls: Array<{ to: string; value: string; data: `0x${string}` }>;
}>;
export function extractCallsId(result: unknown): string | null;
export function parseCallsStatus(result: unknown): {
  state: "pending" | "success" | "failed";
  txHash: `0x${string}` | null;
};
export function isUnsupportedBatchError(error: unknown): boolean;
export function isWalletRejection(error: unknown): boolean;
export function trimOrderQuantity(value: unknown): string;
