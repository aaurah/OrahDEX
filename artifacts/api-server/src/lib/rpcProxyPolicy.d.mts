export const MAX_RPC_BATCH: number;

export function rpcProxyDecision(
  chain: string,
  body: unknown,
): { allowed: boolean; method: string | null };
