export const RESERVED_LEDGER_IDENTITIES: readonly string[];
export function isReservedLedgerIdentity(value: unknown): boolean;
export function assertNotReservedLedgerIdentity(value: unknown): void;
