export declare function socketPublicRouteMeta(input?: {
  bridgeName?: unknown;
  gasFeesUsd?: unknown;
  outputUsd?: unknown;
}): Record<string, unknown>;

export declare function publicRouteMeta(
  meta: Record<string, unknown> | undefined | null,
): Record<string, unknown> | undefined;
