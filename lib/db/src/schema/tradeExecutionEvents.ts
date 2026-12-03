import { pgTable, serial, text, integer, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";

/**
 * Append-only, sanitized execution evidence. The integer primary key is a
 * globally increasing sequence, and therefore also monotonic within each
 * order or swap. Raw provider responses, signatures, secrets, and scripts do
 * not belong in this table.
 */
export const tradeExecutionEventsTable = pgTable("trade_execution_events", {
  sequence: serial("sequence").primaryKey(),
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull(),
  ownerAddress: text("owner_address").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  stage: text("stage").notNull(),
  status: text("status").notNull(),
  title: text("title").notNull(),
  detail: text("detail"),
  source: text("source").notNull(),
  chainId: integer("chain_id"),
  txHash: text("tx_hash"),
  explorerUrl: text("explorer_url"),
  confirmations: integer("confirmations"),
  requiredConfirmations: integer("required_confirmations"),
  provider: text("provider"),
  occurredAt: timestamp("occurred_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("trade_execution_events_idempotency_idx").on(t.idempotencyKey),
  index("trade_execution_events_subject_sequence_idx").on(t.subjectType, t.subjectId, t.sequence),
  index("trade_execution_events_owner_created_idx").on(t.ownerAddress, t.occurredAt),
]);
