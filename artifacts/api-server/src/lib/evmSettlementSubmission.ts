import { pool } from "@workspace/db";
import { decideNonceAllocation } from "./escrowRelayerGuard.mjs";

// Serialize nonce preparation through broadcast, not the confirmation wait.
let tail: Promise<unknown> = Promise.resolve();
const SETTLEMENT_LOCK_NAMESPACE = 74124;
const SETTLEMENT_LOCK_ID = 1;

export async function serializedSettlementSubmission<T>(submit: () => Promise<T>): Promise<T> {
  const before = tail;
  let release!: () => void;
  tail = new Promise<void>(resolve => { release = resolve; });
  await before;
  let connection: any;
  let locked = false;
  try {
    connection = await pool.connect();
    const result = await connection.query(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [SETTLEMENT_LOCK_NAMESPACE, SETTLEMENT_LOCK_ID],
    );
    locked = Boolean((result.rows[0] as { locked?: boolean } | undefined)?.locked);
    if (!locked) {
      throw new Error("Another API instance is submitting an orderbook settlement. Retry after reconciliation.");
    }
    return await submit();
  }
  finally {
    if (connection && locked) {
      await connection.query(
        "SELECT pg_advisory_unlock($1, $2)",
        [SETTLEMENT_LOCK_NAMESPACE, SETTLEMENT_LOCK_ID],
      ).catch(() => undefined);
    }
    connection?.release();
    release();
  }
}

// ER-04 durable nonce journal. A signed settlement is recorded (hash +
// nonce, never the raw transaction or key) before broadcast. An unknown
// submission outcome blocks new nonce allocation for that relayer until
// chain state proves the nonce was consumed or the hash is known on-chain.
// Withheld (signed, deliberately not broadcast after a policy/proof abort)
// blocks until operator reconciliation, so its nonce is never silently
// reused under a retained orders.txid proof.
let journalReady: Promise<void> | null = null;
export function ensureSettlementSubmissionJournal(): Promise<void> {
  journalReady ??= pool.query(`
    CREATE TABLE IF NOT EXISTS evm_settlement_submissions (
      settlement_id text PRIMARY KEY,
      tx_hash text NOT NULL UNIQUE,
      relayer_address text NOT NULL,
      nonce bigint NOT NULL,
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`).then(() => pool.query(
      `CREATE INDEX IF NOT EXISTS evm_settlement_submissions_relayer_status_idx
       ON evm_settlement_submissions (lower(relayer_address), status)`,
    )).then(() => undefined).catch((error) => { journalReady = null; throw error; });
  return journalReady;
}

export async function recordSignedSettlement(p: {
  settlementId: string; txHash: string; relayerAddress: string; nonce: number;
}): Promise<void> {
  await ensureSettlementSubmissionJournal();
  const { rows } = await pool.query(
    `INSERT INTO evm_settlement_submissions (settlement_id, tx_hash, relayer_address, nonce, status)
     VALUES ($1, lower($2), lower($3), $4, 'signed_unknown')
     ON CONFLICT (settlement_id) DO NOTHING RETURNING settlement_id`,
    [p.settlementId.toLowerCase(), p.txHash, p.relayerAddress, p.nonce],
  );
  if (rows.length === 0) {
    throw new Error("Settlement submission already journalled; refusing duplicate broadcast.");
  }
}

export async function markSettlementSubmission(
  settlementId: string, status: "submitted" | "withheld" | "confirmed" | "reverted" | "superseded",
): Promise<void> {
  await ensureSettlementSubmissionJournal();
  await pool.query(
    "UPDATE evm_settlement_submissions SET status=$2, updated_at=now() WHERE settlement_id=$1",
    [settlementId.toLowerCase(), status],
  );
}

export type SettlementTxFinality =
  "confirmed" | "reverted" | "confirming" | "mempool" | "not_found" | "unknown";

/**
 * Fail closed before allocating a nonce while an earlier outcome is
 * unknown. ER-R03: EVERY unresolved row is examined (no LIMIT — a
 * withheld row beyond the first page must still block), and a row is
 * cleared only on terminal finality of its own hash (receipt at
 * depth), never because the hash is merely known in the mempool or
 * the pending nonce advanced past it.
 */
export async function assertRelayerNonceClear(p: {
  relayerAddress: string;
  chainPendingNonce: () => Promise<number>;
  txFinality: (txHash: string) => Promise<SettlementTxFinality>;
}): Promise<void> {
  await ensureSettlementSubmissionJournal();
  const { rows } = await pool.query(
    `SELECT nonce, status, tx_hash FROM evm_settlement_submissions
     WHERE lower(relayer_address)=lower($1)
       AND status IN ('signed_unknown','submitted','withheld')
     ORDER BY nonce ASC`,
    [p.relayerAddress],
  );
  if (rows.length === 0) return;
  const checked: Array<{ nonce: number; status: string; txState: SettlementTxFinality }> = [];
  // Bounded parallelism; decision itself is strictly nonce-ordered.
  for (let i = 0; i < rows.length; i += 10) {
    checked.push(...await Promise.all(rows.slice(i, i + 10).map(async row => ({
      nonce: Number(row.nonce), status: String(row.status),
      txState: await p.txFinality(String(row.tx_hash)).catch((): SettlementTxFinality => "unknown"),
    }))));
  }
  const decision = decideNonceAllocation({
    rows: checked, chainPendingNonce: await p.chainPendingNonce(),
  });
  for (const nonce of decision.clear) {
    await pool.query(
      `UPDATE evm_settlement_submissions SET status=$3, updated_at=now()
       WHERE lower(relayer_address)=lower($1) AND nonce=$2
         AND status IN ('signed_unknown','submitted','withheld')`,
      [p.relayerAddress, nonce, decision.clearStates[nonce] ?? "confirmed"],
    );
  }
  if (!decision.allowed) throw new Error(decision.reason ?? "Relayer nonce outcome unknown.");
}
