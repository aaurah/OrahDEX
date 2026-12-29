export const WITHDRAWAL_RECORDED_MESSAGE: string;
export function canonicalDecimal(value: unknown): string | null;
export function exactDecimalEqual(a: unknown, b: unknown): boolean;
export function canonicalEvmWallet(value: unknown): string;
export function depositEventIdentity(input: {
  chainId: number; txHash: string; eventIndex: number;
  recipient: string; asset: string; amount: string;
}): {
  chainId: number; txHash: string; eventIndex: number;
  recipient: string; asset: string; amount: string; key: string;
};
export function settlementTransitionDecision(
  from: string | null | undefined, to: string,
): { allowed: boolean; code?: string; allowedFrom: string[] };
export function withdrawalResumeDecision(
  attemptState: string,
): { allowed: boolean; action: string; code?: string };
