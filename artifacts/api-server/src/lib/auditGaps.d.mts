export function buildIdentity(env?: Record<string, string | undefined>): {
  commit: string | null; commitShort: string | null; configured: boolean;
  sourceEnv: string | null; warning?: string;
};
export function catalogStats(input?: {
  coins?: unknown; pairs?: unknown; running?: boolean;
  lastSyncAt?: number | null; lastSyncError?: string | null;
}): Record<string, unknown>;
export function evaluateAggregateHeadroom(
  rows: Array<Record<string, unknown>>,
  options?: { quoteAsset?: string; systemCap?: string | null; walletCap?: string | null; walletAddress?: string | null },
): Record<string, any>;
