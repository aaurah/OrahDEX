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
export const PROVIDER_SWAP_JOURNAL_COLUMNS: readonly string[];
export const PROVIDER_SWAP_JOURNAL_COLUMN_TYPES: Readonly<Record<string, string>>;
export function providerSwapJournalSchemaDiagnostic(
  columns: unknown,
  indexes?: unknown,
): {
  table: string;
  status: string;
  tablePresent: boolean;
  expectedColumns: string[];
  missingColumns: string[];
  typeMismatches: string[];
  typesVerified: boolean;
  indexVerified: boolean | null;
  schemaReady: boolean;
  readOnly: boolean;
  note: string;
};
