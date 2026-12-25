import { Router, type IRouter } from "express";
import { db, pool } from "@workspace/db";
import { ordersTable } from "@workspace/db/schema";
import { and, eq, ne, asc, sql } from "drizzle-orm";
import { decodeEventLog, type Hex } from "viem";
import {
  prepareRetry, readRetryOrder, retryConfig, retryFunding, retryPreparationContext, validateRetryOrder,
} from "../lib/evmOrderRetry.js";
import { ORDERBOOK_ESCROW_ABI, publicClient } from "../lib/evmOrderbookEscrow.js";
import { formatUnits, parseUnits } from "../lib/money.js";
import { invalidateMarketOrderCaches } from "./markets.js";
import { orderExposureLock } from "../lib/orderExposureLock.js";

const router: IRouter = Router();
const addressPattern = /^0x[a-f\d]{40}$/i;
const hashPattern = /^0x[a-f\d]{64}$/i;
const acquireConnection = () => pool.connect();

router.post("/orders/:id/retry-prepare", async (req, res) => {
  const walletAddress = String(req.body.walletAddress ?? "");
  if (!addressPattern.test(walletAddress)) {
    res.status(400).json({ error: "Connect the order's Ethereum wallet first." }); return;
  }
  try {
    const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, String(req.params.id))).limit(1);
    if (!order || order.walletAddress.toLowerCase() !== walletAddress.toLowerCase()) {
      res.status(404).json({ error: "Order not found for this wallet." }); return;
    }
    if (order.status !== "open" || order.isBot || order.isSynthetic) {
      res.status(409).json({ error: "Only an open, wallet-funded order can be retried." }); return;
    }
    if (!order.price) {
      res.status(409).json({ error: "Retry requires the existing order's verified limit price." }); return;
    }
    retryFunding(order.fundingRef);
    // Deliberately bounded. Synthetic depth and other chains cannot participate.
    const candidates = await db.select().from(ordersTable).where(and(
      eq(ordersTable.symbol, order.symbol), eq(ordersTable.status, "open"),
      eq(ordersTable.side, order.side === "buy" ? "sell" : "buy"),
      eq(ordersTable.chainId, 1), eq(ordersTable.isBot, false), eq(ordersTable.isSynthetic, false),
      ne(ordersTable.id, order.id),
      sql`lower(${ordersTable.walletAddress}) <> lower(${walletAddress})`,
      sql`${ordersTable.fundingRef} LIKE 'evm-order:1:%'`,
      order.side === "buy"
        ? sql`${ordersTable.price} <= ${order.price}`
        : sql`${ordersTable.price} >= ${order.price}`,
    )).orderBy(
      order.side === "buy" ? sql`${ordersTable.price} ASC` : sql`${ordersTable.price} DESC`,
      asc(ordersTable.createdAt),
    ).limit(5);
    let lastError = "No compatible wallet-funded counter-order is open.";
    const context = await retryPreparationContext();
    for (const counter of candidates) {
      try {
        const prepared = await prepareRetry(order, counter, walletAddress, context);
        res.setHeader("Cache-Control", "no-store");
        res.json(prepared); return;
      } catch (error: any) {
        lastError = String(error?.shortMessage ?? error?.message ?? "Settlement preparation failed.");
      }
    }
    res.status(409).json({ error: lastError, code: "NO_EXECUTABLE_MATCH" });
  } catch (error: any) {
    req.log.warn({ err: error?.shortMessage ?? error?.message }, "Could not prepare wallet settlement retry");
    res.status(409).json({ error: "Could not verify an executable match. No funds were moved." });
  }
});

// A confirmed public receipt is the authority, not the browser's amounts/status.
// This endpoint only records a transaction that already happened in the wallet.
router.post("/orders/:id/retry-sync", orderExposureLock, async (req, res) => {
  const walletAddress = String(req.body.walletAddress ?? "");
  const txHash = String(req.body.txHash ?? "");
  if (!addressPattern.test(walletAddress) || !hashPattern.test(txHash)) {
    res.status(400).json({ error: "A wallet address and public settlement transaction hash are required." }); return;
  }
  let connection: Awaited<ReturnType<typeof acquireConnection>> | undefined;
  try {
    const config = await retryConfig();
    const client = publicClient();
    const receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
    const latest = await client.getBlockNumber();
    if (receipt.status !== "success") {
      res.status(409).json({ error: "The settlement transaction reverted. No fill was recorded.", code: "SETTLEMENT_REVERTED" }); return;
    }
    if (latest - receipt.blockNumber + 1n < 3n) {
      res.status(409).json({ error: "Waiting for three Ethereum confirmations. Sync again; do not resend.", code: "CONFIRMATIONS_PENDING" }); return;
    }
    const events = receipt.logs.filter(log => log.address.toLowerCase() === config.address.toLowerCase())
      .flatMap(log => {
        try {
          const decoded = decodeEventLog({
            abi: ORDERBOOK_ESCROW_ABI, eventName: "OrderSettled", data: log.data, topics: log.topics,
          });
          return [decoded.args];
        } catch { return []; }
      });
    if (events.length !== 1) throw new Error("Expected one verified orderbook settlement event.");
    const event = events[0]!;
    const transaction = await client.getTransaction({ hash: txHash as Hex });
    const senderIsMaker = [event.buyer, event.seller]
      .some(owner => owner.toLowerCase() === transaction.from.toLowerCase());
    // E05: historical proof must survive relayer revocation. Authority is the
    // confirmed OrderSettled event from the configured escrow plus the exact
    // DB order/state checks below — not current relayer authorisation.
    if (transaction.to?.toLowerCase() !== config.address.toLowerCase()) {
      throw new Error("This proof must be a settlement sent to the configured escrow.");
    }
    if (![event.buyer, event.seller].some(owner => owner.toLowerCase() === walletAddress.toLowerCase())) {
      throw new Error("Settlement does not belong to the connected wallet.");
    }
    connection = await pool.connect();
    await connection.query("BEGIN");
    await connection.query("SET LOCAL lock_timeout = '3s'");
    const { rows: orders } = await connection.query(
      `SELECT * FROM orders WHERE lower(funding_ref) LIKE $1 OR lower(funding_ref) LIKE $2 ORDER BY id LIMIT 3 FOR UPDATE`,
      [`evm-order:1:${config.address.toLowerCase()}:${event.buyOrderId.toLowerCase()}:%`,
       `evm-order:1:${config.address.toLowerCase()}:${event.sellOrderId.toLowerCase()}:%`],
    );
    if (orders.length !== 2 || !orders.some(row =>
      row.id === String(req.params.id) && row.wallet_address.toLowerCase() === walletAddress.toLowerCase())) {
      throw new Error("Both settlement orders must be present and match this wallet's order.");
    }
    if (orders.some(row => row.status === "pending" || row.status === "processing")) {
      throw new Error("Another matcher is updating this order. Sync again shortly; do not resend.");
    }
    // Read confirmed state only after taking the row locks. Never add fill
    // amounts to stale counters, or undo a newer fill/cancellation on a retry.
    const confirmedBlock = (await client.getBlockNumber()) - 2n;
    if (confirmedBlock < receipt.blockNumber) {
      throw new Error("The Ethereum provider has not reached the confirmed settlement block. Sync again.");
    }
    for (const row of orders) {
      const funding = retryFunding(row.funding_ref);
      const state = await readRetryOrder(config.address, funding.key, confirmedBlock);
      validateRetryOrder({
        id: row.id, symbol: row.symbol, walletAddress: row.wallet_address, side: row.side,
        fundingRef: row.funding_ref, chainId: row.chain_id,
      }, state);
      if (state.remaining > state.original ||
          state.original - state.remaining < parseUnits(String(row.filled_quantity), 18) ||
          state.original - state.remaining < event.baseAmount) {
        throw new Error("Confirmed escrow state is behind an already-recorded fill. Sync again later.");
      }
      const isBuy = funding.key.toLowerCase() === event.buyOrderId.toLowerCase();
      if (state.maker.toLowerCase() !== (isBuy ? event.buyer : event.seller).toLowerCase()) {
        throw new Error("Settlement recipient does not match the escrow owner.");
      }
      const recoveredTotal = parseUnits(String(row.filled_quantity ?? "0"), 18) === 0n
        ? formatUnits(event.grossQuoteAmount, 18)
        : null;
      await connection.query(
        `UPDATE orders SET quantity=$1, filled_quantity=$2, remaining_quantity=$3,
           status=$4, txid=COALESCE(txid,$5), matched_order_id=$6, total=$7, updated_at=NOW() WHERE id=$8`,
        [formatUnits(state.original, 18), formatUnits(state.original - state.remaining, 18),
         formatUnits(state.remaining, 18), state.remaining === 0n ? "filled" : state.active ? "open" : "cancelled",
         txHash, orders.find(other => other.id !== row.id)!.id, recoveredTotal, row.id],
      );
    }
    const order = orders.find(row => row.id === String(req.params.id))!;
    const other = orders.find(row => row.id !== order.id)!;
    if (order.symbol !== other.symbol) throw new Error("Settlement symbols do not match.");
    const quote = order.symbol.split("/")[1];
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    await connection.query(
      `INSERT INTO trades (id,symbol,side,price,quantity,total,fee,fee_asset,wallet_address,txid,timestamp)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10
       WHERE NOT EXISTS (SELECT 1 FROM trades WHERE lower(txid)=lower($9))
       ON CONFLICT (id) DO NOTHING`,
      [`evm-retry:${event.settlementId.toLowerCase()}`, order.symbol, order.side,
       formatUnits(event.grossQuoteAmount * 10n ** 18n / event.baseAmount, 18),
       formatUnits(event.baseAmount, 18), formatUnits(event.grossQuoteAmount, 18),
       formatUnits(event.feeAmount, 18), quote, txHash, new Date(Number(block.timestamp) * 1000)],
    );
    await connection.query("COMMIT");
    invalidateMarketOrderCaches(order.symbol);
    res.json({ confirmed: true, txHash, symbol: order.symbol });
  } catch (error: any) {
    if (connection) await connection.query("ROLLBACK").catch(() => {});
    req.log.warn({ err: error?.shortMessage ?? error?.message }, "Wallet settlement proof not yet synchronized");
    res.status(409).json({
      error: String(error?.shortMessage ?? error?.message ?? "Settlement sync is pending. Keep the hash and sync again."),
      code: "SETTLEMENT_SYNC_PENDING",
    });
  } finally { connection?.release(); }
});

export default router;
