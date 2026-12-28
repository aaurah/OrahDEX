/**
 * webhookHandlers.ts
 *
 * Stripe webhook → LetsExchange fulfillment pipeline
 *
 * Flow on payment_intent.succeeded:
 *   1. Read order from DB (coin, destination wallet, net USD amount)
 *   2. Create a LetsExchange exchange: USDT → target coin → user's wallet
 *   3. Store the LE deposit address + transaction ID in the order
 *   4. Update order status to "processing"
 *
 * The LE deposit address is where OrahDEX must send USDT (from the hot wallet)
 * to trigger the actual crypto delivery to the user.
 */

import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { leRequest, AFFILIATE_ID } from "./lib/lePriceCache.js";
import { createSsExchange } from "./lib/simpleswap.js";
import { logger } from "./lib/logger.js";
import { getLeCoinNetwork } from "./lib/leCoinNetwork.js";
import { STRIPE_API_VERSION } from "./lib/stripeVersion.js";
import { classifyProviderFailure, claimAndRunStripeFulfillment } from "./lib/stripeFulfillmentCore.js";
import { stripeFulfillmentStore } from "./lib/stripeFulfillmentRepository.js";
import { ensureStripeOrdersSchema } from "./lib/stripeOrdersSchema.js";
import { executionSurfaceUnavailable } from "./lib/executionSurfacePolicy.mjs";

// LE_COIN_NETWORK is imported from lib/leCoinNetwork.ts (single source-of-truth)

// ── Core fulfillment logic ─────────────────────────────────────────────────────
export async function fulfillOrder(
  paymentIntentId: string,
  orderId: string,
  paidAmountCents: number,
  options: {
    eventId?: string | null;
    source?: "stripe_webhook" | "admin";
    retryRejected?: boolean;
  } = {},
) {
  const fulfillmentUnavailable = executionSurfaceUnavailable("stripeProviderFulfillment");
  if (!fulfillmentUnavailable.available) {
    return {
      action: "review" as const,
      orderId,
      attemptId: "not-created",
      detail: fulfillmentUnavailable.error,
    };
  }
  await ensureStripeOrdersSchema();
  if (!paymentIntentId || !orderId || !Number.isSafeInteger(paidAmountCents) || paidAmountCents <= 0) {
    logger.warn({ orderId, paymentIntentId }, "Fulfillment: invalid payment or order identity");
    return { action: "ineligible" as const, orderId, attemptId: "not-created", detail: "invalid payment or order identity" };
  }

  const attempt = {
    orderId,
    paymentIntentId,
    paidAmountCents,
    eventId: options.eventId ?? null,
    attemptId: randomUUID(),
    source: options.source ?? "stripe_webhook",
    retryRejected: options.retryRejected ?? false,
  };
  const result = await claimAndRunStripeFulfillment(attempt, {
    store: stripeFulfillmentStore,
    createExchange: async (order) => {
      const coinSymbol = order.coin_symbol.trim().toUpperCase();
      const walletAddress = order.wallet_address.trim();
      const fiatUsd = Number(order.fiat_amount_cents) / 100;
      if (!walletAddress || !coinSymbol || !Number.isFinite(fiatUsd) || fiatUsd <= 0) {
        return { state: "rejected", error: "Order has invalid destination or payment details." };
      }
      const netUsd = fiatUsd * (1 - 0.015);
      const provider = (order.provider || "letsexchange").trim().toLowerCase();

      if (provider === "simpleswap") {
        const result = await createSsExchange({ coinSymbol, netUsdt: netUsd, walletAddress });
        if (!result.ok) {
          return {
            state: classifyProviderFailure(result.status, result.requestMayHaveReachedProvider),
            providerTransactionId: result.exchangeId ?? null,
            depositAddress: result.depositAddress ?? null,
            depositExtraId: result.depositExtraId ?? null,
            cryptoAmount: result.withdrawalAmount ?? null,
            error: result.error,
          };
        }
        return {
          state: "accepted",
          providerTransactionId: result.exchange.id,
          depositAddress: result.exchange.depositAddress,
          depositExtraId: result.exchange.depositExtraId,
          cryptoAmount: result.exchange.withdrawalAmount,
        };
      }

      // LetsExchange ceased operations 2026-10-01: never revive this path.
      return { state: "rejected", error: "LetsExchange is closed; fulfillment provider unavailable." };

    },
  });
  logger.info({ orderId, action: result.action, attemptId: result.attemptId }, "Stripe fulfillment attempt finished");
  return result;
}

// ── Stripe signature verification (no external sync library needed) ────────────
function verifyStripeSignature(payload: Buffer, signature: string): Stripe.Event {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const secretKey     = process.env.STRIPE_SECRET_KEY;

  if (!secretKey) throw new Error("STRIPE_SECRET_KEY not set");

  const stripe = new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION as any });

  if (!webhookSecret) {
    throw new Error("STRIPE_WEBHOOK_SECRET is required. Refusing to process an unsigned payment webhook.");
  }
  return stripe.webhooks.constructEvent(payload, signature, webhookSecret);
}

export class StripeSignatureVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeSignatureVerificationError";
  }
}

// ── Exported webhook handler ───────────────────────────────────────────────────
export class WebhookHandlers {
  static async processWebhook(payload: Buffer, signature: string): Promise<void> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error(
        "STRIPE WEBHOOK ERROR: Payload must be a Buffer. " +
        "Received type: " + typeof payload
      );
    }

    let event: Stripe.Event;
    try {
      event = verifyStripeSignature(payload, signature);
    } catch (err: any) {
      logger.error({ err: err?.message }, "Stripe webhook signature verification failed");
      throw new StripeSignatureVerificationError(`Webhook signature error: ${err?.message}`);
    }

    logger.info({ type: event.type }, "Stripe webhook received");

    if (event.type === "payment_intent.succeeded") {
      const pi       = event.data.object as Stripe.PaymentIntent;
      await pool.query(
        `UPDATE crypto_orders
            SET status = 'paid_review',
                fulfillment_state = 'review',
                fulfillment_event_id = COALESCE($2, fulfillment_event_id),
                error_message = $3,
                updated_at = NOW()
          WHERE stripe_payment_intent_id = $1
            AND LOWER(status) IN ('pending', 'failed')
            AND fiat_amount_cents = $4
            AND LOWER(fiat_currency) = LOWER($5)
            AND ($2::text IS NULL OR fulfillment_event_id IS DISTINCT FROM $2)`,
        [pi.id, event.id ?? null, executionSurfaceUnavailable("stripeProviderFulfillment").error,
         pi.amount_received ?? pi.amount, pi.currency],
      );
      logger.warn({ paymentIntentId: pi.id }, "Stripe payment recorded for manual review; provider fulfillment is disabled");
      return;
    }

    if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
      const paymentEvent = event.data.object as Stripe.Charge | Stripe.Dispute;
      const paymentIntent = paymentEvent.payment_intent;
      const paymentIntentId = typeof paymentIntent === "string"
        ? paymentIntent
        : paymentIntent?.id;
      if (!paymentIntentId) {
        logger.warn({ eventId: event.id, type: event.type }, "Stripe refund or dispute has no payment intent to reconcile");
        return;
      }
      const disputed = event.type === "charge.dispute.created";
      const reviewStatus = disputed ? "dispute_review" : "refund_review";
      const finalStatus = disputed ? "disputed" : "refunded";
      await pool.query(
        `UPDATE crypto_orders
            SET status = CASE
                  WHEN le_transaction_id IS NOT NULL OR ss_transaction_id IS NOT NULL THEN $2
                  ELSE $3
                END,
                fulfillment_state = 'review',
                fulfillment_event_id = COALESCE($4, fulfillment_event_id),
                error_message = $5,
                updated_at = NOW()
          WHERE stripe_payment_intent_id = $1
            AND LOWER(status) NOT IN ('refunded', 'disputed')
            AND ($4::text IS NULL OR fulfillment_event_id IS DISTINCT FROM $4)`,
        [
          paymentIntentId,
          reviewStatus,
          finalStatus,
          event.id ?? null,
          disputed
            ? "Stripe dispute received; reconcile payment and any provider activity."
            : "Stripe refund received; reconcile payment and any provider activity.",
        ],
      );
      return;
    }

    if (event.type === "payment_intent.payment_failed") {
      const pi = event.data.object as Stripe.PaymentIntent;
      await pool.query(
        `UPDATE crypto_orders
            SET status = 'failed', fulfillment_state = 'review',
                fulfillment_event_id = COALESCE($2, fulfillment_event_id),
                updated_at = NOW()
          WHERE stripe_payment_intent_id = $1
            AND LOWER(status) = 'pending'
            AND ($2::text IS NULL OR fulfillment_event_id IS DISTINCT FROM $2)`,
        [pi.id, event.id ?? null],
      );
    }
  }
}
