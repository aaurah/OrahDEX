export const PROVIDER_EVIDENCE_SOURCE: string;
export const PROVIDER_PAYOUT_AMOUNT_SEMANTICS: Readonly<Record<string, string>>;

export interface ProviderStatusEvidence {
  providerId: string;
  evidenceSource: string;
  payoutAmountSemantics: string | null;
  status: string;
  txTo: string | null;
  payoutAmount: number | null;
  recipient: string | null;
  refundHash: string | null;
  refundAmount: number | null;
  refundFee: number | null;
  refundAddress: string | null;
  fundedAmount: number | null;
  providerReportedFundedAmount: number | null;
}

export function bindProviderResponseId(
  requestedId: unknown,
  record: unknown,
  idFields?: string[],
): string | null;
export function parseChangellyStatus(requestedId: string, result: unknown): ProviderStatusEvidence | null;
export function parseChangeNowStatus(requestedId: string, data: unknown): ProviderStatusEvidence | null;
export function parseSimpleSwapStatus(requestedId: string, data: unknown): ProviderStatusEvidence | null;
export function parseStealthExStatus(requestedId: string, data: unknown): ProviderStatusEvidence | null;
export function parseSwapzoneStatus(requestedId: string, data: unknown): ProviderStatusEvidence | null;

export const ERC20_TRANSFER_TOPIC: string;
export function decimalToRawCeil(value: unknown, decimals: number): bigint | null;
export function evaluateEvmTransferEvidence(args: {
  txHash: string;
  tx: { hash?: string; to?: string | null; value?: bigint | number | string; from?: string | null } | null;
  receipt: {
    transactionHash?: string;
    status?: string | number | bigint | boolean;
    blockNumber?: bigint | number | string;
    logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
  } | null;
  latestBlockNumber: bigint | number | string;
  minConfirmations?: number;
  recipient: string;
  tokenAddress?: string | null;
  minAmountRaw: bigint | number | string;
  forbiddenSenders?: string[];
  notBeforeMs?: number | null;
  blockTimestamp?: bigint | number | string | null;
  nowMs?: number | null;
}): { ok: boolean; reason: string | null; amountRaw: string | null; confirmations: number | null; senders?: string[]; blockTimeMs?: number | null };
