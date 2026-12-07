import { pool } from "@workspace/db";
import { type Hex } from "viem";
import {
  ORDERBOOK_ESCROW_ABI, getDeployedOrderbookEscrowConfig, getDeploymentBlock, publicClient,
} from "./evmOrderbookEscrow.js";
import { reconcileSettlementProof } from "./evmSettlementRecovery.js";

const settledEvent = ORDERBOOK_ESCROW_ABI.find(
  (entry) => entry.type === "event" && entry.name === "OrderSettled",
)!;
const WINDOW = 1_000n;
const RECEIPT_BUDGET = 5;
let running = false;

/**
 * Discover lost wallet callbacks, not new orders. Only existing, unambiguous
 * local order pairs are eligible. A public log alone never creates a fill:
 * reconciliation verifies its confirmed receipt, assets, makers and state.
 */
export async function discoverConfirmedSettlements(onReconciled?: (symbol: string) => void) {
  // Historical data repair needs separate operational approval, even if a
  // future release contains this code. Never enable it merely by publishing.
  if (process.env.EVM_ORDERBOOK_SETTLEMENT_DISCOVERY_ENABLED !== "true") return;
  if (running) return;
  running = true;
  try {
    const config = await getDeployedOrderbookEscrowConfig();
    const deployment = getDeploymentBlock();
    if (!config.available || deployment == null) return;
    const client = publicClient();
    if (await client.getChainId() !== 1) throw new Error("Unexpected settlement discovery chain.");
    const head = await client.getBlockNumber();
    if (head < 2n || head - 2n < deployment) return;
    const confirmed = head - 2n;
    const key = `evm-settlement-scan:1:${config.address.toLowerCase()}`;
    const saved = await pool.query("SELECT value FROM platform_settings WHERE key=$1", [key]);
    const raw = saved.rows[0]?.value;
    const start = raw != null && /^\d+$/.test(raw) ? BigInt(raw) : deployment;
    const next = start < deployment ? deployment : start;
    const recent = confirmed - deployment >= WINDOW ? confirmed - WINDOW + 1n : deployment;
    let budget = RECEIPT_BUDGET;
    const seen = new Set<string>();

    const scan = async (fromBlock: bigint, toBlock: bigint): Promise<boolean> => {
      let complete = true;
      const logs = await client.getLogs({
        address: config.address, event: settledEvent, fromBlock, toBlock,
      });
      for (const log of logs) {
        if (log.removed || !log.transactionHash || log.blockNumber == null ||
            log.blockNumber < fromBlock || log.blockNumber > toBlock ||
            log.address.toLowerCase() !== config.address.toLowerCase() ||
            !log.args.buyOrderId || !log.args.sellOrderId) continue;
        const hash = log.transactionHash.toLowerCase() as Hex;
        if (seen.has(hash)) continue;
        seen.add(hash);
        const recorded = await pool.query("SELECT id FROM trades WHERE lower(txid)=$1 LIMIT 1", [hash]);
        if (recorded.rows.length) continue;
        const known = await pool.query(
          `SELECT id FROM orders WHERE lower(funding_ref) LIKE $1 OR lower(funding_ref) LIKE $2 LIMIT 3`,
          [`evm-order:1:${config.address.toLowerCase()}:${log.args.buyOrderId.toLowerCase()}:%`,
           `evm-order:1:${config.address.toLowerCase()}:${log.args.sellOrderId.toLowerCase()}:%`],
        );
        // Missing/duplicate local orders need wallet recovery first. Do not
        // import strangers' orders or prevent other customers' recovery.
        if (known.rows.length !== 2) continue;
        if (budget-- <= 0) { complete = false; continue; }
        if (!await reconcileSettlementProof(hash, { discover: true, onReconciled })) complete = false;
      }
      return complete;
    };

    // Recent fills recover promptly even while older history is backfilled.
    // Retry recent busy proofs every pass, independently of the durable cursor.
    await scan(recent, confirmed);
    if (next <= confirmed) {
      const end = next + WINDOW - 1n < confirmed ? next + WINDOW - 1n : confirmed;
      // Do not treat hashes seen but held in the recent scan as completed.
      seen.clear();
      if (await scan(next, end)) {
        await pool.query(
          `INSERT INTO platform_settings(key,value,updated_at) VALUES($1,$2,NOW())
           ON CONFLICT(key) DO UPDATE SET
           value=GREATEST(platform_settings.value::numeric,EXCLUDED.value::numeric)::text,updated_at=NOW()`,
          [key, (end + 1n).toString()],
        );
      }
    }
  } finally { running = false; }
}
