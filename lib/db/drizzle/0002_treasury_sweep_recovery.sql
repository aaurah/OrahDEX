CREATE TABLE IF NOT EXISTS "treasury_sweep_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "active_scope" text,
  "status" text NOT NULL,
  "chain_id" integer NOT NULL,
  "payout_address" text NOT NULL,
  "hot_wallet_address" text NOT NULL,
  "amount_wei" numeric(78, 0) NOT NULL,
  "gas_limit" numeric(78, 0) NOT NULL,
  "gas_price_wei" numeric(78, 0) NOT NULL,
  "nonce" numeric(78, 0),
  "raw_transaction" text,
  "tx_hash" text,
  "fee_row_count" integer NOT NULL,
  "last_error" text DEFAULT '' NOT NULL,
  "lease_until" timestamp NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  "confirmed_at" timestamp
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "treasury_sweep_active_scope_idx" ON "treasury_sweep_attempts" USING btree ("active_scope");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "treasury_sweep_tx_hash_idx" ON "treasury_sweep_attempts" USING btree ("tx_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "treasury_sweep_status_created_idx" ON "treasury_sweep_attempts" USING btree ("status", "created_at");
--> statement-breakpoint
ALTER TABLE "keeper_earnings" ADD COLUMN IF NOT EXISTS "sweep_claim_id" uuid REFERENCES "treasury_sweep_attempts"("id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "keeper_earnings_sweep_claim_idx" ON "keeper_earnings" USING btree ("sweep_claim_id");
