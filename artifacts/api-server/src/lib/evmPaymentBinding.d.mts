export const EVM_CHAIN_NATIVE_CURRENCY: Record<string, string>;
export function nativeCurrencyForChain(chain: unknown): string | null;
export function decimalToWei(value: unknown): bigint | null;
export function verifyEvmPaymentBinding(params: {
  tx?: unknown;
  receipt?: unknown;
  headBlock?: number | null;
  expectedFrom?: string;
  expectedTo?: string;
  minValueWei?: bigint;
  minConfirmations?: number;
}): { ok: boolean; reason?: string };
