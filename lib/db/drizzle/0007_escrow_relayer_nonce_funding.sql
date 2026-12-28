-- ER-04/R24-A1 additive only. Before applying, operator checks for duplicate
-- lower(funding_ref) among evm-order rows (counts only); index creation
-- fails closed if duplicates exist and must not be forced.
CREATE TABLE IF NOT EXISTS "evm_settlement_submissions" (
  "settlement_id" text PRIMARY KEY,
  "tx_hash" text NOT NULL UNIQUE,
  "relayer_address" text NOT NULL,
  "nonce" bigint NOT NULL,
  "status" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evm_settlement_submissions_relayer_status_idx" ON "evm_settlement_submissions" (lower("relayer_address"), "status");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "orders_evm_funding_ref_uidx" ON "orders" (lower("funding_ref")) WHERE "funding_ref" LIKE 'evm-order:%';
