import { pool } from "@workspace/db";
import {
  calculateTreasurySweepPlan,
  SWEEPABLE_FEE_SOURCES,
  TREASURY_FEE_ASSET,
  type TreasuryFeeRow,
  type TreasurySweepAttempt,
  type TreasurySweepStore,
} from "./treasurySweepCore.js";

const ACTIVE_SCOPE = "bsc:56";
const TREASURY_WALLET = "EXCHANGE_TREASURY";

interface PgClient {
  query<T = any>(text: string, values?: any[]): Promise<{ rows: T[]; rowCount: number | null }>;
  release(): void;
}

function asAttempt(row: Record<string, any>): TreasurySweepAttempt {
  return {
    id: String(row.id),
    status: row.status,
    chainId: Number(row.chain_id),
    payoutAddress: String(row.payout_address),
    hotWalletAddress: String(row.hot_wallet_address),
    amountWei: String(row.amount_wei),
    gasLimit: String(row.gas_limit),
    gasPriceWei: String(row.gas_price_wei),
    nonce: row.nonce == null ? null : String(row.nonce),
    rawTransaction: row.raw_transaction ?? null,
    txHash: row.tx_hash ?? null,
    feeRowCount: Number(row.fee_row_count),
    leaseUntil: row.lease_until,
  };
}

async function begin(client: PgClient) {
  await client.query("BEGIN");
  await client.query("SET LOCAL lock_timeout = '5s'");
}

async function finish(client: PgClient, commit: boolean) {
  await client.query(commit ? "COMMIT" : "ROLLBACK");
}

async function releaseClaims(client: PgClient, id: string) {
  await client.query(
    `UPDATE keeper_earnings
       SET sweep_claim_id = NULL
     WHERE sweep_claim_id = $1
       AND swept_tx = ''`,
    [id],
  );
}

export class PostgresTreasurySweepStore implements TreasurySweepStore {
  async listEligibleFees(): Promise<TreasuryFeeRow[]> {
    const result = await pool.query<{
      id: string;
      amount: string;
      asset: string;
      source: string;
      swept_tx: string;
      sweep_claim_id: string | null;
    }>(
      `SELECT id::text, amount::text, asset, source, swept_tx, sweep_claim_id::text
         FROM keeper_earnings
        WHERE wallet_address = $1
          AND upper(asset) = $2
          AND source = ANY($3::text[])
          AND amount::numeric > 0
          AND swept_tx = ''
          AND sweep_claim_id IS NULL
        ORDER BY earned_at ASC, id ASC`,
      [TREASURY_WALLET, TREASURY_FEE_ASSET, [...SWEEPABLE_FEE_SOURCES]],
    );
    return result.rows;
  }

  async getActiveAttempt(): Promise<TreasurySweepAttempt | null> {
    const result = await pool.query(
      `SELECT *
         FROM treasury_sweep_attempts
        WHERE active_scope = $1
        LIMIT 1`,
      [ACTIVE_SCOPE],
    );
    return result.rows[0] ? asAttempt(result.rows[0]) : null;
  }

  async claimFeesAndCreateAttempt(input: {
    id: string;
    chainId: number;
    payoutAddress: string;
    hotWalletAddress: string;
    maxAmountWei: string;
    gasLimit: string;
    gasPriceWei: string;
    leaseUntil: string;
  }) {
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await begin(client);
      transactionOpen = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('orahdex:treasury-sweep'), $1)",
        [input.chainId],
      );

      const active = await client.query(
        `SELECT *
           FROM treasury_sweep_attempts
          WHERE active_scope = $1
          LIMIT 1
          FOR UPDATE`,
        [ACTIVE_SCOPE],
      );
      if (active.rows[0]) {
        await finish(client, true);
        transactionOpen = false;
        return { kind: "active" as const, attempt: asAttempt(active.rows[0]) };
      }

      const rowsResult = await client.query<TreasuryFeeRow>(
        `SELECT id::text, amount::text, asset, source, swept_tx AS "sweptTx",
                sweep_claim_id::text AS "sweepClaimId"
           FROM keeper_earnings
          WHERE wallet_address = $1
            AND upper(asset) = $2
            AND source = ANY($3::text[])
            AND amount::numeric > 0
            AND swept_tx = ''
            AND sweep_claim_id IS NULL
          ORDER BY earned_at ASC, id ASC
          FOR UPDATE SKIP LOCKED`,
        [TREASURY_WALLET, TREASURY_FEE_ASSET, [...SWEEPABLE_FEE_SOURCES]],
      );
      const maxAmountWei = BigInt(input.maxAmountWei);
      const gasLimit = BigInt(input.gasLimit);
      const gasPriceWei = BigInt(input.gasPriceWei);
      const selection = calculateTreasurySweepPlan(
        rowsResult.rows,
        maxAmountWei + gasLimit * gasPriceWei,
        gasLimit,
        gasPriceWei,
        0n,
      );
      if (selection.selectedRows.length === 0) {
        await finish(client, true);
        transactionOpen = false;
        return {
          kind: "empty" as const,
          feeLiabilityWei: selection.feeLiabilityWei.toString(),
          reason: selection.reason ?? "available balance cannot cover an eligible fee row",
        };
      }

      const attemptInsert = await client.query(
        `INSERT INTO treasury_sweep_attempts
           (id, active_scope, status, chain_id, payout_address, hot_wallet_address,
            amount_wei, gas_limit, gas_price_wei, fee_row_count, lease_until)
         VALUES ($1, $2, 'preparing', $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          input.id,
          ACTIVE_SCOPE,
          input.chainId,
          input.payoutAddress,
          input.hotWalletAddress,
          selection.proposedAmountWei.toString(),
          input.gasLimit,
          input.gasPriceWei,
          selection.selectedRows.length,
          input.leaseUntil,
        ],
      );
      const feeIds = selection.selectedRows.map((row) => row.id);
      const claimed = await client.query(
        `UPDATE keeper_earnings
            SET sweep_claim_id = $1
          WHERE id = ANY($2::bigint[])
            AND sweep_claim_id IS NULL
            AND swept_tx = ''
         RETURNING id`,
        [input.id, feeIds],
      );
      if (claimed.rowCount !== feeIds.length) {
        throw new Error("Treasury fee rows changed while being claimed.");
      }

      await finish(client, true);
      transactionOpen = false;
      return { kind: "created" as const, attempt: asAttempt(attemptInsert.rows[0]) };
    } catch (error) {
      if (transactionOpen) await finish(client, false);
      throw error;
    } finally {
      client.release();
    }
  }

  async persistSignedTransaction(input: {
    id: string;
    nonce: string;
    rawTransaction: string;
    txHash: string;
  }): Promise<boolean> {
    const result = await pool.query(
      `UPDATE treasury_sweep_attempts
          SET status = 'ready',
              nonce = $2,
              raw_transaction = $3,
              tx_hash = $4,
              lease_until = GREATEST(lease_until, now() + interval '2 minutes'),
              updated_at = now(),
              last_error = ''
        WHERE id = $1
          AND status = 'preparing'
          AND raw_transaction IS NULL
          AND tx_hash IS NULL`,
      [input.id, input.nonce, input.rawTransaction, input.txHash],
    );
    return result.rowCount === 1;
  }

  async markBroadcasting(id: string): Promise<boolean> {
    const result = await pool.query(
      `UPDATE treasury_sweep_attempts
          SET status = 'broadcasting', updated_at = now(), last_error = ''
        WHERE id = $1
          AND status = 'ready'
          AND raw_transaction IS NOT NULL
          AND tx_hash IS NOT NULL`,
      [id],
    );
    return result.rowCount === 1;
  }

  async markPending(id: string, reason = ""): Promise<void> {
    await pool.query(
      `UPDATE treasury_sweep_attempts
          SET status = 'pending', last_error = $2, updated_at = now()
        WHERE id = $1
          AND active_scope = $3`,
      [id, reason.slice(0, 160), ACTIVE_SCOPE],
    );
  }

  async markBlocked(id: string, reason: string): Promise<void> {
    await pool.query(
      `UPDATE treasury_sweep_attempts
          SET status = 'blocked', last_error = $2, updated_at = now()
        WHERE id = $1
          AND active_scope = $3`,
      [id, reason.slice(0, 160), ACTIVE_SCOPE],
    );
  }

  async markConfirmed(id: string, txHash: string): Promise<void> {
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await begin(client);
      transactionOpen = true;
      const attempt = await client.query(
        `SELECT fee_row_count, tx_hash, active_scope
           FROM treasury_sweep_attempts
          WHERE id = $1
          FOR UPDATE`,
        [id],
      );
      if (!attempt.rows[0] || attempt.rows[0].tx_hash?.toLowerCase() !== txHash.toLowerCase()) {
        throw new Error("Treasury sweep hash does not match the stored attempt.");
      }
      const fees = await client.query(
        `UPDATE keeper_earnings
            SET swept_tx = $2
          WHERE sweep_claim_id = $1
            AND swept_tx = ''
         RETURNING id`,
        [id, txHash],
      );
      if (fees.rowCount !== Number(attempt.rows[0].fee_row_count)) {
        throw new Error("Claimed treasury fee rows changed before confirmation.");
      }
      const update = await client.query(
        `UPDATE treasury_sweep_attempts
            SET status = 'confirmed',
                active_scope = NULL,
                confirmed_at = now(),
                updated_at = now(),
                last_error = ''
          WHERE id = $1
            AND active_scope = $2`,
        [id, ACTIVE_SCOPE],
      );
      if (update.rowCount !== 1) throw new Error("Treasury sweep attempt was not active.");
      await finish(client, true);
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await finish(client, false);
      throw error;
    } finally {
      client.release();
    }
  }

  async markReverted(id: string, txHash: string): Promise<void> {
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await begin(client);
      transactionOpen = true;
      const attempt = await client.query(
        `SELECT fee_row_count, tx_hash, active_scope
           FROM treasury_sweep_attempts
          WHERE id = $1
          FOR UPDATE`,
        [id],
      );
      if (!attempt.rows[0] || attempt.rows[0].tx_hash?.toLowerCase() !== txHash.toLowerCase()) {
        throw new Error("Treasury sweep hash does not match the stored attempt.");
      }
      const released = await client.query(
        `UPDATE keeper_earnings
            SET sweep_claim_id = NULL
          WHERE sweep_claim_id = $1
            AND swept_tx = ''
         RETURNING id`,
        [id],
      );
      if (released.rowCount !== Number(attempt.rows[0].fee_row_count)) {
        throw new Error("Claimed treasury fee rows changed before release.");
      }
      const update = await client.query(
        `UPDATE treasury_sweep_attempts
            SET status = 'reverted', active_scope = NULL, updated_at = now()
          WHERE id = $1
            AND active_scope = $2`,
        [id, ACTIVE_SCOPE],
      );
      if (update.rowCount !== 1) throw new Error("Treasury sweep attempt was not active.");
      await finish(client, true);
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) await finish(client, false);
      throw error;
    } finally {
      client.release();
    }
  }

  async abortPreparing(id: string, requireExpiredLease: boolean): Promise<boolean> {
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await begin(client);
      transactionOpen = true;
      const abort = await client.query(
        `UPDATE treasury_sweep_attempts
            SET status = 'aborted', active_scope = NULL, updated_at = now(),
                last_error = 'pre-broadcast preparation ended without a signed transaction'
          WHERE id = $1
            AND active_scope = $2
            AND status = 'preparing'
            AND raw_transaction IS NULL
            AND tx_hash IS NULL
            AND ($3::boolean = false OR lease_until <= now())
         RETURNING id`,
        [id, ACTIVE_SCOPE, requireExpiredLease],
      );
      if (abort.rowCount === 1) await releaseClaims(client, id);
      await finish(client, true);
      transactionOpen = false;
      return abort.rowCount === 1;
    } catch (error) {
      if (transactionOpen) await finish(client, false);
      throw error;
    } finally {
      client.release();
    }
  }

  async abortReadyBeforeBroadcast(id: string): Promise<boolean> {
    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await begin(client);
      transactionOpen = true;
      const abort = await client.query(
        `UPDATE treasury_sweep_attempts
            SET status = 'aborted', active_scope = NULL, updated_at = now(),
                last_error = 'balance changed before the first broadcast'
          WHERE id = $1
            AND active_scope = $2
            AND status = 'ready'
            AND lease_until > now()
         RETURNING id`,
        [id, ACTIVE_SCOPE],
      );
      if (abort.rowCount === 1) await releaseClaims(client, id);
      await finish(client, true);
      transactionOpen = false;
      return abort.rowCount === 1;
    } catch (error) {
      if (transactionOpen) await finish(client, false);
      throw error;
    } finally {
      client.release();
    }
  }
}
