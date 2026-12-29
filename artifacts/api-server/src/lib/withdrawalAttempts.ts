/**
 * withdrawalAttempts.ts — DW-R02/R03/R04 durable attempt journal.
 *
 * Every broadcast attempt (creation, single retry, bulk retry) inserts a
 * withdrawal_attempts row in the SAME transaction that claims the
 * withdrawal, before any signing. That row is simultaneously:
 *  - the daily-cap reservation: usage sums today's reservations in
 *    reserved/broadcasting/broadcast/confirmed, so EVERY attempt —
 *    including retries of rows created on earlier days — reserves
 *    against the current day's envelope (DW-R04). A definitively
 *    no-broadcast attempt releases its reservation.
 *  - the reconciliation record: the transmission guard flips it to
 *    "broadcasting" (with the signed txid when known pre-broadcast)
 *    immediately before bytes leave the process (DW-R06), so a journal
 *    whose attempts are all terminally "no_broadcast" proves nothing
 *    was sent and is the only basis for refunding a processing row
 *    (DW-R02). Legacy rows (attempt_journal_version = 0) have no such
 *    proof and fail closed.
 */
import { spotGateDecision } from "./spotTradingFlags.mjs";
import { autoCompletionDecision, withdrawalEnvelopeDecision } from "./dwPolicy.mjs";
import { withdrawalResumeDecision } from "./escrowDwR2.mjs";
import type { ProcessResult } from "./withdrawalProcessor.js";

type Queryable = {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
};

/**
 * Advisory-lock + current-day usage from the reservation journal.
 * Locks serialize concurrent reservations per wallet+asset and
 * system+asset inside the caller's transaction.
 */
export async function lockAndDailyWithdrawalUsage(
  client: Queryable, walletAddress: string, asset: string,
): Promise<{ walletDailyUsed: string; systemDailyUsed: string }> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",
    [`dw-wallet:${walletAddress.toLowerCase()}:${asset}`]);
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dw-system:${asset}`]);
  const { rows } = await client.query(
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE LOWER(wallet_address) = LOWER($1)), 0)::text AS wallet_used,
       COALESCE(SUM(amount), 0)::text AS system_used
     FROM withdrawal_attempts
     WHERE asset = $2
       AND state IN ('reserved','broadcasting','broadcast','confirmed')
       AND reserved_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`,
    [walletAddress, asset],
  );
  return {
    walletDailyUsed: rows[0]?.wallet_used ?? "0",
    systemDailyUsed: rows[0]?.system_used ?? "0",
  };
}

/** Insert the reservation/journal row. Call inside the claim transaction. */
export async function reserveWithdrawalAttempt(
  client: Queryable,
  input: { withdrawalId: string; walletAddress: string; asset: string; amount: string },
): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO withdrawal_attempts (withdrawal_id, wallet_address, asset, amount, state)
     VALUES ($1, $2, $3, $4, 'reserved') RETURNING id`,
    [input.withdrawalId, input.walletAddress, input.asset, input.amount],
  );
  if (!rows[0]?.id) throw new Error("withdrawal attempt reservation failed");
  return String(rows[0].id);
}

export const WITHDRAWAL_ATTEMPT_STATES = ["reserved","broadcasting","broadcast","confirmed","no_broadcast"] as const;
const ATTEMPT_PREDECESSORS: Record<string, string[]> = {
  broadcasting: ["reserved", "broadcasting"],
  broadcast: ["broadcasting", "broadcast"],
  confirmed: ["broadcasting", "broadcast"],
  no_broadcast: ["reserved", "broadcasting"],
};
export async function markAttemptState(
  db: Queryable, attemptId: string, state: string, txid?: string | null,
): Promise<void> {
  const predecessors = ATTEMPT_PREDECESSORS[state];
  if (!predecessors) throw new Error(`Invalid withdrawal attempt state: ${state}`);
  const { rows } = await db.query(
    `UPDATE withdrawal_attempts
        SET state = $2, txid = COALESCE($3, txid), updated_at = now()
      WHERE id = $1 AND state = ANY($4::text[])
      RETURNING id`,
    [attemptId, state, txid ?? null, predecessors],
  );
  if (rows.length !== 1) throw new Error(`Withdrawal attempt transition refused: -> ${state} (predecessor mismatch)`);
}

/**
 * WD-01 durable worker claim. Exactly one worker may claim a reserved
 * attempt, under a lease. Reserved proves nothing was transmitted (the
 * guard flips to broadcasting before transmission), so a claim lost to
 * a restart is safely resumable once the lease expires; broadcasting /
 * broadcast attempts are never claimable and never rebroadcast.
 */
export const WITHDRAWAL_CLAIM_LEASE_SECONDS = 600;

export async function claimWithdrawalAttempt(
  db: Queryable, attemptId: string, workerId: string,
  leaseSeconds: number = WITHDRAWAL_CLAIM_LEASE_SECONDS,
): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE withdrawal_attempts
        SET claimed_by = $2,
            claim_expires_at = now() + ($3::int * interval '1 second'),
            updated_at = now()
      WHERE id = $1 AND state = 'reserved'
        AND (claim_expires_at IS NULL OR claim_expires_at < now()
             OR claimed_by = $2)
      RETURNING id`,
    [attemptId, workerId, leaseSeconds],
  );
  return rows.length === 1;
}

/**
 * DW-R06 transmission guard: revalidate the withdrawals halt AND durably
 * flip the journal reserved -> broadcasting immediately before
 * transmission. WD-01: when a workerId is given the flip additionally
 * requires that worker's unexpired claim, atomically — a worker whose
 * lease expired (and whose attempt was reclaimed) cannot transmit, so
 * two workers can never both broadcast the same attempt. If either
 * check fails, the guard throws and nothing is transmitted.
 */
export function makeBroadcastGuard(db: Queryable, attemptId: string, workerId?: string) {
  return async (info?: { txid?: string }): Promise<void> => {
    const gate = spotGateDecision("withdrawals", process.env);
    if (!gate.allowed) throw new Error(`Withdrawal broadcast refused: ${gate.code}.`);
    if (workerId) {
      const { rows } = await db.query(
        `UPDATE withdrawal_attempts
            SET state = 'broadcasting', txid = COALESCE($3, txid), updated_at = now()
          WHERE id = $1 AND state = 'reserved'
            AND claimed_by = $2 AND claim_expires_at > now()
          RETURNING id`,
        [attemptId, workerId, info?.txid ?? null],
      );
      if (rows.length !== 1) {
        throw new Error("Withdrawal broadcast refused: attempt claim lost or already transmitted.");
      }
      return;
    }
    await markAttemptState(db, attemptId, "broadcasting", info?.txid ?? null);
  };
}

/**
 * DW-R02 server reconciliation, built by the server from the journal —
 * never from caller input. Shape is consumed by uncertainRefundDecision.
 */
export async function serverReconciliation(
  client: Queryable,
  row: { id: string; attempt_journal_version?: number | null },
): Promise<Record<string, unknown>> {
  const { rows } = await client.query(
    `SELECT state FROM withdrawal_attempts WHERE withdrawal_id = $1 ORDER BY reserved_at`,
    [row.id],
  );
  const attemptStates = rows.map((r: any) => String(r.state));
  return {
    source: "server",
    method: "withdrawal_attempts journal: every attempt terminally no_broadcast",
    checkedAt: new Date().toISOString(),
    journalVersion: row.attempt_journal_version ?? 0,
    attemptStates,
    verifiedNoBroadcast:
      attemptStates.length > 0 && attemptStates.every((s) => s === "no_broadcast"),
  };
}

/**
 * DW-R03: the single transition out of an automatic attempt.
 * "completed" requires server-verified, sufficiently-confirmed evidence
 * (autoCompletionDecision); a hash without finality stays "processing"
 * with the txid recorded; only a definitive pre-transmission failure
 * returns to "pending" and releases the reservation.
 */
export async function applyProcessResult(
  db: Queryable,
  input: {
    id: string;
    attemptId: string;
    row: { network: string; asset: string; amount: string; recipient: string };
    result: ProcessResult;
    minConfirmations: number;
    completedNote?: string;
  },
): Promise<{ status: "completed" | "processing" | "pending"; note: string }> {
  const { id, attemptId, row, result } = input;
  const decision = autoCompletionDecision({
    row, result, minConfirmations: input.minConfirmations,
  });
  if (decision.allowed && result.txid) {
    try {
      const updated = await db.query(
        `UPDATE withdrawal_requests
            SET status = 'completed', txid = $1, note = $2, processed_at = now(),
                arc_txid = $3, arc_status = $4
          WHERE id = $5 AND status = 'processing'
            AND (txid IS NULL OR lower(txid) = lower($1))
          RETURNING id`,
        [result.txid, input.completedNote ?? result.explorer ?? null,
         result.arcTxid ?? null, result.arcStatus ?? null, id],
      );
      if (updated.rows.length === 1) {
        await markAttemptState(db, attemptId, "confirmed", result.txid).catch(() => {});
        return { status: "completed", note: "completed with server-verified confirmed evidence" };
      }
    } catch (err: any) {
      // Unique-index violation: this txid already belongs to another
      // withdrawal/attempt. Never force completion; reconcile manually.
      if (err?.code !== "23505") throw err;
      const note = "Confirmed txid already belongs to another withdrawal; manual reconciliation required.";
      await db.query(
        `UPDATE withdrawal_requests SET status = 'processing', note = $1
          WHERE id = $2 AND status = 'processing'`,
        [note, id],
      ).catch(() => {});
      await markAttemptState(db, attemptId, "broadcast", result.txid).catch(() => {});
      return { status: "processing", note };
    }
    const note = "Confirmed evidence received but row state changed; manual reconciliation required.";
    await markAttemptState(db, attemptId, "broadcast", result.txid).catch(() => {});
    return { status: "processing", note };
  }

  const uncertain = Boolean(result.txid)
    || result.broadcastState === "broadcast"
    || result.broadcastState === "uncertain"
    || result.status === "completed"
    || Boolean(result.note?.startsWith("Auto-processing failed:"));
  if (uncertain) {
    const note = result.note
      ?? "Broadcast submitted; awaiting confirmed on-chain evidence before completion.";
    await db.query(
      `UPDATE withdrawal_requests
          SET status = 'processing',
              txid = CASE WHEN txid IS NULL THEN $1 ELSE txid END,
              note = $2, arc_txid = COALESCE($3, arc_txid),
              arc_status = COALESCE($4, arc_status)
        WHERE id = $5 AND status = 'processing'`,
      [result.txid ?? null, note, result.arcTxid ?? null, result.arcStatus ?? null, id],
    ).catch(() => {});
    await markAttemptState(
      db, attemptId, result.txid ? "broadcast" : "broadcasting", result.txid ?? null,
    ).catch(() => {});
    return { status: "processing", note };
  }

  const note = result.note ?? "Withdrawal queued; no broadcast was attempted.";
  await db.query(
    `UPDATE withdrawal_requests SET status = 'pending', note = $1
      WHERE id = $2 AND status = 'processing'`,
    [note, id],
  ).catch(() => {});
  await markAttemptState(db, attemptId, "no_broadcast").catch(() => {});
  return { status: "pending", note };
}

export interface WithdrawalAttemptJob {
  id: string;
  attemptId: string;
  walletAddress: string;
  row: { network: string; asset: string; amount: string; recipient: string };
  completedNote?: string;
}

export interface WithdrawalWorkerDeps {
  process: (params: {
    asset: string; amount: string; network: string; recipient: string;
    guard: (info?: { txid?: string }) => Promise<void>;
  }) => Promise<ProcessResult>;
  minConfirmations: (network: string) => number;
  /** Test/operator seam; defaults to the real spot gate. */
  gateAllowed?: () => boolean;
}

/**
 * WD-01: claim-then-process one journaled attempt. The claim is the
 * durable record that survives restart: if the process exits after the
 * creation commit, during signing, or before processing starts, the
 * attempt stays "reserved" and a later worker resumes it. Once the
 * guard fires the attempt is "broadcasting" and is never resumed —
 * a lost broadcast response or a DB outage after broadcast leaves it
 * uncertain for on-chain reconciliation, never blindly rebroadcast.
 */
export async function executeClaimedWithdrawal(
  db: Queryable, job: WithdrawalAttemptJob, workerId: string,
  deps: WithdrawalWorkerDeps,
): Promise<{ outcome: "applied" | "not_claimed" | "gated" | "released" | "uncertain";
             status?: string; txid?: string; note?: string }> {
  const gateAllowed = deps.gateAllowed
    ?? (() => spotGateDecision("withdrawals", process.env).allowed);
  if (!gateAllowed()) return { outcome: "gated" };
  const claimed = await claimWithdrawalAttempt(db, job.attemptId, workerId);
  if (!claimed) return { outcome: "not_claimed" };
  let guardFired = false;
  const innerGuard = makeBroadcastGuard(db, job.attemptId, workerId);
  try {
    const result = await deps.process({
      asset: job.row.asset, amount: job.row.amount,
      network: job.row.network, recipient: job.row.recipient,
      guard: async (info) => { await innerGuard(info); guardFired = true; },
    });
    const applied = await applyProcessResult(db, {
      id: job.id, attemptId: job.attemptId, row: job.row, result,
      minConfirmations: deps.minConfirmations(job.row.network),
      completedNote: job.completedNote,
    });
    return { outcome: "applied", status: applied.status, txid: result.txid, note: applied.note };
  } catch (err: any) {
    if (!guardFired) {
      // Nothing was transmitted (e.g. halt flipped, claim lost, signing
      // failed): release the claim and leave the attempt reserved for a
      // later worker instead of stranding it as uncertain.
      await db.query(
        `UPDATE withdrawal_attempts
            SET claimed_by = NULL, claim_expires_at = NULL, updated_at = now()
          WHERE id = $1 AND state = 'reserved' AND claimed_by = $2`,
        [job.attemptId, workerId],
      ).catch(() => {});
      return { outcome: "released", status: "processing",
               note: `No broadcast attempted: ${(err?.message ?? "unknown").toString().slice(0, 200)}` };
    }
    // Uncertain: balance stays reserved, attempt stays broadcasting
    // (or is marked so) for reconciliation. Never refund, never retry
    // automatically from here.
    const note = `Auto-process outcome is uncertain; verify the chain before retrying or refunding. ${(err?.message ?? "unknown").toString().slice(0, 200)}`;
    await db.query(
      `UPDATE withdrawal_requests SET status = 'processing', note = $1
        WHERE id = $2 AND status = 'processing'`,
      [note, job.id],
    ).catch(() => {});
    await markAttemptState(db, job.attemptId, "broadcasting").catch(() => {});
    return { outcome: "uncertain", status: "processing", note };
  }
}

/**
 * WD-01 restart resume: find processing withdrawals whose latest
 * attempt is still "reserved" with no live claim and process them
 * under claim. Broadcasting/broadcast attempts are reported as
 * unresolved and left untouched. Each resumed attempt re-checks the
 * withdrawals gate and the CURRENT day's envelope/allowlist (usage
 * excludes the attempt itself), so a restart across midnight cannot
 * escape today's caps. No-ops entirely while withdrawals are gated off.
 */
export async function resumeReservedWithdrawals(
  db: Queryable, workerId: string, deps: WithdrawalWorkerDeps,
  opts: { limit?: number } = {},
): Promise<{ resumed: number; skipped: number; unresolved: number }> {
  const gateAllowed = deps.gateAllowed
    ?? (() => spotGateDecision("withdrawals", process.env).allowed);
  if (!gateAllowed()) return { resumed: 0, skipped: 0, unresolved: 0 };
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const { rows } = await db.query(
    `SELECT w.id, w.wallet_address, w.asset, w.amount::text AS amount,
            w.network, w.recipient, a.id AS attempt_id, a.state AS attempt_state
       FROM withdrawal_requests w
       JOIN withdrawal_attempts a ON a.withdrawal_id = w.id
      WHERE w.status = 'processing' AND w.txid IS NULL
        AND a.state IN ('reserved','broadcasting','broadcast')
        AND NOT EXISTS (
          SELECT 1 FROM withdrawal_attempts newer
           WHERE newer.withdrawal_id = w.id
             AND newer.reserved_at > a.reserved_at)
      ORDER BY a.reserved_at ASC
      LIMIT $1`,
    [limit],
  );
  let resumed = 0, skipped = 0, unresolved = 0;
  for (const row of rows) {
    const decision = withdrawalResumeDecision(String(row.attempt_state));
    if (!decision.allowed) { unresolved++; continue; }
    if (!gateAllowed()) { skipped++; continue; }
    // Current-day envelope re-check, excluding this attempt's own
    // reservation from today's usage.
    const { rows: usageRows } = await db.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE LOWER(wallet_address) = LOWER($1)), 0)::text AS wallet_used,
         COALESCE(SUM(amount), 0)::text AS system_used
       FROM withdrawal_attempts
       WHERE asset = $2 AND id <> $3
         AND state IN ('reserved','broadcasting','broadcast','confirmed')
         AND reserved_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`,
      [row.wallet_address, row.asset, row.attempt_id],
    );
    const envelope = withdrawalEnvelopeDecision({
      walletAddress: String(row.wallet_address), amount: String(row.amount),
      walletDailyUsed: usageRows[0]?.wallet_used ?? "0",
      systemDailyUsed: usageRows[0]?.system_used ?? "0",
    }, process.env);
    if (!envelope.allowed) { skipped++; continue; }
    const result = await executeClaimedWithdrawal(db, {
      id: String(row.id), attemptId: String(row.attempt_id),
      walletAddress: String(row.wallet_address),
      row: {
        network: String(row.network), asset: String(row.asset),
        amount: String(row.amount), recipient: String(row.recipient),
      },
    }, workerId, deps);
    if (result.outcome === "applied" || result.outcome === "uncertain") resumed++;
    else skipped++;
  }
  return { resumed, skipped, unresolved };
}
