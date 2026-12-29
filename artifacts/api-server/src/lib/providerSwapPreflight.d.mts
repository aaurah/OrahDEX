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
  killSwitchHalted: boolean;
  readyToEnable: boolean;
  note: string;
};
export const PROVIDER_SWAP_JOURNAL_COLUMNS: readonly string[];
export function providerSwapJournalSchemaDiagnostic(columns: unknown): {
  table: string;
  tablePresent: boolean;
  expectedColumns: string[];
  missingColumns: string[];
  schemaReady: boolean;
  readOnly: boolean;
  note: string;
};
