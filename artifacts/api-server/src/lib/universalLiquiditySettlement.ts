import { createHash } from "node:crypto";
import { verifyMessage, type Hex } from "viem";
import { assetChainRef, atomicAmount } from "./routeQuoteSafety.js";

interface QueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount?: number | null;
}

interface SettlementClient {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<Row>>;
  release(): void;
}

interface SettlementPool {
  connect(): Promise<SettlementClient>;
}

export type SettlementState =
  | "authorized"
  | "provider_order_pending"
  | "awaiting_deposit"
  | "commit_unknown"
  | "deposit_detected"
  | "confirming"
  | "payout_pending"
  | "refund_pending"
  | "completed"
  | "refunded"
  | "failed";

export type SettlementEvent =
  | "provider_order_submitted"
  | "provider_order_created"
  | "provider_commit_ambiguous"
  | "provider_order_reconciled"
  | "provider_order_absent_reconciled"
  | "deposit_detected"
  | "deposit_confirmed"
  | "payout_submitted"
  | "payout_confirmed"
  | "refund_submitted"
  | "refund_confirmed"
  | "provider_failed";

const TRANSITIONS: Record<SettlementState, Partial<Record<SettlementEvent, SettlementState>>> = {
  authorized: {
    provider_order_submitted: "provider_order_pending",
    provider_failed: "failed",
  },
  provider_order_pending: {
    provider_order_created: "awaiting_deposit",
    provider_commit_ambiguous: "commit_unknown",
    provider_failed: "failed",
  },
  awaiting_deposit: {
    deposit_detected: "deposit_detected",
    provider_failed: "failed",
  },
  commit_unknown: {
    provider_order_reconciled: "awaiting_deposit",
    provider_order_absent_reconciled: "failed",
  },
  deposit_detected: {
    deposit_confirmed: "confirming",
    refund_submitted: "refund_pending",
    provider_failed: "failed",
  },
  confirming: {
    payout_submitted: "payout_pending",
    refund_submitted: "refund_pending",
    provider_failed: "failed",
  },
  payout_pending: {
    payout_confirmed: "completed",
    refund_submitted: "refund_pending",
    provider_failed: "failed",
  },
  refund_pending: {
    refund_confirmed: "refunded",
    provider_failed: "failed",
  },
  completed: {},
  refunded: {},
  failed: {},
};

export function transitionSettlement(
  current: SettlementState,
  event: SettlementEvent,
): SettlementState {
  const next = TRANSITIONS[current]?.[event];
  if (!next) throw new Error(`Invalid settlement transition: ${current} + ${event}`);
  return next;
}

export function isSettlementTerminal(state: SettlementState): boolean {
  return state === "completed" || state === "refunded" || state === "failed";
}

export function mayCreateProviderOrder(state: SettlementState): boolean {
  return state === "authorized";
}

export function mayReconcileProviderOrder(state: SettlementState): boolean {
  return state === "commit_unknown";
}

export function isAddressForSettlementNetwork(network: string, address: string): boolean {
  if (/^eip155:\d+$/.test(network)) return /^0x[0-9a-f]{40}$/i.test(address);
  if (network === "bsv:mainnet") return /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
  if (network.startsWith("bip122:")) {
    return /^(?:[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[ac-hj-np-z02-9]{11,71})$/i.test(address);
  }
  if (network.startsWith("solana:")) return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  if (network === "tron:mainnet") return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
  return false;
}

export async function createSettlementIntent(
  pool: SettlementPool,
  args: {
    idempotencyKey: string;
    quoteId: string;
    providerId: string;
    walletAddress: string;
    recipientNetwork: string;
    recipientAddress: string;
    refundNetwork: string;
    refundAddress: string;
    signature: string;
  },
): Promise<Record<string, unknown>> {
  if (!/^[A-Za-z0-9:_-]{8,128}$/.test(args.idempotencyKey)) {
    throw new Error("Idempotency key must be 8–128 URL-safe characters");
  }
  if (!/^[0-9a-f-]{36}$/i.test(args.quoteId)) throw new Error("Quote ID is invalid");
  if (!/^[a-z0-9_-]{2,32}$/i.test(args.providerId)) throw new Error("Provider ID is invalid");
  if (!/^0x[0-9a-f]{40}$/i.test(args.walletAddress)) throw new Error("Wallet must be a valid EVM address");
  for (const network of [args.recipientNetwork, args.refundNetwork]) {
    if (!/^[a-z0-9:_-]{1,128}$/i.test(network)) throw new Error("Settlement network is invalid");
  }
  for (const address of [args.recipientAddress, args.refundAddress]) {
    if (!address || address.trim().length > 200 || /\s/.test(address)) throw new Error("Settlement address is invalid");
  }
  if (!isAddressForSettlementNetwork(args.recipientNetwork, args.recipientAddress)
    || !isAddressForSettlementNetwork(args.refundNetwork, args.refundAddress)) {
    throw new Error("Recipient or refund address does not match its selected network");
  }
  if (!/^0x[0-9a-f]{130}$/i.test(args.signature)) throw new Error("Wallet authorization signature is invalid");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const quoteResult = await client.query<Record<string, unknown>>(
      `SELECT quote_payload, expires_at
         FROM universal_liquidity_quotes
        WHERE quote_id = $1
        FOR UPDATE`,
      [args.quoteId],
    );
    const quote = quoteResult.rows[0];
    if (!quote) throw new Error("Quote not found");
    if (quote.expires_at && Date.parse(String(quote.expires_at)) <= Date.now()) {
      throw new Error("Quote expired");
    }
    const payload = (typeof quote.quote_payload === "string"
      ? JSON.parse(quote.quote_payload)
      : quote.quote_payload) as Record<string, unknown> | null;
    if (!payload || payload.executionReady !== true) {
      throw new Error("This quote has no verified executable route; no settlement intent was created");
    }
    if (!quote.expires_at || !Number.isFinite(Date.parse(String(quote.expires_at)))
      || Date.parse(String(quote.expires_at)) <= Date.now()) {
      throw new Error("An unexpired provider quote expiry is required for execution");
    }
    if (payload.providerId !== args.providerId || payload.quoteId !== args.quoteId
      || typeof payload.fromAssetId !== "string" || typeof payload.toAssetId !== "string"
      || typeof payload.fromAmountAtomic !== "string" || typeof payload.toAmountAtomic !== "string") {
      throw new Error("Settlement intent does not match the stored provider quote");
    }
    atomicAmount(payload.fromAmountAtomic);
    atomicAmount(payload.toAmountAtomic);
    if (assetChainRef(payload.fromAssetId) !== args.refundNetwork
      || assetChainRef(payload.toAssetId) !== args.recipientNetwork) {
      throw new Error("Recipient and refund networks must match the exact quoted assets");
    }
    // The quote row lock serializes reservations across processes. A different
    // idempotency key must never create a second settlement for the same quote.
    const reservation = await client.query<{ idempotency_key: string }>(
      `SELECT idempotency_key FROM universal_liquidity_settlements
        WHERE quote_id = $1 LIMIT 1 FOR UPDATE`,
      [args.quoteId],
    );
    if (reservation.rows.some(row => row.idempotency_key !== args.idempotencyKey)) {
      throw new Error("Quote is already reserved by another settlement intent");
    }
    const authorizationMessage = [
      "OrahDEX Provider Settlement Authorization",
      `idempotencyKey=${args.idempotencyKey}`,
      `quoteId=${args.quoteId}`,
      `providerId=${args.providerId}`,
      `walletAddress=${args.walletAddress.toLowerCase()}`,
      `fromAssetId=${payload.fromAssetId}`,
      `toAssetId=${payload.toAssetId}`,
      `fromAmountAtomic=${payload.fromAmountAtomic}`,
      `toAmountAtomic=${payload.toAmountAtomic}`,
      `recipientNetwork=${args.recipientNetwork}`,
      `recipientAddress=${args.recipientAddress}`,
      `refundNetwork=${args.refundNetwork}`,
      `refundAddress=${args.refundAddress}`,
      `expiresAt=${new Date(String(quote.expires_at)).toISOString()}`,
    ].join("\n");
    const signatureValid = await verifyMessage({
      address: args.walletAddress as Hex,
      message: authorizationMessage,
      signature: args.signature as Hex,
    });
    if (!signatureValid) throw new Error("Wallet authorization signature does not match this exact route");
    const authorizationProofHash = createHash("sha256").update(args.signature).digest("hex");

    await client.query(
      `INSERT INTO universal_liquidity_settlements
        (idempotency_key, quote_id, provider_id, wallet_address, recipient_network,
         recipient_address, refund_network, refund_address, authorization_proof_hash, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'authorized')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        args.idempotencyKey,
        args.quoteId,
        args.providerId,
        args.walletAddress,
        args.recipientNetwork,
        args.recipientAddress,
        args.refundNetwork,
        args.refundAddress,
        authorizationProofHash,
      ],
    );
    const result = await client.query<Record<string, unknown>>(
      `SELECT * FROM universal_liquidity_settlements WHERE idempotency_key = $1 FOR UPDATE`,
      [args.idempotencyKey],
    );
    const record = result.rows[0];
    if (!record) throw new Error("Could not persist the settlement intent");
    const expected = [
      ["quote_id", args.quoteId],
      ["provider_id", args.providerId],
      ["wallet_address", args.walletAddress],
      ["recipient_network", args.recipientNetwork],
      ["recipient_address", args.recipientAddress],
      ["refund_network", args.refundNetwork],
      ["refund_address", args.refundAddress],
      ["authorization_proof_hash", authorizationProofHash],
    ] as const;
    if (expected.some(([key, value]) => String(record[key]) !== value)) {
      throw new Error("Idempotency key was already used for a different settlement intent");
    }
    await client.query("COMMIT");
    return record;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const SAFE_EVENT_FIELDS = new Set([
  "provider_order_id",
  "deposit_tx_id",
  "payout_tx_id",
  "refund_tx_id",
  "confirmation_count",
  "provider_status",
]);

export async function transitionSettlementIntent(
  pool: SettlementPool,
  idempotencyKey: string,
  event: SettlementEvent,
  eventData: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const safeData: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(eventData)) {
    if (!SAFE_EVENT_FIELDS.has(key)) continue;
    if (typeof value === "string" && value.length <= 512) safeData[key] = value;
    if (key === "confirmation_count" && Number.isSafeInteger(value) && Number(value) >= 0) {
      safeData[key] = Number(value);
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<Record<string, unknown>>(
      `SELECT state, version FROM universal_liquidity_settlements
        WHERE idempotency_key = $1
        FOR UPDATE`,
      [idempotencyKey],
    );
    const current = result.rows[0];
    if (!current) throw new Error("Settlement intent not found");
    const priorState = String(current.state) as SettlementState;
    const nextState = transitionSettlement(priorState, event);
    const updated = await client.query<Record<string, unknown>>(
      `UPDATE universal_liquidity_settlements
          SET state = $2,
              provider_order_id = COALESCE($3, provider_order_id),
              deposit_tx_id = COALESCE($4, deposit_tx_id),
              payout_tx_id = COALESCE($5, payout_tx_id),
              refund_tx_id = COALESCE($6, refund_tx_id),
              version = version + 1,
              updated_at = NOW()
        WHERE idempotency_key = $1 AND version = $7
        RETURNING *`,
      [
        idempotencyKey,
        nextState,
        safeData.provider_order_id ?? null,
        safeData.deposit_tx_id ?? null,
        safeData.payout_tx_id ?? null,
        safeData.refund_tx_id ?? null,
        Number(current.version),
      ],
    );
    const record = updated.rows[0];
    if (!record) throw new Error("Settlement changed concurrently; reconcile before retrying");
    await client.query(
      `INSERT INTO universal_liquidity_settlement_events
        (idempotency_key, prior_state, next_state, event_type, event_data)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [idempotencyKey, priorState, nextState, event, JSON.stringify(safeData)],
    );
    await client.query("COMMIT");
    return record;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
