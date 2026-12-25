import { pool } from "@workspace/db";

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
