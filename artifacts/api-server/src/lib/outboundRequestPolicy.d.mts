export function isEvmAddress(value: unknown): value is string;
export function buildReownHistoryUrl(
  address: string,
  caipChainId: string,
  projectId: string,
): URL | null;
export function stealthExPathSegment(value: unknown): string | null;
export function buildStealthExUrl(
  path: string,
  apiKey: string,
  extraParams?: Record<string, string | number>,
): URL | null;
