/**
 * paymentTxClaim.ts — single-use claim for on-chain payment tx hashes
 * (re-audit 14 F-1/F-2).
 *
 * A verified payment tx must be spendable exactly once across the NFT
 * marketplace and social mints. The claim table is created lazily by the
 * api-server (no schema migration): its PRIMARY KEY on the lowercased tx
 * hash makes concurrent claims race-safe — exactly one INSERT wins, the
 * rest get a unique violation and must roll back. Callers claim inside
 * the same transaction that moves ownership / records the mint, so a
 * failed mutation releases the claim and a committed one burns the tx.
 */

export interface ClaimClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

let tableReady: Promise<void> | null = null;

export async function ensurePaymentTxClaimTable(client: ClaimClient): Promise<void> {
  if (!tableReady) {
    tableReady = client
      .query(
        `CREATE TABLE IF NOT EXISTS payment_tx_claims (
           tx_hash_lower TEXT PRIMARY KEY,
           purpose TEXT NOT NULL,
           claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      )
      .then(() => undefined)
      .catch((err) => {
        tableReady = null;
        throw err;
      });
  }
  return tableReady;
}

/**
 * Claim txHash for `purpose` inside the caller's transaction.
 * Returns true when this caller won the claim, false when the tx was
 * already claimed (by any purpose). Legacy post_mints rows are also
 * honoured so a tx minted before this table existed cannot be reused.
 */
export async function claimPaymentTx(
  client: ClaimClient,
  txHash: string,
  purpose: string,
): Promise<boolean> {
  await ensurePaymentTxClaimTable(client);
  const lower = txHash.toLowerCase();
  const legacy = await client.query(
    "SELECT 1 FROM post_mints WHERE LOWER(tx_hash) = $1 LIMIT 1",
    [lower],
  ).catch(() => ({ rows: [] as any[] }));
  if (legacy.rows.length > 0) return false;
  const { rows } = await client.query(
    `INSERT INTO payment_tx_claims (tx_hash_lower, purpose) VALUES ($1, $2)
     ON CONFLICT (tx_hash_lower) DO NOTHING RETURNING tx_hash_lower`,
    [lower, purpose],
  );
  return rows.length === 1;
}
