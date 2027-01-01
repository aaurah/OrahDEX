export const PROVIDER_SWAP_PREFLIGHT_NAMES: readonly string[];
export const CHANGENOW_KEY_NAMES: readonly string[];
export function changeNowKeySource(env?: Record<string, string | undefined>): string;
export interface ProviderSwapPreflightEntry {
  name: string;
  present: boolean;
  validation: string;
}
export function providerSwapPreflight(env?: Record<string, string | undefined>): {
  entries: ProviderSwapPreflightEntry[];
  changeNowKeySource: string;
  executionEnabled: boolean;
  configurationReady: boolean;
  killSwitchHalted: boolean;
  envReadyToEnable: boolean;
  schemaVerified: boolean;
  flipReady: boolean;
  readyToEnableScope: string;
  readyToEnable: boolean;
  blockers: string[];
  note: string;
};
export const PROVIDER_SWAP_SETTLEMENT_COLUMNS: readonly string[];
export const PROVIDER_SWAP_JOURNAL_COLUMNS: readonly string[];
export const PROVIDER_SWAP_JOURNAL_COLUMN_TYPES: Readonly<Record<string, string>>;
export const PROVIDER_SWAP_JOURNAL_NUMERIC_PRECISION: number;
export const PROVIDER_SWAP_JOURNAL_NUMERIC_SCALE: number;
export function providerSwapJournalSchemaDiagnostic(
  columns: unknown,
  indexes?: unknown,
): {
  table: string;
  status: string;
  tablePresent: boolean;
  expectedColumns: string[];
  settlementColumns: string[];
  missingColumns: string[];
  missingSettlementColumns: string[];
  typeMismatches: string[];
  typesVerified: boolean;
  settlementSchemaReady: boolean;
  indexVerified: boolean | null;
  schemaReady: boolean;
  readOnly: boolean;
  note: string;
};
