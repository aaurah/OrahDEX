import { pgTable, text, numeric, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Durable provider-swap intent journal (PR follow-up to #156).
 *
 * One row per idempotency key, written BEFORE any provider create call so a
 * duplicate submit, a crash, or an unknown provider outcome can never create
 * a second exchange. This table records third-party custodial exchanges only:
 * it never credits the internal ledger and holds no secret material.
 * Execution stays hard-gated off in spotTradingFlags.mjs until verified
 * provider keys, a re-audit and a tiny live test land together.
 */
export const providerSwapIntentsTable = pgTable("provider_swap_intents", {
  idempotencyKey:   text("idempotency_key").primaryKey(),
  fingerprint:      text("fingerprint").notNull(),
  state:            text("state").notNull().default("pending_submission"),
  venue:            text("venue").notNull(),
  coinFrom:         text("coin_from").notNull(),
  networkFrom:      text("network_from").notNull(),
  coinTo:           text("coin_to").notNull(),
  networkTo:        text("network_to").notNull(),
  amount:           numeric("amount", { precision: 36, scale: 18 }).notNull(),
  estimatedOutput:  numeric("estimated_output", { precision: 36, scale: 18 }),
  acceptedOutput:   numeric("accepted_output", { precision: 36, scale: 18 }),
  minReceived:      numeric("min_received", { precision: 36, scale: 18 }),
  quoteExpiresAt:   timestamp("quote_expires_at"),
  recipient:        text("recipient").notNull(),
  refundAddress:    text("refund_address").notNull(),
  providerId:       text("provider_id"),
  depositAddress:   text("deposit_address"),
  depositExtraId:   text("deposit_extra_id"),
  providerError:    text("provider_error"),
  ownerWallet:      text("owner_wallet"),
  amountUsd:        numeric("amount_usd", { precision: 36, scale: 18 }),
  // PS-PAY-02 settlement evidence, persisted with the terminal state.
  payoutTx:         text("payout_tx"),
  payoutAmount:     numeric("payout_amount", { precision: 36, scale: 18 }),
  refundTx:         text("refund_tx"),
  refundAmount:     numeric("refund_amount", { precision: 36, scale: 18 }),
  settlementStatus: text("settlement_status"),
  settlementVerifiedAt: timestamp("settlement_verified_at"),
  // R31 T2b B2: persisted VERIFIED funded amount + signed refund cap.
  fundedAmount:    numeric("funded_amount", { precision: 36, scale: 18 }),
  maxRefundFee:    numeric("max_refund_fee", { precision: 36, scale: 18 }),
  fundedTx:        text("funded_tx"),
  fundedSource:    text("funded_source"),
  fundedVerifiedAt: timestamp("funded_verified_at"),
  createdAt:        timestamp("created_at").defaultNow().notNull(),
  updatedAt:        timestamp("updated_at").defaultNow().notNull(),
}, t => [
  uniqueIndex("provider_swap_intents_idempotency_idx").on(t.idempotencyKey),
  index("provider_swap_intents_state_idx").on(t.state),
  index("provider_swap_intents_provider_idx").on(t.venue, t.providerId),
  index("provider_swap_intents_created_idx").on(t.createdAt),
  index("provider_swap_intents_owner_created_idx").on(t.ownerWallet, t.createdAt),
  // R31 T2b B1: one settlement tx (either leg, hex case-insensitive)
  // closes at most one intent. Partial: unsettled rows stay exempt.
  uniqueIndex("provider_swap_intents_settlement_tx_uidx")
    .on(sql`regexp_replace(lower(coalesce(${t.payoutTx}, ${t.refundTx})), '^0x', '')`)
    .where(sql`coalesce(${t.payoutTx}, ${t.refundTx}) is not null`),
]);
