export const PRIVILEGED_LEDGER_MUTATIONS_ENV: string;
export const PRIVILEGED_LEDGER_CONFIRMATION: string;
export const PRIVILEGED_LEDGER_MIN_REASON_LENGTH: number;
export function isPrivilegedLedgerRoute(method: unknown, path: unknown): boolean;
export function privilegedLedgerDecision(
  input?: { body?: any; principal?: unknown },
  env?: Record<string, string | undefined>,
): {
  allowed: boolean;
  code: string | null;
  error: string | null;
  reason: string | null;
  reference: string | null;
};
export function privilegedLedgerAuditNote(entry: {
  route: string;
  reason: string;
  reference?: string | null;
}): string;
export function requirePrivilegedLedgerPolicy(
  req: any,
  res: any,
  env?: Record<string, string | undefined>,
): {
  allowed: boolean;
  code: string | null;
  error: string | null;
  reason: string | null;
  reference: string | null;
} | null;
