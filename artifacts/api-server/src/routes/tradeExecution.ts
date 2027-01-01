import { Router, type Request } from "express";
import crypto from "node:crypto";
import { and, asc, desc, eq, gt } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import {
  bsvIntentSessionsTable,
  evmToBsvSwapsTable,
  leSwapsTable,
  ordersTable,
  tradeExecutionEventsTable,
} from "@workspace/db/schema";
import { BoundedMap } from "../lib/boundedMap.js";
import {
  verifyWalletRequestProof,
} from "../lib/walletRequestAuth.js";
import { verifyWalletMessageSignature } from "../lib/walletAuth.js";
import { leRequest } from "../lib/lePriceCache.js";
import { getCNExchange } from "../lib/changenow.js";
import { getSXExchange } from "../lib/stealthex.js";
import { getSsExchange } from "../lib/simpleswap.js";
import { getChangellyExchange } from "../lib/changelly.js";
import { getSzTransactionStatus } from "../lib/swapzone.js";
import { getDeployedOrderbookEscrowConfig, publicClient } from "../lib/evmOrderbookEscrow.js";
import { reconcileSettlementProof } from "../lib/evmSettlementRecovery.js";
import {
  exactExecutionAmounts,
  executionOwnerMatches,
  inspectOrderReceipt,
  parseExecutionFunding,
  validExecutionId,
} from "../lib/tradeExecutionEvidence.js";
import { getTokenInfo } from "../lib/tokenRegistry.js";
import { bindProviderResponseId } from "../lib/providerStatusEvidence.mjs";

const router = Router();
const EVENT_RESOURCE = "trade-execution-events" as const;
const SESSION_TTL_MS = 15 * 60_000;
const SETTLEMENT_SYNC_CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_EVENTS_PER_PAGE = 100;
const sessions = new BoundedMap<string, { subjectType: SubjectType; subjectId: string; ownerAddress: string; expiresAt: number }>(10_000);
const settlementSyncChallenges = new BoundedMap<string, {
  subjectId: string; ownerAddress: string; txHash: `0x${string}`; matchedOrderId: string;
  message: string; expiresAt: number;
}>(10_000);
const providerStatusCache = new Map<string, { checkedAt: number; status: ProviderStatus | null }>();

type SubjectType = "order" | "bsv_intent" | "evm_to_bsv_swap" | "provider_swap";
type EventSource = "backend" | "chain_receipt" | "provider_status" | "wallet";
type EventStatus = "verified" | "pending" | "failed" | "neutral";
type ProviderStatus = { status: string; txHash: string | null };

type EventDraft = {
  stage: string;
  status: EventStatus;
  title: string;
  detail?: string | null;
  source: EventSource;
  chainId?: number | null;
  txHash?: string | null;
  explorerUrl?: string | null;
  confirmations?: number | null;
  requiredConfirmations?: number | null;
  provider?: string | null;
  occurredAt?: Date;
};

type SubjectView = {
  subjectType: SubjectType;
  subjectId: string;
  ownerAddress: string;
  snapshot: Record<string, unknown>;
  currentEvents: EventDraft[];
  providerSwap?: { provider: string; providerId: string | null };
};

function normalizeAddress(value: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(value) ? value.toLowerCase() : value;
}

function formatIntegerUnits(raw: string | number, decimals: number): string {
  const value = BigInt(String(raw));
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = magnitude / scale;
  const remainder = magnitude % scale;
  const fraction = remainder.toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function stableEventKey(subjectType: SubjectType, subjectId: string, event: EventDraft): string {
  const material = JSON.stringify({
    subjectType,
    subjectId,
    stage: event.stage,
    status: event.status,
    title: event.title,
    detail: event.detail ?? null,
    source: event.source,
    chainId: event.chainId ?? null,
    txHash: event.txHash ?? null,
    confirmations: event.confirmations ?? null,
    requiredConfirmations: event.requiredConfirmations ?? null,
    provider: event.provider ?? null,
  });
  return crypto.createHash("sha256").update(material).digest("hex");
}

export async function appendTradeExecutionEvent(params: {
  subjectType: SubjectType;
  subjectId: string;
  ownerAddress: string;
  event: EventDraft;
}): Promise<void> {
  const { subjectType, subjectId, ownerAddress, event } = params;
  const fingerprint = stableEventKey(subjectType, subjectId, event);
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SET LOCAL lock_timeout = '2s'");
    // Serialize append/dedup per subject. Comparing the most recent observation
    // permits A→B→A (including reorg then restoration) without duplicate polls.
    await connection.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${subjectType}/${subjectId}`]);
    const previous = await connection.query<{ sequence: number; idempotency_key: string }>(
      `SELECT sequence,idempotency_key FROM trade_execution_events
       WHERE subject_type=$1 AND subject_id=$2 AND source=$3
         AND COALESCE(tx_hash,'')=$4 ORDER BY sequence DESC LIMIT 1`,
      [subjectType, subjectId, event.source, event.txHash ?? ""],
    );
    const last = previous.rows[0];
    if (!last || !last.idempotency_key.startsWith(`${fingerprint}:`)) {
      await connection.query(
        `INSERT INTO trade_execution_events
         (subject_type,subject_id,owner_address,idempotency_key,stage,status,title,detail,source,
          chain_id,tx_hash,explorer_url,confirmations,required_confirmations,provider,occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [subjectType,subjectId,ownerAddress,`${fingerprint}:${last?.sequence ?? 0}`,event.stage,event.status,
          event.title,event.detail ?? null,event.source,event.chainId ?? null,event.txHash ?? null,
          event.explorerUrl ?? null,event.confirmations ?? null,event.requiredConfirmations ?? null,
          event.provider ?? null,event.occurredAt ?? new Date()],
      );
    }
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { connection.release(); }
}

export function orderStatusEvent(status: string, filledQuantity: string, remainingQuantity: string): EventDraft {
  switch (status.toLowerCase()) {
    case "open":
      return {
        stage: "open_awaiting_liquidity",
        status: "verified",
        title: "Order is open and awaiting liquidity",
        detail: `Backend order state is open. Filled: ${filledQuantity}; remaining: ${remainingQuantity}. An open order is not a completed trade.`,
        source: "backend",
      };
    case "pending":
    case "processing":
    case "settlement_pending":
      return {
        stage: status.toLowerCase() === "settlement_pending" ? "settlement_pending" : "execution_pending",
        status: "pending",
        title: status.toLowerCase() === "settlement_pending" ? "Settlement is pending" : "Order processing is pending",
        detail: `Backend order state is ${status}. No completed on-chain settlement is asserted.`,
        source: "backend",
      };
    case "partial":
      return {
        stage: "partial_fill",
        status: "verified",
        title: "Partial fill recorded by the backend",
        detail: `Filled: ${filledQuantity}; remaining: ${remainingQuantity}. The order is not fully settled.`,
        source: "backend",
      };
    case "filled":
      return {
        stage: "fill_recorded",
        status: "verified",
        title: "Fill recorded by the backend",
        detail: "The backend marks this order filled. This event alone does not prove on-chain settlement or wallet balance refresh.",
        source: "backend",
      };
    case "cancelled":
      return {
        stage: "cancelled_backend",
        status: "verified",
        title: "Order cancellation recorded by the backend",
        detail: "This is the order-book state. It does not by itself confirm an on-chain escrow cancellation or refund.",
        source: "backend",
      };
    case "expired":
      return {
        stage: "order_expired",
        status: "verified",
        title: "Order expired",
        detail: "Backend order state is expired. No refund is asserted without separate verified refund evidence.",
        source: "backend",
      };
    default:
      return {
        stage: "order_state_unknown",
        status: "neutral",
        title: "Order state is not mapped",
        detail: `Current backend state: ${status || "unknown"}. No execution outcome is inferred.`,
        source: "backend",
      };
  }
}

export function providerStatusEvent(provider: string, status: string, txHash: string | null): EventDraft {
  const normalized = status.toLowerCase();
  const labels: Record<string, { stage: string; title: string; status: EventStatus }> = {
    wait: { stage: "provider_waiting", title: "Provider is waiting for the deposit", status: "pending" },
    confirmation: { stage: "provider_confirming", title: "Provider is confirming the deposit", status: "pending" },
    exchanging: { stage: "provider_exchanging", title: "Provider reports exchange in progress", status: "pending" },
    sending: { stage: "provider_sending", title: "Provider reports payout in progress", status: "pending" },
    finished: { stage: "provider_reports_finished", title: "Provider reports the exchange finished", status: "neutral" },
    failed: { stage: "provider_reports_failed", title: "Provider reports a failure", status: "failed" },
    refunded: { stage: "provider_reports_refunded", title: "Provider reports a refund", status: "neutral" },
    overdue: { stage: "provider_reports_overdue", title: "Provider reports the exchange overdue", status: "failed" },
    emergency: { stage: "provider_reports_emergency", title: "Provider reports an emergency state", status: "failed" },
  };
  const mapped = labels[normalized] ?? {
    stage: "provider_status_unknown",
    title: "Provider returned an unmapped status",
    status: "neutral" as const,
  };
  return {
    ...mapped,
    source: "provider_status",
    provider,
    txHash,
    detail: "Provider-reported status only (evidence_source: provider_reported), not an on-chain confirmation or proof that the receiving wallet balance refreshed.",
  };
}

function validTxHash(value: unknown): string | null {
  const hash = typeof value === "string" ? value.trim() : "";
  return /^(0x[0-9a-fA-F]{64}|[0-9a-fA-F]{64})$/.test(hash) ? hash : null;
}

function knownExplorerUrl(txHash: string | null, chainId?: number | null, networkType?: string | null): string | null {
  if (!txHash) return null;
  const evm: Record<number, string> = {
    1: "https://etherscan.io/tx/",
    10: "https://optimistic.etherscan.io/tx/",
    56: "https://bscscan.com/tx/",
    137: "https://polygonscan.com/tx/",
    8453: "https://basescan.org/tx/",
    42161: "https://arbiscan.io/tx/",
    43114: "https://snowtrace.io/tx/",
    59144: "https://lineascan.build/tx/",
  };
  if (txHash.startsWith("0x")) {
    const base = chainId == null ? null : evm[chainId];
    return base ? `${base}${txHash}` : null;
  }
  return networkType === "bsv" ? `https://whatsonchain.com/tx/${txHash}` : null;
}

async function resolveSubject(subjectType: SubjectType, subjectId: string): Promise<SubjectView | null> {
  if (subjectType === "order") {
    const [row] = await db.select().from(ordersTable).where(eq(ordersTable.id, subjectId)).limit(1);
    if (!row) return null;
    const [base = "", quote = ""] = row.symbol.split("/");
    const event = orderStatusEvent(row.status, String(row.filledQuantity), String(row.remainingQuantity));
    if (row.txid) {
      const txHash = validTxHash(row.txid);
      if (txHash) {
        event.txHash = txHash;
        event.chainId = row.chainId;
        event.explorerUrl = knownExplorerUrl(txHash, row.chainId, row.networkType);
      }
    }
    return {
      subjectType,
      subjectId,
      ownerAddress: row.walletAddress,
      snapshot: {
        id: row.id,
        kind: "order",
        status: row.status,
        symbol: row.symbol,
        side: row.side === "buy" || row.side === "sell" ? row.side : null,
        orderType: row.type === "market" || row.type === "limit" ? row.type : null,
        ...exactExecutionAmounts({
          symbol: row.symbol, side: row.side, quantity: String(row.quantity),
          total: row.total == null ? null : String(row.total), filledQuantity: String(row.filledQuantity),
          remainingQuantity: String(row.remainingQuantity),
        }),
        amountOut: null,
        assetIn: row.side === "sell" ? base : quote,
        assetOut: row.side === "sell" ? quote : base,
        chainId: row.chainId,
        fee: `${row.fee} ${row.feeAsset} (backend record)`,
        escrowAddress: parseExecutionFunding(row.fundingRef)?.address ?? null,
        tokenAddress: parseExecutionFunding(row.fundingRef)
          ? getTokenInfo(1, row.side === "sell" ? base : quote)?.address ?? null
          : null,
        quoteExpiresAt: null,
        custodyRoute: row.fundingRef?.startsWith("evm-order:")
          ? "Wallet-funded escrow order"
          : row.fundingRef?.startsWith("evm-sig:")
            ? "Wallet-authorized order; settlement evidence shown separately"
            : "Order-book route; funding details are not inferred",
      },
      currentEvents: [event],
    };
  }

  if (subjectType === "bsv_intent") {
    const [row] = await db.select().from(bsvIntentSessionsTable).where(eq(bsvIntentSessionsTable.id, subjectId)).limit(1);
    if (!row) return null;
    const currentEvents: EventDraft[] = [];
    if (row.fundingTxid) {
      const fundingHash = validTxHash(row.fundingTxid);
      currentEvents.push({
        stage: row.fundingConfirmed && row.confirmations >= 3 ? "escrow_funded" : "funding_broadcast",
        status: "pending",
        title: row.fundingConfirmed && row.confirmations >= 3 ? "BSV watcher reports funding confirmations" : "BSV funding transaction reported",
        detail: row.fundingConfirmed && row.confirmations >= 3
          ? "The BSV watcher reports the funding transaction reached its confirmation threshold."
          : "A funding transaction is recorded, but the configured confirmation threshold has not been reached.",
        source: "backend",
        txHash: fundingHash,
        explorerUrl: knownExplorerUrl(fundingHash, null, "bsv"),
        confirmations: row.confirmations,
        requiredConfirmations: 3,
      });
    }
    if (row.claimTxid) {
      const claimHash = validTxHash(row.claimTxid);
      const claimed = row.status === "CLAIMED";
      currentEvents.push({
        stage: claimed ? "settled" : "claim_broadcast",
        status: "pending",
        title: claimed ? "Backend reports HTLC claim confirmation" : "HTLC claim transaction reported",
        detail: claimed ? "The backend records the claim as confirmed." : "The claim transaction is not yet recorded as confirmed.",
        source: "backend",
        txHash: claimHash,
        explorerUrl: knownExplorerUrl(claimHash, null, "bsv"),
      });
    }
    if (row.refundTxid) {
      const refundHash = validTxHash(row.refundTxid);
      const refunded = row.status === "REFUNDED";
      currentEvents.push({
        stage: refunded ? "refund_confirmed" : "refund_broadcast",
        status: "pending",
        title: refunded ? "Backend reports HTLC refund confirmation" : "HTLC refund transaction reported",
        detail: refunded ? "The backend records the refund as confirmed." : "The refund transaction is not yet recorded as confirmed.",
        source: "backend",
        txHash: refundHash,
        explorerUrl: knownExplorerUrl(refundHash, null, "bsv"),
      });
    }
    if (currentEvents.length === 0) {
      const pending = row.status === "PENDING_FUNDING";
      currentEvents.push({
        stage: pending ? "awaiting_funding" : "swap_state",
        status: pending ? "pending" : "neutral",
        title: pending ? "Swap intent is awaiting funding" : `Swap state: ${row.status}`,
        detail: "No funding, claim, or refund transaction evidence is recorded yet.",
        source: "backend",
      });
    }
    return {
      subjectType,
      subjectId,
      ownerAddress: row.userAddress,
      snapshot: {
        id: row.id,
        kind: "bsv_intent",
        status: row.status,
        amountIn: `${formatIntegerUnits(row.amountInSat, 8)} BSV`,
        amountOut: null,
        amountLocked: null,
        amountRefunded: null,
        assetIn: "BSV",
        assetOut: row.tokenOut,
        escrowAddress: row.htlcAddress,
        custodyRoute: "BSV HTLC; user-funded",
        unsupportedReason: "BSV transaction identifiers and watcher reports are shown; this tracker cannot independently verify BSV claim/refund receipts or destination delivery.",
        quoteExpiresAt: row.expiresAt.toISOString(),
      },
      currentEvents,
    };
  }

  if (subjectType === "evm_to_bsv_swap") {
    const [row] = await db.select().from(evmToBsvSwapsTable).where(eq(evmToBsvSwapsTable.id, subjectId)).limit(1);
    if (!row) return null;
    const lockHash = validTxHash(row.evmLockTxHash);
    const deliveryHash = validTxHash(row.solverBsvTxid);
    const currentEvents: EventDraft[] = [];
    if (lockHash) {
      currentEvents.push({
        stage: "lock_transaction_reported",
        status: "pending",
        title: "EVM lock transaction was reported",
        detail: "The stored transaction hash is not independently confirmed by this status view.",
        source: "backend",
        chainId: row.chainId,
        txHash: lockHash,
        explorerUrl: knownExplorerUrl(lockHash, row.chainId),
      });
    } else {
      currentEvents.push({
        stage: "awaiting_lock",
        status: row.status === "PENDING_LOCK" ? "pending" : "neutral",
        title: "Swap is awaiting an EVM lock transaction",
        detail: "No EVM lock transaction hash is recorded.",
        source: "backend",
      });
    }
    if (deliveryHash) {
      currentEvents.push({
        stage: "solver_delivery_reported",
        status: "pending",
        title: "Solver delivery transaction was reported",
        detail: "The recorded BSV transaction has not been independently confirmed by this status view.",
        source: "backend",
        txHash: deliveryHash,
        explorerUrl: knownExplorerUrl(deliveryHash, null, "bsv"),
      });
    }
    return {
      subjectType,
      subjectId,
      ownerAddress: row.userEvmAddress,
      snapshot: {
        id: row.id,
        kind: "evm_to_bsv_swap",
        status: row.status,
        amountIn: `${row.amountInHuman} ${row.tokenIn}`,
        amountOut: row.estimatedBsvOut ? `${row.estimatedBsvOut} BSV (estimate)` : null,
        assetIn: row.tokenIn,
        assetOut: "BSV",
        chainId: row.chainId,
        tokenAddress: row.tokenAddress,
        custodyRoute: "EVM-to-BSV swap intent; chain confirmation is not inferred from a stored hash",
        quoteExpiresAt: row.expiresAt.toISOString(),
        unsupportedReason: row.status === "COMPLETE"
          ? "The backend marks the swap complete, but this record does not contain independent destination-chain confirmation evidence."
          : null,
      },
      currentEvents,
    };
  }

  const externalRows = await pool.query<Record<string, unknown>>(
    "SELECT id, venue, venue_tx_id, wallet_address, from_coin, to_coin, from_amount, to_amount, status FROM external_swaps WHERE id = $1 LIMIT 1",
    [subjectId],
  );
  const external = externalRows.rows[0];
  if (external) {
    const provider = typeof external.venue === "string" ? external.venue : "unknown";
    return {
      subjectType,
      subjectId,
      ownerAddress: String(external.wallet_address ?? ""),
      snapshot: {
        id: subjectId,
        kind: "provider_swap",
        status: String(external.status ?? "unknown"),
        amountIn: external.from_amount == null ? null : `${String(external.from_amount)} ${String(external.from_coin ?? "")}`.trim(),
        amountOut: external.to_amount == null ? null : `${String(external.to_amount)} ${String(external.to_coin ?? "")}`.trim(),
        assetIn: external.from_coin == null ? null : String(external.from_coin),
        assetOut: external.to_coin == null ? null : String(external.to_coin),
        provider,
        custodyRoute: "Third-party provider custody; deposit and payout are controlled by the provider",
        unsupportedReason: providerStatusAdapterSupported(provider)
          ? null
          : `The ${provider} route has no status adapter in this tracker.`,
      },
      currentEvents: [{
        stage: "provider_status_not_refreshed",
        status: "neutral",
        title: "Provider status has not been refreshed",
        detail: "No provider response has been observed in this session.",
        source: "provider_status",
        provider,
      }],
      providerSwap: {
        provider,
        providerId: typeof external.venue_tx_id === "string" ? external.venue_tx_id : null,
      },
    };
  }

  const [row] = await db.select().from(leSwapsTable).where(eq(leSwapsTable.id, subjectId)).limit(1);
  if (!row) return null;
  return {
    subjectType,
    subjectId,
    ownerAddress: row.withdrawal,
    snapshot: {
      id: row.id,
      kind: "provider_swap",
      status: row.status,
      amountIn: `${row.depositAmount} ${row.coinFrom}`,
      amountOut: row.withdrawalAmount ? `${row.withdrawalAmount} ${row.coinTo}` : null,
      assetIn: row.coinFrom,
      assetOut: row.coinTo,
      provider: "letsexchange",
      custodyRoute: "Third-party provider custody; deposit and payout are controlled by the provider",
    },
    currentEvents: [{
      stage: "provider_status_not_refreshed",
      status: "neutral",
      title: "Provider status has not been refreshed",
      detail: "No provider response has been observed in this session.",
      source: "provider_status",
      provider: "letsexchange",
    }],
    providerSwap: { provider: "letsexchange", providerId: row.id },
  };
}

function providerStatusAdapterSupported(venue: string): boolean {
  return ["letsexchange", "simpleswap", "swapzone", "changenow", "stealthex", "changelly"].includes(venue.toLowerCase());
}

function canonicalProviderStatus(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (["new", "wait", "waiting", "waiting_deposit"].includes(normalized)) return "wait";
  if (["confirming", "confirmation", "verifying"].includes(normalized)) return "confirmation";
  if (["exchanging", "processing", "completing"].includes(normalized)) return "exchanging";
  if (["sending", "sent"].includes(normalized)) return "sending";
  if (["finished", "done", "success", "completed", "complete"].includes(normalized)) return "finished";
  if (["failed", "error"].includes(normalized)) return "failed";
  if (normalized === "refunded") return "refunded";
  if (["overdue", "expired"].includes(normalized)) return "overdue";
  if (normalized === "emergency") return "emergency";
  return normalized;
}

async function refreshProviderStatus(subjectId: string, provider: string, providerId: string | null): Promise<ProviderStatus | null> {
  const cacheKey = `${provider.toLowerCase()}:${providerId ?? subjectId}`;
  const cached = providerStatusCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < 15_000) return cached.status;
  if (cached) providerStatusCache.delete(cacheKey);

  if (!providerStatusAdapterSupported(provider)) return null;
  const id = providerId ?? subjectId;
  let rawStatus = "";
  let rawTxHash: unknown = null;
  if (provider.toLowerCase() === "letsexchange") {
    const result = await leRequest(`/v1/transaction/${encodeURIComponent(id)}/status`);
    if (result.ok) {
      const data = result.data;
      // H3 sibling: a bare status string cannot bind to this exchange
      // id, so it is not displayed as this exchange's outcome. Only an
      // object whose id binds to the requested id is accepted.
      rawStatus = data && typeof data === "object"
        && bindProviderResponseId(id, data, ["id", "transaction_id", "transactionId"])
        ? String((data as Record<string, unknown>).status ?? "")
        : "";
    }
  } else if (provider.toLowerCase() === "simpleswap") {
    const result = await getSsExchange(id);
    rawStatus = String(result?.status ?? "");
    rawTxHash = canonicalProviderStatus(rawStatus) === "refunded"
      ? result?.refundHash : result?.txTo;
  } else if (provider.toLowerCase() === "swapzone") {
    const result = await getSzTransactionStatus(id);
    rawStatus = String(result?.status ?? "");
    rawTxHash = canonicalProviderStatus(rawStatus) === "refunded"
      ? null : result?.txTo;
  } else if (provider.toLowerCase() === "changenow") {
    const result = await getCNExchange(id);
    rawStatus = String(result?.status ?? "");
    rawTxHash = canonicalProviderStatus(rawStatus) === "refunded"
      ? result?.refundHash : result?.txTo;
  } else if (provider.toLowerCase() === "stealthex") {
    const result = await getSXExchange(id);
    rawStatus = String(result?.status ?? "");
    rawTxHash = canonicalProviderStatus(rawStatus) === "refunded"
      ? null : result?.txTo;
  } else if (provider.toLowerCase() === "changelly") {
    const result = await getChangellyExchange(id);
    rawStatus = String(result?.status ?? "");
    rawTxHash = canonicalProviderStatus(rawStatus) === "refunded"
      ? result?.refundHash : result?.txTo;
  }
  const status = canonicalProviderStatus(rawStatus);
  if (!status) {
    providerStatusCache.set(cacheKey, { checkedAt: Date.now(), status: null });
    return null;
  }
  const value = { status, txHash: validTxHash(rawTxHash) };
  providerStatusCache.set(cacheKey, { checkedAt: Date.now(), status: value });
  if (providerStatusCache.size > 1000) {
    const oldest = [...providerStatusCache.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt).slice(0, 200);
    for (const [key] of oldest) providerStatusCache.delete(key);
  }
  return value;
}

function safeEvent(row: typeof tradeExecutionEventsTable.$inferSelect) {
  return {
    sequence: row.sequence,
    stage: row.stage,
    status: row.status,
    title: row.title,
    detail: row.detail,
    occurredAt: row.occurredAt.toISOString(),
    source: row.source,
    chainId: row.chainId,
    txHash: row.txHash,
    explorerUrl: row.explorerUrl,
    confirmations: row.confirmations,
    requiredConfirmations: row.requiredConfirmations,
    provider: row.provider,
  };
}

function sessionFor(req: Request, subjectType: SubjectType, subjectId: string) {
  const authorization = req.header("authorization") ?? "";
  const token = /^Bearer ([A-Za-z0-9_-]{40,})$/.exec(authorization)?.[1];
  if (!token) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const session = sessions.get(tokenHash);
  if (!session || session.expiresAt <= Date.now()) {
    sessions.delete(tokenHash);
    return null;
  }
  if (session.subjectType !== subjectType || session.subjectId !== subjectId) return null;
  return session;
}

function settlementSyncOrderEligible(row: typeof ordersTable.$inferSelect, ownerAddress: string): boolean {
  return executionOwnerMatches(row.walletAddress, ownerAddress) &&
    row.chainId === 1 &&
    row.networkType === "evm" &&
    ["processing", "settlement_pending"].includes(row.status) &&
    /^0x[0-9a-fA-F]{64}$/.test(row.txid ?? "") &&
    !!row.matchedOrderId &&
    row.matchedOrderId !== row.id &&
    !!parseExecutionFunding(row.fundingRef) &&
    row.side !== null &&
    row.symbol.includes("/");
}

function settlementSyncAuthMessage(params: {
  walletAddress: string; orderId: string; matchedOrderId: string; txHash: string; nonce: string; expiresAt: number;
}): string {
  return [
    "OrahDEX Ethereum settlement record sync",
    `Wallet: ${params.walletAddress}`,
    "Action: reconcile-confirmed-settlement",
    `Order ID: ${params.orderId}`,
    `Matched order ID: ${params.matchedOrderId}`,
    `Transaction hash: ${params.txHash}`,
    "Chain ID: 1",
    `Nonce: ${params.nonce}`,
    `Expires at: ${new Date(params.expiresAt).toISOString()}`,
    "This signature authorizes database reconciliation only. No transaction will be sent.",
  ].join("\n");
}

function parseSubjectType(value: string): SubjectType | null {
  return value === "order" || value === "bsv_intent" || value === "evm_to_bsv_swap" || value === "provider_swap"
    ? value
    : null;
}

function appendSnapshotEvents(view: SubjectView): Promise<void[]> {
  return (async () => {
    const result: void[] = [];
    for (const event of view.currentEvents) {
      result.push(await appendTradeExecutionEvent({
        subjectType: view.subjectType, subjectId: view.subjectId, ownerAddress: view.ownerAddress, event,
      }));
    }
    return result;
  })();
}

router.post("/trade-execution/:subjectType/:subjectId/session", async (req, res) => {
  const subjectType = parseSubjectType(req.params.subjectType);
  const subjectId = req.params.subjectId;
  const walletAddress = typeof req.body?.walletAddress === "string" ? req.body.walletAddress.trim() : "";
  const challengeId = req.header("x-wallet-auth-challenge") ?? undefined;
  const signature = req.header("x-wallet-auth-signature") ?? undefined;
  if (!subjectType || !validExecutionId(subjectId) || !walletAddress || !challengeId || !signature) {
    res.status(400).json({ error: "Wallet address and signed wallet authorization headers are required." });
    return;
  }
  try {
    const view = await resolveSubject(subjectType, subjectId);
    if (!view || normalizeAddress(view.ownerAddress) !== normalizeAddress(walletAddress)) {
      res.status(404).json({ error: "Execution not found for this wallet." });
      return;
    }
    await verifyWalletRequestProof({
      walletAddress,
      resource: EVENT_RESOURCE,
      method: "GET",
      resourceId: `${subjectType}/${subjectId}`,
      challengeId,
      signature,
    });
    const token = crypto.randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + SESSION_TTL_MS;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    sessions.set(tokenHash, { subjectType, subjectId, ownerAddress: view.ownerAddress, expiresAt });
    res.setHeader("Cache-Control", "no-store");
    res.json({ accessToken: token, expiresAt: new Date(expiresAt).toISOString() });
  } catch (error) {
    req.log.warn({ error: error instanceof Error ? error.message : "unknown" }, "Trade execution access denied");
    res.status(401).json({ error: "Wallet authorization failed or expired." });
  }
});

router.post("/trade-execution/:subjectType/:subjectId/settlement-sync/challenge", async (req, res) => {
  const subjectType = parseSubjectType(req.params.subjectType);
  const subjectId = req.params.subjectId;
  if (subjectType !== "order" || !validExecutionId(subjectId)) {
    res.status(400).json({ error: "Settlement sync is available only for a valid order identifier." });
    return;
  }
  const session = sessionFor(req, "order", subjectId);
  if (!session) {
    res.status(401).json({ error: "A valid wallet-authorized session is required." });
    return;
  }
  try {
    const [row] = await db.select().from(ordersTable).where(eq(ordersTable.id, subjectId)).limit(1);
    if (!row || !settlementSyncOrderEligible(row, session.ownerAddress)) {
      res.status(409).json({ error: "This wallet has no eligible pending Ethereum escrow settlement for this order." });
      return;
    }
    const funding = parseExecutionFunding(row.fundingRef);
    if (!funding) {
      res.status(409).json({ error: "This order does not have a supported Ethereum escrow reference." });
      return;
    }
    const config = await getDeployedOrderbookEscrowConfig();
    if (!config.available || config.chainId !== 1 ||
        config.address.toLowerCase() !== funding.address.toLowerCase()) {
      res.status(503).json({ error: "The Ethereum escrow cannot be verified right now; the order was not changed." });
      return;
    }

    const nonce = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + SETTLEMENT_SYNC_CHALLENGE_TTL_MS;
    const message = settlementSyncAuthMessage({
      walletAddress: row.walletAddress,
      orderId: row.id,
      matchedOrderId: row.matchedOrderId!,
      txHash: row.txid!,
      nonce,
      expiresAt,
    });
    settlementSyncChallenges.set(nonce, {
      subjectId: row.id,
      ownerAddress: row.walletAddress,
      txHash: row.txid as `0x${string}`,
      matchedOrderId: row.matchedOrderId!,
      message,
      expiresAt,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      orderId: row.id,
      chainId: 1,
      nonce,
      message,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  } catch (error) {
    req.log.warn({ orderId: subjectId, error: error instanceof Error ? error.message : "unknown" },
      "Ethereum settlement sync challenge failed");
    res.status(503).json({ error: "Settlement verification is unavailable; the order was not changed." });
  }
});

router.post("/trade-execution/:subjectType/:subjectId/settlement-sync", async (req, res) => {
  const subjectType = parseSubjectType(req.params.subjectType);
  const subjectId = req.params.subjectId;
  if (subjectType !== "order" || !validExecutionId(subjectId)) {
    res.status(400).json({ error: "Settlement sync is available only for a valid order identifier." });
    return;
  }
  const session = sessionFor(req, "order", subjectId);
  if (!session) {
    res.status(401).json({ error: "A valid wallet-authorized session is required." });
    return;
  }
  const nonce = typeof req.body?.nonce === "string" ? req.body.nonce : "";
  const signature = typeof req.body?.signature === "string" ? req.body.signature : "";
  if (req.body?.chainId !== 1 || !/^[0-9a-f]{64}$/i.test(nonce) || !/^0x[0-9a-fA-F]+$/.test(signature)) {
    res.status(400).json({ error: "A chain-1 challenge nonce and wallet signature are required." });
    return;
  }
  const challenge = settlementSyncChallenges.get(nonce);
  if (challenge) settlementSyncChallenges.delete(nonce);
  if (!challenge || challenge.expiresAt <= Date.now() ||
      challenge.subjectId !== subjectId ||
      !executionOwnerMatches(challenge.ownerAddress, session.ownerAddress)) {
    res.status(401).json({ error: "The settlement sync challenge is missing, expired, or belongs to another order." });
    return;
  }
  try {
    verifyWalletMessageSignature(challenge.ownerAddress, challenge.message, signature);
  } catch {
    res.status(401).json({ error: "The wallet signature did not authorize this settlement sync." });
    return;
  }

  try {
    const [row] = await db.select().from(ordersTable).where(eq(ordersTable.id, subjectId)).limit(1);
    if (!row || !settlementSyncOrderEligible(row, challenge.ownerAddress) ||
        row.txid?.toLowerCase() !== challenge.txHash.toLowerCase() ||
        row.matchedOrderId !== challenge.matchedOrderId) {
      res.status(409).json({ error: "The order changed after the challenge; no settlement data was updated." });
      return;
    }
    const funding = parseExecutionFunding(row.fundingRef);
    const config = await getDeployedOrderbookEscrowConfig();
    if (!funding || !config.available || config.chainId !== 1 ||
        config.address.toLowerCase() !== funding.address.toLowerCase()) {
      res.status(503).json({ error: "The Ethereum escrow cannot be verified right now; the order was not changed." });
      return;
    }

    const reconciled = await reconcileSettlementProof(challenge.txHash);
    if (!reconciled) {
      res.status(409).json({ error: "The settlement is not yet confirmed or no longer owns this order. The record was not changed." });
      return;
    }
  } catch (error) {
    req.log.warn({ orderId: subjectId, txHash: challenge.txHash,
      error: error instanceof Error ? error.message : "unknown" },
    "Ethereum settlement sync failed");
    res.status(409).json({ error: "Settlement could not be reconciled; existing order and proof links were left unchanged." });
    return;
  }

  let updated: typeof ordersTable.$inferSelect | undefined;
  try {
    [updated] = await db.select().from(ordersTable).where(eq(ordersTable.id, subjectId)).limit(1);
  } catch (error) {
    req.log.error({ orderId: subjectId, txHash: challenge.txHash,
      error: error instanceof Error ? error.message : "unknown" },
    "Ethereum settlement updated but response reload failed");
    res.status(503).json({ reconciled: true, orderId: subjectId,
      error: "Settlement was reconciled. Refresh the order list to load the updated quantities." });
    return;
  }
  if (!updated || !executionOwnerMatches(updated.walletAddress, challenge.ownerAddress)) {
    res.status(404).json({ reconciled: true, orderId: subjectId,
      error: "Settlement was reconciled, but the updated order could not be loaded for this wallet." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({
    reconciled: true,
    orderId: updated.id,
    chainId: 1,
    txHash: challenge.txHash,
    order: {
      status: updated.status,
      quantity: String(updated.quantity),
      filledQuantity: String(updated.filledQuantity),
      remainingQuantity: String(updated.remainingQuantity),
      matchedOrderIdPreserved: updated.matchedOrderId === challenge.matchedOrderId,
    },
    transactionProofPreserved: updated.txid?.toLowerCase() === challenge.txHash.toLowerCase(),
    message: "The confirmed Ethereum escrow state was reconciled to this order record. No wallet transaction was sent.",
  });
});

router.get("/trade-execution/:subjectType/:subjectId", async (req, res) => {
  const subjectType = parseSubjectType(req.params.subjectType);
  const subjectId = req.params.subjectId;
  if (!subjectType || !validExecutionId(subjectId)) {
    res.status(400).json({ error: "Unsupported execution identifier." });
    return;
  }
  const session = sessionFor(req, subjectType, subjectId);
  if (!session) {
    res.status(401).json({ error: "A valid wallet-authorized session is required." });
    return;
  }
  const afterSequence = Number(req.query.afterSequence ?? 0);
  const limit = Math.max(1, Math.min(Number(req.query.limit ?? 50), MAX_EVENTS_PER_PAGE));
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || !Number.isSafeInteger(limit)) {
    res.status(400).json({ error: "Invalid event cursor or page size." });
    return;
  }
  try {
    const view = await resolveSubject(subjectType, subjectId);
    if (!view || normalizeAddress(view.ownerAddress) !== normalizeAddress(session.ownerAddress)) {
      res.status(404).json({ error: "Execution not found for this wallet." });
      return;
    }

    if (view.providerSwap) {
      try {
        const providerStatus = await refreshProviderStatus(
          subjectId,
          view.providerSwap.provider,
          view.providerSwap.providerId,
        );
        if (providerStatus) {
          view.snapshot.status = providerStatus.status;
          const providerEvent = providerStatusEvent(
            view.providerSwap.provider,
            providerStatus.status,
            providerStatus.txHash,
          );
          await appendTradeExecutionEvent({
            subjectType,
            subjectId,
            ownerAddress: view.ownerAddress,
            event: providerEvent,
          });
          view.currentEvents = [providerEvent];
        }
      } catch {
        // Provider outages do not mean the swap failed; keep the last stored status.
      }
    }
    await appendSnapshotEvents(view);
    if (subjectType === "order") {
      const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, subjectId)).limit(1);
      const funding = parseExecutionFunding(order?.fundingRef);
      if (order && funding) {
        const configuredEscrow = await getDeployedOrderbookEscrowConfig();
        const hashes = [...new Set([funding.lockHash, order.txid].filter((hash): hash is string => !!hash))];
        for (const txHash of hashes) {
          const configured = configuredEscrow.available &&
            configuredEscrow.address.toLowerCase() === funding.address.toLowerCase();
          const evidence: EventDraft | null = configured
            ? await inspectOrderReceipt({
                client: publicClient(), fundingRef: order.fundingRef, ownerAddress: view.ownerAddress, txHash,
              })
            : {
                stage: "escrow_verification_unavailable", status: "neutral", source: "chain_receipt", txHash,
                title: "Escrow adapter is not verified",
                detail: "The order's funding contract does not match a currently verified configured escrow. No settlement or refund is inferred.",
              };
          if (evidence) await appendTradeExecutionEvent({ subjectType, subjectId, ownerAddress: view.ownerAddress, event: evidence });
        }
      }
    }
    const rows = await db.select().from(tradeExecutionEventsTable)
      .where(and(
        eq(tradeExecutionEventsTable.subjectType, subjectType),
        eq(tradeExecutionEventsTable.subjectId, subjectId),
        eq(tradeExecutionEventsTable.ownerAddress, view.ownerAddress),
        gt(tradeExecutionEventsTable.sequence, afterSequence),
      ))
      .orderBy(asc(tradeExecutionEventsTable.sequence))
      .limit(limit);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      snapshot: view.snapshot,
      events: rows.map(safeEvent),
      nextSequence: rows.length ? rows[rows.length - 1]!.sequence : afterSequence,
      hasMore: rows.length === limit,
      sessionExpiresAt: new Date(session.expiresAt).toISOString(),
    });
  } catch (error) {
    req.log.error({ error }, "Trade execution event read failed");
    res.status(503).json({ error: "Execution evidence is temporarily unavailable." });
  }
});

router.get("/trade-execution/:subjectType/:subjectId/receipt", async (req, res) => {
  const subjectType = parseSubjectType(req.params.subjectType);
  const subjectId = req.params.subjectId;
  const session = subjectType && subjectId ? sessionFor(req, subjectType, subjectId) : null;
  if (!subjectType || !validExecutionId(subjectId) || !session) {
    res.status(401).json({ error: "A valid wallet-authorized session is required." });
    return;
  }
  try {
    const view = await resolveSubject(subjectType, subjectId);
    if (!view || normalizeAddress(view.ownerAddress) !== normalizeAddress(session.ownerAddress)) {
      res.status(404).json({ error: "Execution not found." });
      return;
    }
    await appendSnapshotEvents(view);
    const rows = await db.select().from(tradeExecutionEventsTable)
      .where(and(
        eq(tradeExecutionEventsTable.subjectType, subjectType),
        eq(tradeExecutionEventsTable.subjectId, subjectId),
        eq(tradeExecutionEventsTable.ownerAddress, view.ownerAddress),
      ))
      .orderBy(desc(tradeExecutionEventsTable.sequence))
      .limit(501);
    const eventsTruncated = rows.length > 500;
    const receiptEvents = rows.slice(0, 500).reverse();
    const receipt = {
      format: "orahdex-execution-evidence-v1",
      generatedAt: new Date().toISOString(),
      snapshot: view.snapshot,
      events: receiptEvents.map(safeEvent),
      eventsTruncated,
      note: "Sanitized status evidence only; at most the latest 500 events are included. This receipt does not authorize, broadcast, or prove any transaction beyond the evidence listed.",
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="orahdex-${subjectType}-${subjectId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48)}-receipt.json"`);
    res.json(receipt);
  } catch (error) {
    req.log.error({ error }, "Trade execution receipt generation failed");
    res.status(503).json({ error: "Execution receipt is temporarily unavailable." });
  }
});

export default router;
