import { pool } from "@workspace/db";
import { BOT_ADDRESS } from "./liquidityBot.js";

const evmHash = /^0x[0-9a-f]{64}$/i;
const bsvHash = /^[0-9a-f]{64}$/i;
const chains: Record<number, { name: string; explorer: string }> = {
  1: { name: "Ethereum", explorer: "https://etherscan.io/tx/" },
  11155111: { name: "Ethereum Sepolia", explorer: "https://sepolia.etherscan.io/tx/" },
  56: { name: "BNB Smart Chain", explorer: "https://bscscan.com/tx/" },
  137: { name: "Polygon", explorer: "https://polygonscan.com/tx/" },
  42161: { name: "Arbitrum One", explorer: "https://arbiscan.io/tx/" },
  8453: { name: "Base", explorer: "https://basescan.org/tx/" },
  10: { name: "Optimism", explorer: "https://optimistic.etherscan.io/tx/" },
  43114: { name: "Avalanche C-Chain", explorer: "https://snowtrace.io/tx/" },
};

/** Resolve all displayed EVM hashes in one bounded-result query, not one query per event. */
export async function fetchActivityChainIds(txids: Array<string | null>): Promise<Map<string, number | null>> {
  const hashes = [...new Set(txids.filter((id): id is string => Boolean(id && evmHash.test(id)))
    .map(id => id.toLowerCase()))];
  if (!hashes.length) return new Map();
  const { rows } = await pool.query<{ txid: string; chain_min: string; chain_max: string }>(
    `SELECT lower(o.txid) AS txid, MIN(e.chain_id) AS chain_min, MAX(e.chain_id) AS chain_max
       FROM orders o
       CROSS JOIN LATERAL (VALUES
         (CASE WHEN o.chain_id > 0 THEN o.chain_id::text END),
         (CASE WHEN o.funding_ref ~ '^evm-order:[0-9]+:' THEN split_part(o.funding_ref, ':', 2) END)
       ) e(chain_id)
      WHERE lower(o.txid) = ANY($1::text[])
        AND o.wallet_address IS DISTINCT FROM $2
        AND NOT o.is_bot AND NOT o.is_synthetic
        AND e.chain_id ~ '^[1-9][0-9]{0,15}$'
      GROUP BY lower(o.txid)`,
    [hashes, BOT_ADDRESS],
  );
  return new Map(rows.map(row => {
    const chainId = Number(row.chain_min);
    return [row.txid.toLowerCase(), row.chain_min === row.chain_max &&
      Number.isSafeInteger(chainId) && chainId > 0 ? chainId : null];
  }));
}

/** A legacy bare hash is a BSV reference only with explicit BSV context or an indexed BSV record. */
export async function fetchActivityBsvIds(txids: Array<string | null>): Promise<Set<string>> {
  const hashes = [...new Set(txids.filter((id): id is string => Boolean(id && bsvHash.test(id)))
    .map(id => id.toLowerCase()))];
  if (!hashes.length) return new Set();
  const { rows } = await pool.query<{ txid: string }>(
    "SELECT txid FROM overlay_records WHERE txid = ANY($1::text[])", [hashes],
  );
  return new Set(rows.map(row => row.txid.toLowerCase()));
}

export function activityTransaction(
  row: { txid: string | null; network: string | null },
  evidence: Map<string, number | null>,
  bsvEvidence: Set<string> = new Set(),
) {
  const hash = row.txid?.toLowerCase() ?? "";
  if (evmHash.test(hash)) {
    const chainId = evidence.get(hash) ?? null;
    const chain = chainId === null ? undefined : chains[chainId];
    const transactionUrl = chain ? `${chain.explorer}${hash}` : null;
    return {
      network: chain?.name ?? (chainId ? `EVM chain ${chainId}` : "EVM network not recorded"),
      txid: hash, chainId, transactionUrl, onChain: Boolean(transactionUrl),
    };
  }
  const isBsv = bsvHash.test(hash) && (row.network?.toLowerCase() === "bsv" || bsvEvidence.has(hash));
  return {
    network: isBsv ? "BSV" : row.network, txid: bsvHash.test(hash) ? hash : null,
    chainId: null, transactionUrl: null, onChain: Boolean(isBsv),
  };
}
