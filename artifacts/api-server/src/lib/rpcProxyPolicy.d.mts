export const MAX_RPC_BATCH: number;
export const MAX_RPC_COST: number;
export const MAX_RPC_PARAMS_BYTES: number;
export const SUPPORTED_EVM_CHAIN_IDS: Set<number>;
export function rpcMethodCost(method: string): number;
export function rpcProxyDecision(
  chain: string,
  body: unknown,
): { allowed: boolean; method: string | null; cost: number; reason: string | null };
