export const PROVIDER_SWAP_DISCLOSURE: string;
export const PROVIDER_SWAP_KEY_NAMES: Readonly<Record<string, string[]>>;

export interface ProviderSwapIntent {
  idempotencyKey: string;
  fingerprint: string;
  state: string;
  venue: string;
  coinFrom: string;
  networkFrom: string;
  coinTo: string;
  networkTo: string;
  amount: number;
  estimatedOutput: number | null;
  acceptedOutput?: number | null;
  minReceived: number | null;
  quoteExpiresAt: number | null;
  recipient: string;
  refundAddress: string;
  providerId: string | null;
  depositAddress: string | null;
  depositExtraId: string | null;
  providerError: string | null;
  ownerWallet?: string | null;
  assetFrom?: string | null;
  assetTo?: string | null;
  amountUsd?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  // R30 T2a CAS version (journal updatedAt ms / memory counter).
  version?: number | null;
  payoutTx?: string | null;
  payoutAmount?: number | null;
  refundTx?: string | null;
  refundAmount?: number | null;
  settlementStatus?: string | null;
  settlementVerifiedAt?: number | null;
  fundedAmount?: number | null;
  maxRefundFee?: number | null;
}

export interface ProviderSwapJournalRow {
  idempotencyKey: string;
  fingerprint: string;
  state: string;
  venue: string;
  coinFrom: string;
  networkFrom: string;
  coinTo: string;
  networkTo: string;
  amount: string;
  estimatedOutput: string | null;
  acceptedOutput?: string | null;
  minReceived: string | null;
  quoteExpiresAt: Date | null;
  recipient: string;
  refundAddress: string;
  providerId: string | null;
  depositAddress: string | null;
  depositExtraId: string | null;
  providerError: string | null;
  ownerWallet?: string | null;
  amountUsd?: string | null;
  payoutTx?: string | null;
  payoutAmount?: string | null;
  refundTx?: string | null;
  refundAmount?: string | null;
  settlementStatus?: string | null;
  settlementVerifiedAt?: Date | null;
  fundedAmount?: string | null;
  maxRefundFee?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ProviderSwapCasExpected {
  state?: string | null;
  version?: number | null;
}

export interface ProviderSwapReserveCap {
  ownerWallet: string; amountUsd: number | null; maxDailyUsd: number | null; now: number;
}
export interface ProviderSwapJournalExecutor {
  insert(row: ProviderSwapJournalRow): Promise<boolean>;
  reserve?(row: ProviderSwapJournalRow, cap: ProviderSwapReserveCap): Promise<{ inserted: boolean; reason?: string }>;
  selectByKey(key: string): Promise<ProviderSwapJournalRow | null>;
  selectBySettlementTx?(tx: string): Promise<ProviderSwapJournalRow | null>;
  updateByKey(key: string, patch: Partial<ProviderSwapJournalRow>, expected?: ProviderSwapCasExpected): Promise<boolean | void>;
}

export interface ProviderSwapStore {
  get(key: string): Promise<ProviderSwapIntent | null>;
  findBySettlementTx?(tx: string): Promise<ProviderSwapIntent | null | undefined>;
  put(intent: ProviderSwapIntent): Promise<void>;
  reserve?(intent: ProviderSwapIntent, cap: ProviderSwapReserveCap): Promise<{ inserted: boolean; reason?: string }>;
  update(key: string, patch: Partial<ProviderSwapIntent>, expected?: ProviderSwapCasExpected): Promise<boolean>;
}

export function intentToJournalRow(intent: ProviderSwapIntent): ProviderSwapJournalRow;
export function journalRowToIntent(row: ProviderSwapJournalRow | null): ProviderSwapIntent | null;
export function createJournalProviderSwapStore(executor: ProviderSwapJournalExecutor): ProviderSwapStore;

export interface ProviderSwapClientResult {
  ok: boolean;
  error?: string;
  status?: number;
  exchange?: { id: string; depositAddress: string; depositExtraId?: string | null; estimatedAmount?: number | null; binding?: Record<string, unknown> | null };
}
export interface ProviderSwapClient {
  create(args: Record<string, unknown>): Promise<ProviderSwapClientResult>;
  status(id: string): Promise<{ status: string } | null>;
}
export interface ProviderSwapAdapter {
  create(value: Record<string, unknown>): Promise<{ providerId: string; depositAddress: string; depositExtraId: string | null }>;
  status(providerId: string): Promise<{ status: string; fundedAmount?: number | null; providerReportedFundedAmount?: number | null }>;
}
export function createProviderSwapAdapters(
  clients: Record<string, ProviderSwapClient>,
): Record<string, ProviderSwapAdapter>;

export interface ProviderSwapExecuteResult {
  ok: boolean;
  status: number;
  code: string | null;
  error: string | null;
  orderCreated: boolean | "unknown";
  retrySafe: boolean;
  intent: ProviderSwapIntent | null;
  duplicate?: boolean;
  disclosure: string;
}
export interface ProviderSwapGateDecision {
  allowed: boolean;
  code?: string | null;
  error?: string | null;
}
export function executeProviderSwapIntent(args: {
  gate: ProviderSwapGateDecision;
  // H2: fresh gate may be async (env + live journal-schema evidence).
  gateProvider?: () => ProviderSwapGateDecision | Promise<ProviderSwapGateDecision>;
  store: ProviderSwapStore;
  adapters: Record<string, ProviderSwapAdapter>;
  request: Record<string, unknown>;
  quoteProvider: (value: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  envelope: {
    valuation?: Record<string, unknown> | null;
    valuationProvider?: (value: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
    dailyUsdUsed?: number; env?: Record<string, string | undefined>;
  };
  now?: number;
  nowProvider?: () => number;
}): Promise<ProviderSwapExecuteResult>;

export interface ProviderEvmTransferVerifier {
  (args: {
    kind: "payout" | "refund";
    txHash: string;
    recipient: string;
    minAmount: number | string;
    identity: { chainId: number | null; contractAddress: string | null; decimals: number } | null;
    intent?: unknown;
    forbiddenSenders?: string[];
    notBeforeMs?: number | null;
  }): Promise<{ ok: boolean; reason?: string | null; amountRaw?: string | null; confirmations?: number | null }>;
}
export function providerSwapIntentStatus(args: {
  store: ProviderSwapStore;
  adapters: Record<string, ProviderSwapAdapter>;
  idempotencyKey: string;
  providerId: string;
  ownerWallet?: string;
  verifyEvmTransfer?: ProviderEvmTransferVerifier;
}): Promise<{ ok: boolean; status: number; code?: string; error?: string; intent?: ProviderSwapIntent; providerStatus?: string; recovery?: boolean; terminal?: boolean; exposureOpen?: boolean; retryable?: boolean; funding?: { allowed: boolean; reason: string | null; expiresAt: number | null }; payoutVerified?: boolean; refundVerified?: boolean; payoutProviderReported?: boolean; refundProviderReported?: boolean; evidenceSource?: string; onchainVerified?: boolean; payoutReason?: string | null; settlementEvidence?: Record<string, unknown> | null }>;
