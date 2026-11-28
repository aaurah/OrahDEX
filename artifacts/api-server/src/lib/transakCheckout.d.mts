export const TRANSAK_ASSETS: Readonly<Record<string, { network: string; addressType: string }>>;
export const TRANSAK_FIATS: readonly string[];

export function validateTransakPurchase(input: unknown):
  | { ok: true; value: { asset: string; fiat: string; amount: number; address: string; paymentMethod: string; network: string; addressType: string } }
  | { ok: false; error: string };

export function buildTransakWidgetParams(
  purchase: { asset: string; fiat: string; amount: number; address: string; paymentMethod: string; network: string },
  options: { apiKey: string; environment: string; referrerDomain: string },
): Record<string, string | number | boolean>;

export function normalizeTransakEnvironment(value: string | undefined): "STAGING" | "PRODUCTION";
export function getTransakApiHosts(environment: string): { token: string; widget: string };
export function isValidTransakWidgetUrl(value: string): boolean;
