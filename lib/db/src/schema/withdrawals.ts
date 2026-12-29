import { pgTable, varchar, numeric, text, timestamp, integer, uuid, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const withdrawalRequestsTable = pgTable("withdrawal_requests", {
  id:            varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  walletAddress: varchar("wallet_address", { length: 255 }).notNull(),
  asset:         varchar("asset", { length: 32 }).notNull(),
  amount:        numeric("amount", { precision: 36, scale: 18 }).notNull(),
  network:       varchar("network", { length: 64 }).notNull(),
  networkLabel:  varchar("network_label", { length: 128 }).notNull(),
  recipient:     varchar("recipient", { length: 255 }).notNull(),
  fee:           varchar("fee", { length: 32 }),
  // Status flow: pending → processing → completed | failed | cancelled
  status:        varchar("status", { length: 32 }).notNull().default("pending"),
  txid:          varchar("txid", { length: 255 }),
  note:          text("note"),
  createdAt:     timestamp("created_at").notNull().defaultNow(),
  processedAt:   timestamp("processed_at"),
  // ARC broadcaster fields — populated for BSV transactions only
  arcTxid:       text("arc_txid"),
  arcStatus:     varchar("arc_status", { length: 64 }),
  // DW-R02: 0 = legacy row predating the attempt journal (processing
  // refunds fail closed); 1 = every attempt journaled before signing.
  attemptJournalVersion: integer("attempt_journal_version").notNull().default(0),
}, (t) => [
  index("withdrawals_wallet_created_idx").on(t.walletAddress, t.createdAt),
  index("withdrawals_status_created_idx").on(t.status, t.createdAt),
  // DW-R01: a txid belongs to at most one withdrawal (migration 0009).
  uniqueIndex("withdrawal_requests_txid_unique")
    .on(sql`lower(${t.txid})`)
    .where(sql`${t.txid} IS NOT NULL`),
]);

// DW-R02/R04: durable per-attempt journal + daily-cap reservation ledger
// (migration 0009). One row per broadcast attempt, inserted in the claim
// transaction before signing. States: reserved → broadcasting →
// broadcast | confirmed, or reserved → no_broadcast.
export const withdrawalAttemptsTable = pgTable("withdrawal_attempts", {
  id:            uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  withdrawalId:  varchar("withdrawal_id").notNull().references(() => withdrawalRequestsTable.id),
  walletAddress: text("wallet_address").notNull(),
  asset:         varchar("asset", { length: 32 }).notNull(),
  amount:        numeric("amount", { precision: 36, scale: 18 }).notNull(),
  state:         varchar("state", { length: 32 }).notNull().default("reserved"),
  txid:          varchar("txid", { length: 255 }),
  // WD-01 (migration 0011): durable worker claim lease on reserved attempts.
  claimedBy:     text("claimed_by"),
  claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
  reservedAt:    timestamp("reserved_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:     timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("withdrawal_attempts_asset_reserved_idx").on(t.asset, t.reservedAt),
  index("withdrawal_attempts_withdrawal_idx").on(t.withdrawalId),
  uniqueIndex("withdrawal_attempts_txid_unique")
    .on(sql`lower(${t.txid})`)
    .where(sql`${t.txid} IS NOT NULL`),
]);

// DW-R07: consumed deposit-event journal (migration 0009). Watcher
// credits insert the event identity in the same transaction as the
// ledger credit; the PK makes double-consumption impossible.
export const depositEventsConsumedTable = pgTable("deposit_events_consumed", {
  eventKey:       text("event_key").primaryKey(),
  network:        text("network").notNull(),
  txId:           text("tx_id").notNull(),
  outputId:       text("output_id").notNull(),
  ownerWallet:    text("owner_wallet").notNull(),
  asset:          varchar("asset", { length: 32 }).notNull(),
  amount:         numeric("amount", { precision: 36, scale: 18 }).notNull(),
  depositAddress: text("deposit_address"),
  confirmations:  integer("confirmations").notNull(),
  consumedAt:     timestamp("consumed_at", { withTimezone: true }).notNull().defaultNow(),
});
