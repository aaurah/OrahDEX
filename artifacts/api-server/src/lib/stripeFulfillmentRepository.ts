import { pool } from "@workspace/db";
import type {
  StripeFulfillmentAttempt,
  StripeFulfillmentClaim,
  StripeFulfillmentOrder,
  StripeFulfillmentOutcome,
  StripeFulfillmentStore,
} from "./stripeFulfillmentCore.js";
import { ensureStripeOrdersSchema } from "./stripeOrdersSchema.js";

interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

interface SqlClient {
  query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<T>>;
  release(): void;
}

function isUniqueViolation(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "23505";
}

function hasProviderTransaction(order: Record<string, unknown>): boolean {
  return Boolean(
    order.le_transaction_id ||
    order.le_deposit_address ||
    order.ss_transaction_id ||
    order.ss_deposit_address
  );
}

function asOrder(row: Record<string, unknown>): StripeFulfillmentOrder {
  return {
    id: String(row.id),
    stripe_payment_intent_id: row.stripe_payment_intent_id == null ? null : String(row.stripe_payment_intent_id),
    wallet_address: String(row.wallet_address ?? ""),
    coin_symbol: String(row.coin_symbol ?? ""),
    fiat_amount_cents: row.fiat_amount_cents as number | string,
    provider: row.provider == null ? null : String(row.provider),
  };
}

export const stripeFulfillmentStore: StripeFulfillmentStore = {
  async claim(attempt: StripeFulfillmentAttempt): Promise<StripeFulfillmentClaim> {
    await ensureStripeOrdersSchema();
    const client = await pool.connect() as unknown as SqlClient;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT * FROM crypto_orders
          WHERE id = $1 AND stripe_payment_intent_id = $2
          FOR UPDATE`,
        [attempt.orderId, attempt.paymentIntentId],
      );
      const order = rows[0];
      if (!order) {
        await client.query("COMMIT");
        return { kind: "not_found" };
      }

      if (
        attempt.eventId &&
        String(order.fulfillment_event_id ?? "") === attempt.eventId
      ) {
        await client.query("COMMIT");
        return { kind: "duplicate_event" };
      }

      const status = String(order.status ?? "");
      const fulfillmentState = String(order.fulfillment_state ?? "idle");
      const alreadyHasProviderTransaction = hasProviderTransaction(order);
      const amountMatches = Number(order.fiat_amount_cents) === attempt.paidAmountCents;

      if (!amountMatches) {
        if (
          status === "pending" &&
          fulfillmentState === "idle" &&
          !alreadyHasProviderTransaction
        ) {
          await client.query(
            `UPDATE crypto_orders
                SET status = 'failed',
                    fulfillment_state = 'review',
                    fulfillment_event_id = COALESCE($1, fulfillment_event_id),
                    fulfillment_attempt_id = $2,
                    fulfillment_source = $3,
                    fulfillment_started_at = NOW(),
                    error_message = $4,
                    updated_at = NOW()
              WHERE id = $5`,
            [
              attempt.eventId ?? null,
              attempt.attemptId,
              attempt.source,
              `Stripe payment amount mismatch: received ${attempt.paidAmountCents} cents; expected ${Number(order.fiat_amount_cents)} cents.`,
              attempt.orderId,
            ],
          );
          await client.query("COMMIT");
          return { kind: "amount_mismatch" };
        }
        await client.query("COMMIT");
        return { kind: "ineligible", currentState: fulfillmentState };
      }

      const retryEligible =
        attempt.source === "admin" &&
        attempt.retryRejected === true &&
        status === "failed" &&
        fulfillmentState === "rejected" &&
        !alreadyHasProviderTransaction;
      const firstAttemptEligible =
        !attempt.retryRejected &&
        status === "pending" &&
        fulfillmentState === "idle" &&
        !order.fulfillment_event_id &&
        !alreadyHasProviderTransaction;
      if (!retryEligible && !firstAttemptEligible) {
        await client.query("COMMIT");
        return { kind: "ineligible", currentState: fulfillmentState };
      }

      await client.query(
        `UPDATE crypto_orders
            SET status = 'processing',
                fulfillment_state = 'in_progress',
                fulfillment_event_id = COALESCE($1, fulfillment_event_id),
                fulfillment_attempt_id = $2,
                fulfillment_source = $3,
                fulfillment_started_at = NOW(),
                error_message = NULL,
                updated_at = NOW()
          WHERE id = $4`,
        [attempt.eventId ?? null, attempt.attemptId, attempt.source, attempt.orderId],
      );
      await client.query("COMMIT");
      return { kind: "claimed", order: asOrder(order) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (attempt.eventId && isUniqueViolation(error)) return { kind: "duplicate_event" };
      throw error;
    } finally {
      client.release();
    }
  },

  async recordOutcome(
    attempt: StripeFulfillmentAttempt,
    order: StripeFulfillmentOrder,
    outcome: StripeFulfillmentOutcome,
  ): Promise<void> {
    await ensureStripeOrdersSchema();
    const accepted = outcome.state === "accepted";
    const failed = outcome.state === "rejected";
    const nextOrderStatus = failed ? "failed" : "processing";
    const provider = (order.provider || "letsexchange").toLowerCase();
    const transactionId = outcome.providerTransactionId?.trim() || null;
    const depositAddress = outcome.depositAddress?.trim() || null;
    const depositExtraId = outcome.depositExtraId?.trim() || null;
    const cryptoAmount = outcome.cryptoAmount?.trim() || null;
    const errorMessage = outcome.error?.slice(0, 500) ?? null;

    let providerUpdate: string;
    let providerValues: unknown[];
    if (provider === "simpleswap") {
      providerUpdate = `
        ss_transaction_id = COALESCE($5, ss_transaction_id),
        ss_deposit_address = COALESCE($6, ss_deposit_address),
        ss_deposit_extra_id = COALESCE($7, ss_deposit_extra_id),
        ss_status = CASE WHEN $8::boolean THEN 'waiting' ELSE ss_status END,
        crypto_amount = COALESCE($9, crypto_amount),`;
      providerValues = [
        transactionId,
        depositAddress,
        depositExtraId,
        accepted,
        cryptoAmount,
      ];
    } else {
      providerUpdate = `
        le_transaction_id = COALESCE($5, le_transaction_id),
        le_deposit_address = COALESCE($6, le_deposit_address),
        le_deposit_extra_id = COALESCE($7, le_deposit_extra_id),
        le_status = CASE WHEN $8::boolean THEN 'waiting' ELSE le_status END,
        crypto_amount = COALESCE($9, crypto_amount),`;
      providerValues = [
        transactionId,
        depositAddress,
        depositExtraId,
        accepted,
        cryptoAmount,
      ];
    }

    const sql = `
      UPDATE crypto_orders
         SET fulfillment_state = $3,
             status = $4,
             ${providerUpdate}
             error_message = $10,
             updated_at = NOW()
       WHERE id = $1
         AND fulfillment_attempt_id = $2
         AND fulfillment_state = 'in_progress'
       RETURNING id
    `;
    const values = [
      attempt.orderId,
      attempt.attemptId,
      outcome.state,
      nextOrderStatus,
      ...providerValues,
      errorMessage,
    ];
    const result = await pool.query(sql, values);
    if (!result.rowCount) {
      throw new Error("Stripe fulfillment attempt no longer owns the order claim.");
    }
  },
};
