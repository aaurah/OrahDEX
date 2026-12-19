export const RESERVED_LEDGER_IDENTITIES: readonly string[];
export function isReservedLedgerIdentity(value: unknown): boolean;
export function assertNotReservedLedgerIdentity(value: unknown): void;
export function isRecognisedWalletFormat(value: unknown): boolean;
export function assertLedgerIdentityAllowed(
  value: unknown,
  opts?: { allowReservedSystemIdentity?: boolean },
): void;
