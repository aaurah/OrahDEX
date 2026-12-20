export interface UnverifiedPathDecision {
  allowed: boolean;
  surface: string;
  hardDisabled: boolean;
  killSwitch: boolean;
  tradingEnabled: boolean;
  code: string;
  error: string;
}

export const UNVERIFIED_MONEY_PATHS: Record<string, { code: string; error: string }>;
export const DISABLED_FINANCIAL_ACTIONS: Record<string, string>;

export function unverifiedPathDecision(
  surface: string,
  env?: Record<string, string | undefined>,
): UnverifiedPathDecision;
export function unverifiedMoneyPathStatus(env?: Record<string, string | undefined>): {
  hardDisabled: boolean;
  killSwitch: boolean;
  tradingEnabled: boolean;
  surfaces: Array<{ surface: string; code: string; allowed: boolean }>;
  preservedExits: string[];
  legacyRefunds: { allowed: boolean; evidenced: boolean; code: string; error: string };
  note: string;
};
export function classifyUnverifiedRoute(
  method: unknown,
  path: unknown,
  body?: unknown,
): string | null;
export function unverifiedMoneyPathGate(
  envProvider?: () => Record<string, string | undefined>,
): (req: any, res: any, next: () => void) => unknown;
export function rejectUnverifiedMoneyPath(
  res: any,
  surface: string,
  env?: Record<string, string | undefined>,
): boolean;
export function assertUnverifiedMoneyPathDisabled(
  surface: string,
  env?: Record<string, string | undefined>,
): never;
export const LEGACY_REFUND_RECONCILIATION_ENV: string;
export function legacyRefundDecision(env?: Record<string, string | undefined>): { allowed: boolean; evidenced: boolean; code: string; error: string };
export function rejectLegacyRefundIfUnevidenced(res: any, env?: Record<string, string | undefined>): boolean;
export function assertLegacyRefundEvidenced(env?: Record<string, string | undefined>): void;
