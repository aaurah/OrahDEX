export interface DwDecision {
  allowed: boolean;
  code: string | null;
  error: string | null;
  walletAddress?: string | null;
  txid?: string;
  eventKey?: string;
}

export const DW_ENV: Record<string, string>;
export function parseDecimalRaw(value: unknown): bigint | null;
export function withdrawalEnvelopeDecision(
  input?: { walletAddress?: string; amount?: string; walletDailyUsed?: string; systemDailyUsed?: string },
  env?: Record<string, string | undefined>,
): DwDecision;
export function depositEnvelopeDecision(
  input?: { walletAddress?: string; amount?: string },
  env?: Record<string, string | undefined>,
): DwDecision;
export function withdrawableDecision(
  input?: { rows?: Array<{ available?: string; seeded?: string; wallet_address?: string }>; amount?: string },
): DwDecision;
/** Server-fetched chain evidence; mirrors WithdrawalEvidence in withdrawalProcessor.ts. */
export interface DwServerEvidence {
  source?: string;
  verified?: boolean;
  txid?: string;
  network?: string;
  asset?: string;
  amount?: string;
  recipient?: string;
  sender?: string;
  confirmations?: number;
}
export function completionEvidenceDecision(input?: {
  row?: { txid?: string | null; network?: string; asset?: string; amount?: string; recipient?: string; senders?: string[] };
  txid?: string;
  evidence?: DwServerEvidence | null;
  txidAlreadyUsed?: boolean;
  minConfirmations?: number;
}): DwDecision;
export function autoCompletionDecision(input?: {
  row?: { txid?: string | null; network?: string; asset?: string; amount?: string; recipient?: string; senders?: string[] };
  result?: { status?: string; txid?: string | null; evidence?: DwServerEvidence | null } | null;
  minConfirmations?: number;
}): DwDecision;
export function uncertainRefundDecision(input?: {
  row?: { txid?: string | null; status?: string };
  reconciliation?: Record<string, unknown> | null;
}): DwDecision;
export function depositEventDecision(input?: {
  event?: Record<string, unknown> | null;
  ownerWallet?: string;
  asset?: string;
  amount?: string;
  depositAddress?: string | null;
  minConfirmations?: number;
}): DwDecision;
export function bolt11PaymentHash(paymentRequest: unknown): string | null;
