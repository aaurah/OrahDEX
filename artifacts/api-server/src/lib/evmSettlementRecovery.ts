import { pool } from "@workspace/db";
import { decodeEventLog, decodeFunctionData, type Hex } from "viem";
import {
  ORDERBOOK_ESCROW_ABI, getDeployedOrderbookEscrowConfig, getDeploymentBlock, publicClient,
} from "./evmOrderbookEscrow.js";
import {
  planRecoveredOrderUpdate, reconstructCumulativeExecutedNotional,
} from "./escrowRelayerGuard.mjs";
import { readRetryOrder, retryFunding, validateRetryOrder } from "./evmOrderRetry.js";
import { formatUnits, parseUnits } from "./money.js";

// A live request owns its proof until it finishes. A restarted process has no
// owners and may reconcile receipts, but can never broadcast a transaction.
const owners = new Map<string, symbol>();
const hashPattern = /^0x[a-f0-9]{64}$/i;

export function ownSettlementOrders(ids: string[]) {
  const token = Symbol();
  for (const id of ids) {
    if (owners.has(id)) throw new Error("An Ethereum settlement is already being processed.");
  }
  for (const id of ids) owners.set(id, token);
  return () => { for (const id of ids) if (owners.get(id) === token) owners.delete(id); };
}

/** Commit a known, locally signed transaction hash BEFORE it can be broadcast. */
export async function retainSettlementProof(incomingId: string, counterId: string, txHash: Hex) {
  if (!hashPattern.test(txHash) || incomingId === counterId) throw new Error("Invalid settlement proof.");
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SET LOCAL lock_timeout = '3s'");
    const { rows } = await connection.query(
      "SELECT id,status,funding_ref,matched_order_id FROM orders WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
      [[incomingId, counterId]],
    );
    if (rows.length !== 2 || rows.some(row => row.status !== "pending" ||
        !String(row.funding_ref).startsWith("evm-order:1:")) ||
        rows.find(row => row.id === counterId)?.matched_order_id !== incomingId) {
      throw new Error("Settlement claims changed before submission. No transaction was sent.");
    }
    await connection.query(
      `UPDATE orders SET status='processing',txid=$1,
         matched_order_id=CASE WHEN id=$2 THEN $3 ELSE $2 END,updated_at=NOW()
       WHERE id=ANY($4::text[])`,
      [txHash, incomingId, counterId, [incomingId, counterId]],
    );
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { connection.release(); }
}

/** Receipt-only recovery. Missing, ambiguous and unconfirmed proofs stay held. */
export interface SettlementReconciliationOptions {
  /** Discover a wallet-submitted proof; never submit or release an in-flight claim. */
  discover?: boolean;
  orderId?: string;
  walletAddress?: string;
  onReconciled?: (symbol: string) => void;
}


/**
 * ER-R01: reconstruct cumulative executed notional from ALL verified
 * OrderSettled events for one escrow order key, deployment..confirmed.
 * Bounded scan; any gap, RPC failure or base-sum mismatch returns null
 * (unknown — cap admission fails closed), never a partial sum.
 */
async function reconstructOrderTotalRaw(
  client: ReturnType<typeof publicClient>,
  escrowAddress: Hex, orderKey: Hex, side: string,
  cumulativeFilledRaw: bigint, confirmedBlock: bigint,
): Promise<bigint | null> {
  try {
    const deployment = getDeploymentBlock();
    if (deployment == null || confirmedBlock < deployment) return null;
    if (confirmedBlock - deployment > 50_000n) return null;
    const settledEvent = ORDERBOOK_ESCROW_ABI.find(
      entry => entry.type === "event" && entry.name === "OrderSettled",
    )!;
    const events: Array<{ settlementId: string; baseAmountRaw: bigint; grossQuoteAmountRaw: bigint; verified: boolean }> = [];
    for (let from = deployment; from <= confirmedBlock;) {
      const to = from + 999n > confirmedBlock ? confirmedBlock : from + 999n;
      const logs = await client.getLogs({
        address: escrowAddress, event: settledEvent,
        args: side === "buy" ? { buyOrderId: orderKey } : { sellOrderId: orderKey },
        fromBlock: from, toBlock: to,
      });
      for (const log of logs) {
        if (log.removed || log.address.toLowerCase() !== escrowAddress.toLowerCase() ||
            !log.args.settlementId || log.args.baseAmount == null || log.args.grossQuoteAmount == null) {
          return null;
        }
        events.push({
          settlementId: log.args.settlementId,
          baseAmountRaw: log.args.baseAmount,
          grossQuoteAmountRaw: log.args.grossQuoteAmount,
          verified: true,
        });
      }
      from = to + 1n;
    }
    const result = reconstructCumulativeExecutedNotional({ cumulativeFilledRaw, events });
    return result.known ? result.totalRaw : null;
  } catch {
    return null;
  }
}

export async function reconcileSettlementProof(
  txHash: Hex,
  options: SettlementReconciliationOptions = {},
): Promise<boolean> {
  if (!hashPattern.test(txHash)) throw new Error("Invalid settlement transaction hash.");
  const config = await getDeployedOrderbookEscrowConfig();
  if (!config.available) return false;
  const client = publicClient();
  if (await client.getChainId() !== 1) throw new Error("Unexpected settlement chain.");
  const receipt = await client.getTransactionReceipt({ hash: txHash });
  const latest = await client.getBlockNumber();
  if (latest < receipt.blockNumber + 2n) return false;
  const transaction = await client.getTransaction({ hash: txHash });
  if (transaction.to?.toLowerCase() !== config.address.toLowerCase()) throw new Error("Unexpected settlement destination.");

  const events = receipt.logs.filter(log => log.address.toLowerCase() === config.address.toLowerCase())
    .flatMap(log => {
      try { return [decodeEventLog({ abi: ORDERBOOK_ESCROW_ABI, eventName: "OrderSettled", data: log.data, topics: log.topics }).args]; }
      catch { return []; }
    });
  if (receipt.status === "success" && events.length !== 1) throw new Error("Missing unique confirmed settlement event.");
  const event = events[0];
  if (receipt.status === "success" && (!event || event.baseAmount <= 0n ||
      event.grossQuoteAmount <= 0n || event.feeAmount > event.grossQuoteAmount ||
      event.buyOrderId.toLowerCase() === event.sellOrderId.toLowerCase())) {
    throw new Error("Invalid confirmed settlement amounts.");
  }
  let buyKey: Hex, sellKey: Hex;
  if (event) {
    buyKey = event.buyOrderId; sellKey = event.sellOrderId;
  } else {
    const decoded = decodeFunctionData({ abi: ORDERBOOK_ESCROW_ABI, data: transaction.input });
    if (decoded.functionName !== "settle") throw new Error("Unexpected reverted transaction.");
    buyKey = decoded.args[1]; sellKey = decoded.args[2];
  }
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const connection = await pool.connect();
  let reconciledSymbol: string | undefined;
  try {
    await connection.query("BEGIN");
    await connection.query("SET LOCAL lock_timeout = '2s'");
    await connection.query("SET LOCAL idle_in_transaction_session_timeout = '20s'");
    const { rows } = await connection.query(
      `SELECT * FROM orders WHERE lower(funding_ref) LIKE $1 OR lower(funding_ref) LIKE $2
       ORDER BY id LIMIT 3 FOR UPDATE`,
      [`evm-order:1:${config.address.toLowerCase()}:${buyKey.toLowerCase()}:%`,
       `evm-order:1:${config.address.toLowerCase()}:${sellKey.toLowerCase()}:%`],
    );
    const pendingStatuses = ["processing", "settlement_pending"];
    const retainedProof = rows.some(row =>
      pendingStatuses.includes(row.status) && row.txid?.toLowerCase() === txHash.toLowerCase());
    if (rows.length !== 2 || rows.some(row => owners.has(row.id)) ||
        (!retainedProof && !(options.discover && receipt.status === "success"))) {
      await connection.query("ROLLBACK");
      return false;
    }
    if (options.orderId && !rows.some(row => row.id === options.orderId &&
        row.wallet_address.toLowerCase() === options.walletAddress?.toLowerCase())) {
      throw new Error("Settlement does not belong to this wallet's order.");
    }
    if (rows.some(row => row.status === "recovery_quarantined")) {
      throw new Error("Quarantined order requires signed activation, not settlement sync.");
    }
    if (rows.some(row => !["processing", "settlement_pending", "open", "filled", "cancelled"].includes(row.status) ||
        (pendingStatuses.includes(row.status) && (row.txid?.toLowerCase() !== txHash.toLowerCase() ||
          row.matched_order_id !== rows.find(other => other.id !== row.id)!.id))) ||
        rows[0].symbol !== rows[1].symbol || rows[0].side === rows[1].side) {
      throw new Error("Settlement proof does not own both matching orders.");
    }
    const confirmedBlock = (await client.getBlockNumber()) - 2n;
    if (confirmedBlock < receipt.blockNumber) throw new Error("Confirmed state is behind the receipt.");
    const states = await Promise.all(rows.map(async row => {
      const funding = retryFunding(row.funding_ref);
      if (funding.address.toLowerCase() !== config.address.toLowerCase()) throw new Error("Unexpected escrow address.");
      const state = await readRetryOrder(config.address, funding.key, confirmedBlock);
      if (funding.key.toLowerCase() !== (row.side === "buy" ? buyKey : sellKey).toLowerCase()) {
        throw new Error("Transaction does not reference this escrow order.");
      }
      validateRetryOrder({
        id: row.id, symbol: row.symbol, walletAddress: row.wallet_address,
        side: row.side, fundingRef: row.funding_ref, chainId: row.chain_id,
      }, state);
      if (state.remaining > state.original || state.original - state.remaining < parseUnits(String(row.filled_quantity), 18)) {
        throw new Error("Confirmed state would decrease a recorded fill.");
      }
      if (!state.active && state.remaining > 0n && row.status !== "cancelled") {
        throw new Error("Inactive escrow requires verified cancellation recovery; settlement proof retained.");
      }
      if (receipt.status === "success") {
        const key = row.side === "buy" ? event!.buyOrderId : event!.sellOrderId;
        const maker = row.side === "buy" ? event!.buyer : event!.seller;
        if (funding.key.toLowerCase() !== key.toLowerCase() ||
            state.maker.toLowerCase() !== maker.toLowerCase() ||
            state.original - state.remaining < event!.baseAmount) {
          throw new Error("Receipt does not match the funded orders.");
        }
        const paidQuoteX18 = event!.grossQuoteAmount * 10n ** 18n;
        const limitQuoteX18 = event!.baseAmount * state.price;
        if ((row.side === "buy" && paidQuoteX18 > limitQuoteX18) ||
            (row.side === "sell" && paidQuoteX18 < limitQuoteX18)) {
          throw new Error("Settlement price violates a funded order's limit.");
        }
      }
      return state;
    }));
    for (const [index, row] of rows.entries()) {
      // Another confirmed fill may already have advanced the counter-order.
      // Recover our own proof without replacing that newer transaction/link.
      const ownProof = row.txid?.toLowerCase() === txHash.toLowerCase();
      if (!ownProof && !options.discover) continue;
      const state = states[index]!;
      const previousFilledRaw = parseUnits(String(row.filled_quantity ?? "0"), 18);
      const previousTotalRaw = row.total == null
        ? null : parseUnits(String(row.total), 18);
      // ER-R02 shared plan: quarantine/in-flight/cancelled/inactive and
      // replay preservation are decided identically for every caller.
      const plan = planRecoveredOrderUpdate({
        row: { status: row.status, txid: row.txid, matchedOrderId: row.matched_order_id },
        txHash, counterOrderId: rows.find(other => other.id !== row.id)!.id,
        originalRaw: state.original, remainingRaw: state.remaining, active: state.active,
        previousFilledRaw, previousTotalRaw,
        eventBaseRaw: event?.baseAmount ?? 0n,
        eventGrossRaw: event?.grossQuoteAmount ?? 0n,
        receiptSuccess: receipt.status === "success",
      });
      if (plan.action === "reject") {
        throw new Error(plan.reason ?? "Settlement proof is not reconcilable.");
      }
      if (plan.action === "preserve") continue;
      // ER-R01: exact total from the plan, else reconstruct from all
      // verified events for this order key, else NULL (unknown).
      let totalRaw = plan.totalRaw ?? null;
      if (totalRaw === null && receipt.status === "success" && event) {
        const key = row.side === "buy" ? event.buyOrderId : event.sellOrderId;
        totalRaw = await reconstructOrderTotalRaw(
          client, config.address, key, row.side,
          state.original - state.remaining, confirmedBlock,
        );
      }
      await connection.query(
        `UPDATE orders SET quantity=$1,filled_quantity=$2,remaining_quantity=$3,status=$4,
           total=$7,txid=COALESCE(txid,$6),updated_at=NOW() WHERE id=$5`,
        [formatUnits(state.original, 18), formatUnits(state.original - state.remaining, 18),
         formatUnits(state.remaining, 18), plan.status, row.id, txHash,
         totalRaw === null ? null : formatUnits(totalRaw, 18)],
      );
    }
    if (receipt.status === "success") {
      await connection.query(
        `INSERT INTO trades(id,symbol,side,price,quantity,total,fee,fee_asset,wallet_address,txid,timestamp)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10
         WHERE NOT EXISTS (SELECT 1 FROM trades WHERE lower(txid)=lower($9))
         ON CONFLICT(id) DO NOTHING`,
        [`evm-settlement:${event!.settlementId.toLowerCase()}`, rows[0].symbol, rows[0].side,
         formatUnits(event!.grossQuoteAmount * 10n ** 18n / event!.baseAmount, 18),
         formatUnits(event!.baseAmount, 18), formatUnits(event!.grossQuoteAmount, 18),
         formatUnits(event!.feeAmount, 18), rows[0].symbol.split("/")[1], txHash,
         new Date(Number(block.timestamp) * 1000)],
      );
    }
    await connection.query("COMMIT");
    reconciledSymbol = rows[0].symbol;
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { connection.release(); }
  options.onReconciled?.(reconciledSymbol!);
  return true;
}

let running = false;
let cursor: { updatedAt: Date; id: string } | null = null;
export async function recoverPendingSettlements(
  log: { warn: (...args: any[]) => void },
  onReconciled?: (symbol: string) => void,
  discover?: () => Promise<void>,
) {
  if (running) return;
  running = true;
  try {
    const { rows } = await pool.query(
      `SELECT id,txid,updated_at FROM orders WHERE status IN ('processing','settlement_pending') AND funding_ref LIKE 'evm-order:1:%'
       AND txid ~ '^0x[0-9a-fA-F]{64}$' AND updated_at < NOW()-INTERVAL '30 seconds'
       AND ($1::timestamp IS NULL OR (updated_at,id)>($1::timestamp,$2::text))
       ORDER BY updated_at,id LIMIT 10`, [cursor?.updatedAt ?? null, cursor?.id ?? ""],
    );
    // A permanently missing receipt must not starve later recoverable proofs.
    const last = rows.at(-1);
    cursor = last ? { updatedAt: last.updated_at, id: last.id } : null;
    const seen = new Set<string>();
    for (const row of rows) {
      if (owners.has(row.id) || seen.has(row.txid.toLowerCase())) continue;
      seen.add(row.txid.toLowerCase());
      try { await reconcileSettlementProof(row.txid, { onReconciled }); }
      catch (error: any) {
        log.warn({ orderId: row.id, txHash: row.txid, reason: String(error?.shortMessage ?? error?.message).slice(0, 250) },
          "Ethereum settlement proof retained; reconciliation will retry without sending a transaction");
      }
    }
    await discover?.();
  } finally { running = false; }
}

export function startSettlementRecovery(
  log: { warn: (...args: any[]) => void },
  onReconciled?: (symbol: string) => void,
  discover?: () => Promise<void>,
) {
  const tick = () => void recoverPendingSettlements(log, onReconciled, discover).catch(error =>
    log.warn({ reason: String(error?.message).slice(0, 250) }, "Ethereum receipt recovery unavailable"));
  const timer = setInterval(tick, 15_000);
  timer.unref();
  const initial = setTimeout(tick, 5_000);
  initial.unref();
  return () => { clearInterval(timer); clearTimeout(initial); };
}
