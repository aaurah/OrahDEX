import { processWithdrawal } from "./dist/lib/withdrawalProcessor.mjs";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const { rows } = await pool.query(`
  SELECT id, asset, amount::text AS amount, network, recipient, note, txid
  FROM withdrawal_requests 
  WHERE status = 'pending'
    AND wallet_address = '0x67C7f23eE49B6417661748F23F743C0B274039e2'
  ORDER BY created_at ASC
`);

console.log(`Found ${rows.length} pending withdrawals`);

for (const row of rows) {
  console.log(`\nProcessing ${row.id}: ${row.amount} ${row.asset} on ${row.network} to ${row.recipient}`);
  try {
    if (row.txid || /auto-processing failed|uncertain|reconcile/i.test(row.note ?? "")) {
      console.log(`Skipping ${row.id}: prior outcome needs on-chain reconciliation before retrying.`);
      continue;
    }
    if (typeof row.amount !== "string") {
      console.log(`Skipping ${row.id}: stored amount is not an exact decimal string.`);
      continue;
    }
    const claim = await pool.query(
      `UPDATE withdrawal_requests SET status = 'processing'
       WHERE id = $1 AND status = 'pending'
       RETURNING id`,
      [row.id],
    );
    if (claim.rowCount !== 1) {
      console.log(`Skipping ${row.id}: another process claimed or changed this request.`);
      continue;
    }
    const result = await processWithdrawal({
      asset:     row.asset,
      amount:    row.amount,
      network:   row.network,
      recipient: row.recipient,
    });
    console.log(`Result:`, JSON.stringify(result));
    if (result.status === "completed") {
      await pool.query(`UPDATE withdrawal_requests SET status='completed', txid=$1, note=$2, processed_at=now() WHERE id=$3 AND status='processing'`,
        [result.txid, result.explorer ?? "Retry succeeded", row.id]);
      console.log(`✓ Completed: ${result.txid}`);
    } else {
      const uncertain = Boolean(result.txid) || result.note?.startsWith("Auto-processing failed:");
      const status = uncertain ? "processing" : "pending";
      const note = uncertain
        ? `Outcome uncertain; reconcile on-chain before retrying. ${result.note ?? ""}`.trim()
        : result.note ?? "No transaction was broadcast; request remains pending.";
      await pool.query(`UPDATE withdrawal_requests SET status=$1, note=$2 WHERE id=$3 AND status='processing'`,
        [status, note, row.id]);
      console.log(uncertain ? `⚠ Reconciliation required: ${note}` : `⚠ Still pending: ${note}`);
    }
  } catch (err) {
    await pool.query(
      `UPDATE withdrawal_requests SET status='processing', note=$1 WHERE id=$2 AND status='processing'`,
      [`Retry outcome may be uncertain; reconcile before another broadcast. ${(err?.message ?? "Retry error")}`.slice(0, 800), row.id],
    );
    console.error(`✗ Error: ${err?.message}`);
  }
}

await pool.end();
console.log("\nDone.");
