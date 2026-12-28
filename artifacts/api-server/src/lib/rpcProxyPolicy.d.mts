export const MAX_RPC_BATCH: number;
export const MAX_RPC_COST: number;
export const MAX_RPC_PARAMS_BYTES: number;
export const MAX_RPC_LOG_RANGE: number;
export const RPC_COST_WINDOW_MS: number;
export const RPC_COST_BUDGET_PER_WINDOW: number;
export const SUPPORTED_EVM_CHAIN_IDS: Set<number>;
export function rpcMethodCost(method: string, params?: unknown[]): number;
export function rpcProxyDecision(
  chain: string,
  body: unknown,
): { allowed: boolean; method: string | null; cost: number; reason: string | null };
export function createRpcCostLimiter(options?: {
  budget?: number; windowMs?: number; maxKeys?: number; now?: () => number;
}): {
  charge: (key: string, cost: number) => { allowed: boolean; retryAfterMs: number; spent: number };
  buckets: Map<string, { windowStart: number; spent: number }>;
};
