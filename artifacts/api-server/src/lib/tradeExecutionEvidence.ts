import { decodeEventLog, formatUnits, type Hex } from "viem";
import { ORDERBOOK_ESCROW_ABI } from "./evmOrderbookEscrow.js";

export type EvidenceStage = {
  stage: string;
  status: "verified" | "pending" | "failed" | "neutral";
  title: string;
  detail: string;
  source: "chain_receipt";
  chainId: number;
  txHash: string;
  explorerUrl: string;
  confirmations: number;
  requiredConfirmations: number;
};

export function parseExecutionFunding(ref: string | null | undefined) {
  const match = /^evm-order:1:(0x[0-9a-f]{40}):(0x[0-9a-f]{64}):(0x[0-9a-f]{64})$/i.exec(ref ?? "");
  return match ? { address: match[1] as Hex, key: match[2] as Hex, lockHash: match[3] as Hex } : null;
}

export function validExecutionId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function executionOwnerMatches(left: string, right: string): boolean {
  const evm = /^0x[0-9a-fA-F]{40}$/;
  return evm.test(left) && evm.test(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/** All amount values remain strings, including the fee/quantity boundary. */
export function exactExecutionAmounts(order: {
  symbol: string; side: string; quantity: string; total: string | null; filledQuantity: string;
  remainingQuantity?: string | null;
}) {
  const [base = "", quote = ""] = order.symbol.split("/");
  return {
    amountIn: order.side === "sell"
      ? `${order.quantity} ${base}`
      : order.total == null ? null : `${order.total} ${quote}`,
    amountFilled: `${order.filledQuantity} ${base}`,
    amountRemaining: order.remainingQuantity == null ? null : `${order.remainingQuantity} ${base}`,
    assetIn: order.side === "sell" ? base : quote,
    assetOut: order.side === "sell" ? quote : base,
  };
}

type ReceiptClient = {
  getChainId(): Promise<number>;
  getTransactionReceipt(params: { hash: Hex }): Promise<any>;
  getBlockNumber(): Promise<bigint>;
  getBlock(params: { blockNumber: bigint }): Promise<{ hash: string | null }>;
};

/**
 * Read-only verification for the existing Ethereum escrow adapter. An arbitrary
 * successful transfer is not settlement: the contract, order key and owner
 * must match the decoded escrow event. This never broadcasts or credits funds.
 */
export async function inspectOrderReceipt(params: {
  client: ReceiptClient;
  fundingRef: string | null;
  ownerAddress: string;
  txHash: string;
}): Promise<EvidenceStage | null> {
  const funding = parseExecutionFunding(params.fundingRef);
  if (!funding || !/^0x[0-9a-fA-F]{64}$/.test(params.txHash)) return null;
  const { client } = params;
  const common = {
    source: "chain_receipt" as const,
    chainId: 1,
    txHash: params.txHash,
    explorerUrl: `https://etherscan.io/tx/${params.txHash}`,
    confirmations: 0,
    requiredConfirmations: 3,
  };
  try {
    if (await client.getChainId() !== 1) throw new Error("Unexpected chain identity");
    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: params.txHash as Hex });
    } catch (error: any) {
      if (error?.name === "TransactionReceiptNotFoundError") {
        return { ...common, stage: "transaction_unknown", status: "pending",
          title: "Receipt is missing or no longer canonical",
          detail: "This transaction is not confirmed by the current RPC. It may be pending, dropped, or reorganized. Do not resubmit automatically." };
      }
      throw error;
    }
    const [head, block] = await Promise.all([
      client.getBlockNumber(),
      client.getBlock({ blockNumber: receipt.blockNumber }),
    ]);
    if (!block.hash || block.hash.toLowerCase() !== String(receipt.blockHash).toLowerCase() || head < receipt.blockNumber) {
      return { ...common, stage: "chain_reorg", status: "pending", title: "Receipt is no longer canonical",
        detail: "The receipt block does not match the canonical chain. Earlier confirmation evidence is historical; no transaction is resubmitted." };
    }
    const confirmations = Number(head - receipt.blockNumber + 1n);
    const evidence = { ...common, confirmations };
    const networkFee = typeof receipt.gasUsed === "bigint" && typeof receipt.effectiveGasPrice === "bigint"
      ? ` Network gas cost: ${(receipt.gasUsed * receipt.effectiveGasPrice).toString()} wei.`
      : " Network gas cost was not available in this receipt.";
    const finality = " Verification uses a three-confirmation threshold, not an Ethereum finalized checkpoint.";
    if (receipt.status !== "success") {
      return { ...evidence, stage: "transaction_reverted", status: "failed", title: "Transaction reverted",
        detail: "The canonical transaction receipt reports failure. No settlement or refund is inferred." };
    }
    const mature = confirmations >= 3;
    const decoded = (receipt.logs as any[]).flatMap(log => {
      if (String(log.address).toLowerCase() !== funding.address.toLowerCase()) return [];
      try { return [decodeEventLog({ abi: ORDERBOOK_ESCROW_ABI, data: log.data, topics: log.topics })]; }
      catch { return []; }
    });
    for (const event of decoded) {
      const args = event.args as any;
      const keyMatches = (value: unknown) => String(value).toLowerCase() === funding.key.toLowerCase();
      const ownerMatches = (value: unknown) => executionOwnerMatches(String(value), params.ownerAddress);
      if (event.eventName === "OrderOpened" && keyMatches(args.orderId) && ownerMatches(args.maker) &&
          params.txHash.toLowerCase() === funding.lockHash.toLowerCase()) {
        return { ...evidence, stage: mature ? "escrow_funded" : "funding_confirming",
          status: mature ? "verified" : "pending",
          title: mature ? "Escrow funding verified" : "Escrow funding is confirming",
          detail: `Escrow OrderOpened matches this wallet and order. Locked ${args.escrowAmount.toString()} base units (${formatUnits(args.escrowAmount, 18)} at this adapter's verified 18 decimals). Funding is not a completed trade.${networkFee}${finality}` };
      }
      if (event.eventName === "OrderCancelled" && keyMatches(args.orderId) && ownerMatches(args.maker)) {
        return { ...evidence, stage: mature ? "refund_confirmed" : "refund_confirming",
          status: mature ? "verified" : "pending",
          title: mature ? "Cancellation and refund verified" : "Cancellation and refund are confirming",
          detail: `Escrow OrderCancelled matches this wallet and order. Refund ${args.refundAmount.toString()} base units (${formatUnits(args.refundAmount, 18)} at this adapter's verified 18 decimals). No internal balance is credited by this tracker.${networkFee}${finality}` };
      }
      if (event.eventName === "OrderSettled" &&
          ((keyMatches(args.buyOrderId) && ownerMatches(args.buyer)) || (keyMatches(args.sellOrderId) && ownerMatches(args.seller)))) {
        return { ...evidence, stage: mature ? "settlement_confirmed" : "settlement_confirming",
          status: mature ? "verified" : "pending",
          title: mature ? "Escrow fill settlement verified" : "Escrow fill settlement is confirming",
          detail: `OrderSettled matches this wallet and order: base ${args.baseAmount.toString()}, gross quote ${args.grossQuoteAmount.toString()}, fee ${args.feeAmount.toString()} base units. This receipt proves this fill, not that the entire order filled or the wallet balance refreshed.${networkFee}${finality}` };
      }
    }
    return { ...evidence, stage: "receipt_unmatched", status: "neutral",
      title: "Receipt does not prove this order's execution",
      detail: "No matching escrow event for this order and original wallet owner was found. No settlement or refund is inferred." };
  } catch {
    return { ...common, stage: "chain_verification_unavailable", status: "neutral",
      title: "Chain verification is unavailable",
      detail: "The RPC could not verify the canonical receipt and chain identity. Transaction outcome is unknown; do not resubmit automatically." };
  }
}
