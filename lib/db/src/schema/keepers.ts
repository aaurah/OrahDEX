import { pgTable, text, timestamp, boolean, jsonb, index, uniqueIndex, bigserial, numeric, uuid, integer } from "drizzle-orm/pg-core";

/**
 * Keeper Registry — identity spine of OrahDEX.
 *
 * A Keeper is a wallet that has explicitly registered an identity on the
 * protocol. Roles are first-class: Trader, LiquidityKeeper, Relayer,
 * OracleKeeper. Multiple roles per Keeper are allowed.
 *
 * In Phase 2 these will be mirrored to an on-chain registry contract;
 * for Phase 1 this DB table is the canonical source.
 */
export const keepersTable = pgTable("keepers", {
  id:              bigserial("id", { mode: "number" }).primaryKey(),
  walletAddress:   text("wallet_address").notNull(),
  uri:             text("uri").default(""),                // off-chain metadata JSON URL or inline JSON
  roles:           jsonb("roles").$type<string[]>().notNull().default([]),
  active:          boolean("active").notNull().default(true),
  displayName:     text("display_name").default(""),
  avatarUrl:       text("avatar_url").default(""),
  registeredAt:    timestamp("registered_at").notNull().defaultNow(),
  updatedAt:       timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("keepers_wallet_idx").on(t.walletAddress),
  index("keepers_active_idx").on(t.active),
]);

/**
 * Durable BNB treasury sweep attempt. The signed transaction is kept only in
 * this server-side table so an uncertain broadcast can resume with the exact
 * same transaction hash rather than creating a second payout.
 */
export const treasurySweepAttemptsTable = pgTable("treasury_sweep_attempts", {
  id:                 uuid("id").primaryKey().defaultRandom(),
  activeScope:        text("active_scope"),
  status:             text("status").notNull(),
  chainId:            integer("chain_id").notNull(),
  payoutAddress:      text("payout_address").notNull(),
  hotWalletAddress:   text("hot_wallet_address").notNull(),
  amountWei:          numeric("amount_wei", { precision: 78, scale: 0 }).notNull(),
  gasLimit:           numeric("gas_limit", { precision: 78, scale: 0 }).notNull(),
  gasPriceWei:        numeric("gas_price_wei", { precision: 78, scale: 0 }).notNull(),
  nonce:              numeric("nonce", { precision: 78, scale: 0 }),
  rawTransaction:     text("raw_transaction"),
  txHash:             text("tx_hash"),
  feeRowCount:        integer("fee_row_count").notNull(),
  lastError:          text("last_error").notNull().default(""),
  leaseUntil:         timestamp("lease_until").notNull(),
  createdAt:          timestamp("created_at").notNull().defaultNow(),
  updatedAt:          timestamp("updated_at").notNull().defaultNow(),
  confirmedAt:        timestamp("confirmed_at"),
}, (t) => [
  uniqueIndex("treasury_sweep_active_scope_idx").on(t.activeScope),
  uniqueIndex("treasury_sweep_tx_hash_idx").on(t.txHash),
  index("treasury_sweep_status_created_idx").on(t.status, t.createdAt),
]);

/**
 * Keeper Fee Earnings — tracks cumulative fee revenue distributed to
 * LiquidityKeepers and RelayerKeepers.
 */
export const keeperEarningsTable = pgTable("keeper_earnings", {
  id:            bigserial("id", { mode: "number" }).primaryKey(),
  walletAddress: text("wallet_address").notNull(),
  asset:         text("asset").notNull().default("USDT"),
  source:        text("source").notNull(),  // "lp_fee" | "bridge_relay" | "referral"
  amount:        numeric("amount", { precision: 36, scale: 18 }).notNull(),
  txRef:         text("tx_ref").default(""),  // order/swap/bridge id
  venue:         text("venue").notNull().default(""),   // exchange venue for bridge fees
  sweptTx:       text("swept_tx").notNull().default(""), // treasury sweep tx hash ("" = unswept)
  sweepClaimId:  uuid("sweep_claim_id").references(() => treasurySweepAttemptsTable.id),
  earnedAt:      timestamp("earned_at").notNull().defaultNow(),
}, (t) => [
  index("keeper_earnings_wallet_idx").on(t.walletAddress),
  index("keeper_earnings_source_idx").on(t.source),
  index("keeper_earnings_sweep_claim_idx").on(t.sweepClaimId),
]);

export type Keeper        = typeof keepersTable.$inferSelect;
export type KeeperEarning = typeof keeperEarningsTable.$inferSelect;
