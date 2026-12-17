/**
 * spotSettlement.ts — MARKET and LIMIT trade settlement for OrahDEX
 *
 * Handles one fill at a time.  Called from the matching loop in orders.ts
 * (or any future matching engine) for each counter-order that is consumed.
 *
 * Settlement pipeline for each supported same-network fill:
 *   1. Detect cross-chain and reject it before DB/ledger/broadcast side effects.
 *   2. Build OP_RETURN payload (v2 audit record).
 *   3. Settle ledger balances atomically (locked→available for both parties).
 *   4. Attempt a real BSV audit broadcast; never treat a local txid as funding.
 *   5. Return the result for the matching loop to record.
 *
 * ── Invariants ────────────────────────────────────────────────────────────────
 *
 *   • settleTrade() is called for every fill, including bot fills, so
 *     ledger balances are always consistent.
 *   • Cross-chain fills fail before settlement until both spend paths are secure.
 *   • A local-only audit txid is not proof that a transfer was broadcast.
 */

import crypto from "node:crypto";
import type { Logger } from "pino";
import { buildSettlement } from "./settlement.js";
import { getOrCreateWallet, fetchWalletBalance } from "./bsvWallet.js";
import { parseUnits, formatUnits, mulPriceQty } from "./money.js";
import { broadcastSettlement } from "./bsvBroadcaster.js";
import { settleTrade } from "./ledger.js";
import { BOT_ADDRESS } from "./liquidityBot.js";
import { onTradeSettled as copyVaultOnTradeSettled } from "./copyOrchestrator.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SpotFillParams {
  /** Unique trade ID for this specific fill (caller generates with crypto.randomUUID()) */
  tradeId: string;
  /** ID of the incoming order (the new order, not the counter-order) */
  newOrderId: string;
  /** The counter-order being consumed */
  matchOrder: {
    id: string;
    walletAddress: string;
    networkType?: string | null;
  };
  pair: string; // e.g. "BSV/USDT"
  fillQty: string | number; // base asset filled in this fill
  fillPrice: string | number; // price for this fill
  buyerAddress: string;
  sellerAddress: string;
  buyerNetwork: string; // "evm" | "bsv"
  sellerNetwork: string;
  /** EVM chainId for buyer (undefined/null → same-chain or non-EVM) */
  buyerChainId?: number | null;
  /** EVM chainId for seller (undefined/null → same-chain or non-EVM) */
  sellerChainId?: number | null;
  /** True if the counter-order belongs to the liquidity bot */
  isBot: boolean;
  /** Taker fee fraction for this market (e.g. 0.001 = 0.1%). Falls back to 0.1% if omitted. */
  feePct?: number;
  log: Logger;
}

export interface SpotFillResult {
  txid: string;
  wasRealBroadcast: boolean;
  settlementType: string;
  isCrossChain: boolean;
  htlcAddress?: string;
  htlcSecretHash?: string;
  htlcLocktimeBlocks?: number;
  opReturnPayload?: string;
}

// ── Core settlement function ──────────────────────────────────────────────────

/**
 * Execute a single spot fill: build settlement, broadcast to BSV, settle ledger.
 *
 * This function is deliberately free of HTTP concerns (no `req`, no `res`).
 * It can be called from any context — orders route, stop-order engine, etc.
 */
export async function settleSpotFill(
  params: SpotFillParams,
): Promise<SpotFillResult> {
  const {
    tradeId,
    newOrderId,
    matchOrder,
    pair,
    fillQty,
    fillPrice,
    buyerAddress,
    sellerAddress,
    buyerNetwork,
    sellerNetwork,
    buyerChainId,
    sellerChainId,
    isBot,
    feePct,
    log,
  } = params;

  const LEDGER_DECIMALS = 18;
  const fillQtyRaw = parseUnits(String(fillQty), LEDGER_DECIMALS);
  const fillPriceRaw = parseUnits(String(fillPrice), LEDGER_DECIMALS);
  const fillValueRaw = mulPriceQty({
    priceRaw: fillPriceRaw,
    priceDecimals: LEDGER_DECIMALS,
    quantityRaw: fillQtyRaw,
    quantityDecimals: LEDGER_DECIMALS,
    outputDecimals: LEDGER_DECIMALS,
    rounding: "ceil",
  });
  const fillQtyStr = formatUnits(fillQtyRaw, LEDGER_DECIMALS);
  const fillPriceStr = formatUnits(fillPriceRaw, LEDGER_DECIMALS);
  const fillTotal = formatUnits(fillValueRaw, LEDGER_DECIMALS);
  const [baseAsset, quoteAsset = "USDT"] = pair.split("/");

  // ── 1. Cross-chain detection ─────────────────────────────────────────────
  // Bot orders are always same-chain (the bot only operates on the internal ledger).
  // EVM↔EVM cross-chain: both parties on EVM but on different chain IDs.
  const isEvmCrossChain =
    buyerNetwork === "evm" &&
    sellerNetwork === "evm" &&
    buyerChainId != null &&
    sellerChainId != null &&
    buyerChainId !== sellerChainId;
  const isCrossChain =
    (buyerNetwork !== sellerNetwork || isEvmCrossChain) && !isBot;

  // No BSV cross-chain contract currently binds both spend paths to the
  // recipient/sender signatures, and this fill has no user key material to
  // build those proofs. Refuse before settlement or ledger mutation.
  if (isCrossChain) {
    throw Object.assign(
      new Error(
        "Cross-chain settlement is disabled until both claim and refund paths are signature-bound and independently verifiable.",
      ),
      { code: "CROSS_CHAIN_HTLC_ERROR", pair, tradeId },
    );
  }

  // ── 3. Build OP_RETURN settlement payload ────────────────────────────────
  // Determine which ID is the buy order vs sell order.
  // The new/incoming order (newOrderId) is the buyer when the match counter-order is on the sell side.
  const newOrderIsBuy = matchOrder.walletAddress === sellerAddress;
  const fallback = buildSettlement({
    tradeId,
    pair,
    buyOrderId: newOrderIsBuy ? newOrderId : matchOrder.id,
    sellOrderId: newOrderIsBuy ? matchOrder.id : newOrderId,
    buyerAddress,
    sellerAddress,
    buyerNetwork,
    sellerNetwork,
    amount: fillQtyStr,
    price: fillPriceStr,
    total: fillTotal,
    timestamp: Date.now(),
  });

  // ── 4. Settle ledger balances FIRST (atomic, source of truth) ───────────
  // Run for every fill — bot fills too.  The ledger must be committed before
  // any on-chain broadcast so the two cannot diverge (broadcast is best-effort;
  // ledger is authoritative). If ledger settlement fails we do NOT broadcast.
  try {
    await settleTrade({
      buyerAddress,
      sellerAddress,
      baseAsset: baseAsset!,
      quoteAsset: quoteAsset!,
      amount: fillQtyStr,
      price: fillPriceStr,
      feePct,
      isBotSeller: sellerAddress === BOT_ADDRESS,
      isBotBuyer: buyerAddress === BOT_ADDRESS,
    });
  } catch (err) {
    // Ledger settlement is the source of truth for balances.
    // A failure here means the fill cannot be credited — propagate so the
    // caller can roll back order state and avoid phantom balances.
    log.error(
      { err, tradeId },
      "spotSettlement: ledger settlement failed — aborting fill (no broadcast)",
    );
    throw err;
  }

  // ── 5. Attempt real BSV broadcast (best-effort) ──────────────────────────
  // Only broadcast AFTER the ledger is committed.  If broadcast fails the
  // deterministic txid is used as the audit reference; the ledger is already
  // settled so user balances are correct regardless.
  let broadcastTxid = fallback.txid;
  let wasRealBroadcast = false;

  try {
    const wallet = await getOrCreateWallet();
    const balance = await fetchWalletBalance(wallet.address);
    if (balance.funded && balance.utxos.length > 0) {
      const best = balance.utxos.sort((a, b) => b.satoshis - a.satoshis)[0]!;

      const result = await broadcastSettlement({
        privKeyHex: wallet.privKeyHex,
        changeAddress: wallet.address,
        utxo: best,
        opReturnPayload: fallback.opReturnData,
      });
      if (result.broadcast) {
        broadcastTxid = result.txid;
        wasRealBroadcast = true;
      }
    }
  } catch (err) {
    log.warn(
      { err },
      "spotSettlement: BSV broadcast failed — using deterministic txid (ledger already settled)",
    );
  }

  // Mark unbroadcast (local-only) settlement txids so the UI doesn't link
  // them to WhatsOnChain (which would 404). Real broadcasts stay un-prefixed.
  if (!wasRealBroadcast && !broadcastTxid.startsWith("local:")) {
    broadcastTxid = `local:${broadcastTxid}`;
  }

  log.info(
    {
      txid: broadcastTxid,
      fillQty: fillQtyStr,
      fillPrice: fillPriceStr,
      isBot,
      realBroadcast: wasRealBroadcast,
      settlementType: fallback.settlementType,
      crossChain: isCrossChain,
    },
    wasRealBroadcast
      ? `spotSettlement: BROADCAST to mainnet ✓ (${fallback.settlementType})`
      : `spotSettlement: deterministic txid committed (${fallback.settlementType})`,
  );

  // ── 5b. CopyVault hook: mirror this trade into any vault led by buyer/seller ─
  // Fire-and-forget — copy bookkeeping must never fail the underlying fill.
  void copyVaultOnTradeSettled({
    traderAddress: buyerAddress,
    symbol: pair,
    side: "buy",
    price: fillPriceStr,
    quantity: fillQtyStr,
    orderId: newOrderId,
  }).catch((err) =>
    log.warn({ err }, "spotSettlement: copyVault hook (buy) failed"),
  );
  void copyVaultOnTradeSettled({
    traderAddress: sellerAddress,
    symbol: pair,
    side: "sell",
    price: fillPriceStr,
    quantity: fillQtyStr,
    orderId: matchOrder.id,
  }).catch((err) =>
    log.warn({ err }, "spotSettlement: copyVault hook (sell) failed"),
  );

  return {
    txid: broadcastTxid,
    wasRealBroadcast,
    settlementType: fallback.settlementType,
    isCrossChain,
    opReturnPayload: fallback.opReturnData,
  };
}
