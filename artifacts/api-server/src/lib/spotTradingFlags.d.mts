export type SpotCapability = "trading" | "depositCrediting" | "withdrawals" | "providerSwapExecution";

export interface SpotGateDecision {
  allowed: boolean;
  capability: string;
  flagEnabled: boolean;
  killSwitch: boolean;
  code: string | null;
  error: string | null;
}

export const SPOT_FLAG_ENV: Record<SpotCapability, string>;
export const SPOT_KILL_SWITCH_ENV: string;
export const SPOT_DEFAULT_MAX_ORDER_NOTIONAL: string;
export const WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST: ReadonlySet<string>;

export function spotKillSwitchActive(env?: Record<string, string | undefined>): boolean;
export function spotKillSwitchAmbiguous(env?: Record<string, string | undefined>): boolean;
export function spotGateDecision(
  capability: SpotCapability | string,
  env?: Record<string, string | undefined>,
): SpotGateDecision;
export interface SpotPilotOptions {
  /** Derived public relayer address(es), active plus staged (_NEXT); never keys. Absent/empty/malformed fails closed. */
  relayerAddresses?: readonly string[] | null;
}
export const SPOT_PILOT_ENVELOPE: Readonly<{
  pair: string;
  maxOrderNotional: string;
  maxWalletAggregateNotional: string;
  maxSystemAggregateNotional: string;
  maxTraderWallets: number;
}>;
export function spotPilotEnvelopeViolation(
  config: Record<string, any>,
): { code: string; error: string } | null;
export function spotReadinessStatus(
  env?: Record<string, string | undefined>,
  options?: SpotPilotOptions,
): {
  killSwitch: { env: string; active: boolean; ambiguous: boolean; explicit: boolean; warning: string | null };
  capabilities: Record<string, { env: string; flagEnabled: boolean; allowed: boolean; code: string | null }>;
  limits: Record<string, unknown>;
  note: string;
};
export function normalizeSpotPath(path: unknown): string;
export function classifySpotRoute(method: unknown, path: unknown, body?: unknown): SpotCapability | null;
export function spotReadinessGate(
  envProvider?: () => Record<string, string | undefined>,
  options?: { providerSwapSchemaDecision?: () => Promise<ProviderSwapExecutionDecision> },
): (req: any, res: any, next: () => void) => Promise<unknown>;
export function parseDecimalToRaw(value: unknown, decimals?: number): bigint | null;
export function formatRawDecimal(raw: bigint, decimals?: number): string;
export function normalizePairSymbol(value: unknown): string | null;
export function evaluatePricedPair(
  market:
    | { symbol?: unknown; baseAsset?: unknown; quoteAsset?: unknown; status?: unknown; enabled?: unknown; lastPrice?: unknown; type?: unknown }
    | null
    | undefined,
  symbol: unknown,
  options?: { allowWalletEscrowBridgePair?: boolean },
): { ok: boolean; code: string | null; error: string | null; symbol?: string; lastPrice?: string };
export function parseSpotLimitConfig(env?: Record<string, string | undefined>): Record<string, any>;
export function evaluateOrderLimits(
  order: { symbol?: unknown; walletAddress?: unknown; quantity?: unknown; price?: unknown },
  env?: Record<string, string | undefined>,
  options?: SpotPilotOptions,
): { allowed: boolean; code: string | null; error: string | null; notional?: string; limit?: string };

export function planExecutionCappedFill(
  fill: {
    symbol?: unknown;
    parties?: Array<{ walletAddress?: unknown; priorExecutedNotional?: unknown; aggregatePriorNotional?: unknown }>;
    systemAggregatePriorNotional?: unknown;
    fillQuantity?: unknown;
    fillPrice?: unknown;
  },
  env?: Record<string, string | undefined>,
  options?: SpotPilotOptions,
): {
  allowed: boolean;
  code: string | null;
  error: string | null;
  maxFillQuantity: string;
  capped: boolean;
  limit: string | null;
  headroomNotional: string;
};
export function spotPilotDecision(
  env?: Record<string, string | undefined>,
  options?: SpotPilotOptions,
): {
  allowed: boolean;
  code: string | null;
  error: string | null;
  counterpartyWarning?: { code: string; error: string } | null;
};
export interface ProviderSwapExecutionDecision {
  allowed: boolean;
  code: string | null;
  error: string | null;
  blockers?: string[];
  orderCreated: boolean;
  retrySafe: boolean;
}
export function providerSwapExecutionDecision(
  env?: Record<string, string | undefined>,
  schemaEvidence?: { schemaReady?: unknown; settlementSchemaReady?: unknown;
    missingColumns?: unknown; typeMismatches?: unknown } | null,
): ProviderSwapExecutionDecision;
export function pilotReadinessEligibility(
  input?: { symbol?: unknown; walletAddress?: unknown },
  env?: Record<string, string | undefined>,
  options?: SpotPilotOptions,
): {
  pilotAllowed: boolean;
  pairAllowed: boolean;
  walletAllowed: boolean | null;
  code: string | null;
  error: string | null;
  counterpartyWarning?: { code: string; error: string } | null;
};
export function escrowPilotAdmission(input?: { walletSourceClaim?: unknown; isEvmAddress?: unknown; orderType?: unknown; chainId?: unknown; hasLockTxHash?: unknown }): { allowed: boolean; code: string | null; error: string | null };
