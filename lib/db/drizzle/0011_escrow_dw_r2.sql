-- ESC/REL/DEP/WD tranche (additive; one deliberate PK replacement, see 3).
-- NOTE: parallel tranches may also claim 0011; renumber this file and its
-- journal entry if another 0011 lands first. Do not edit after applying.
-- Apply BEFORE deploying code that verifies (rather than creates) these
-- schemas: relayer, deposit crediting and withdrawal resume fail closed
-- until this migration has run. Nothing here enables trading, deposits,
-- withdrawals or provider swaps; all gates stay off.
--
-- Pre-flight (counts only, reconcile before applying if non-zero):
--   SELECT count(*) FROM (SELECT lower(user_wallet) FROM evm_deposit_addresses
--     GROUP BY 1 HAVING count(*) > 1) d;          -- case-duplicate owners
--   SELECT count(*) FROM evm_deposits_verified WHERE event_index IS NULL
--     AND tx_hash NOT LIKE 'sweep%';              -- legacy tx-level rows:
--     these stay readable but block event-level re-credit of the same tx
--     until an operator reconciles them (DEP-01 historical note).
--
-- 1. REL-02: settlement submission journal is migration-owned (first
--    created by 0007; repeated here so environments that only ever had
--    the runtime CREATE converge). Runtime code no longer creates it.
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
CREATE INDEX IF NOT EXISTS "evm_settlement_submissions_relayer_status_idx"
  ON "evm_settlement_submissions" (lower("relayer_address"), "status");
--> statement-breakpoint
-- 2. DEP-02: one deposit address per canonical (lowercase) EVM wallet.
--    Index creation fails closed if case-duplicate rows exist; reconcile
--    them first (quarantine script), never force this index.
CREATE TABLE IF NOT EXISTS "evm_deposit_addresses" (
  "user_wallet" text PRIMARY KEY,
  "deposit_address" text NOT NULL,
  "encrypted_key" text NOT NULL,
  "created_at" timestamptz DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "evm_deposit_addresses_user_wallet_lower_uidx"
  ON "evm_deposit_addresses" (lower("user_wallet"));
--> statement-breakpoint
-- One owner per deposit address (reverse ownership, DEP-01): a shared
-- deposit address would make recipient->owner attribution ambiguous.
-- Fails closed if duplicates exist; reconcile, never force.
CREATE UNIQUE INDEX IF NOT EXISTS "evm_deposit_addresses_deposit_address_lower_uidx"
  ON "evm_deposit_addresses" (lower("deposit_address"));
--> statement-breakpoint
-- 3. DEP-01: event-level deposit dedup. The old PRIMARY KEY
--    (tx_hash, chain_id) made a second transfer event in the same
--    transaction uncreditable and bound nothing about recipient/asset.
--    Replace it with: a unique event identity for new rows
--    (chain, tx, event_index) plus a legacy identity for pre-existing
--    rows (event_index NULL, incl. watcher sweep/baseline keys), so
--    historical rows keep their exact dedup behaviour.
CREATE TABLE IF NOT EXISTS "evm_deposits_verified" (
  "tx_hash" text NOT NULL,
  "chain_id" integer NOT NULL,
  "user_wallet" text NOT NULL,
  "asset" text NOT NULL,
  "amount" numeric(36, 18) NOT NULL,
  "verified_at" timestamptz DEFAULT now(),
  "deposit_address" text,
  PRIMARY KEY ("tx_hash", "chain_id")
);
--> statement-breakpoint
ALTER TABLE "evm_deposits_verified"
  ADD COLUMN IF NOT EXISTS "deposit_address" text;
--> statement-breakpoint
ALTER TABLE "evm_deposits_verified"
  ADD COLUMN IF NOT EXISTS "event_index" integer;
--> statement-breakpoint
ALTER TABLE "evm_deposits_verified"
  ADD COLUMN IF NOT EXISTS "recipient" text;
--> statement-breakpoint
-- Replacement unique indexes are built BEFORE the old PK is dropped,
-- so a duplicate-identity failure leaves the original constraint intact.
CREATE UNIQUE INDEX IF NOT EXISTS "evm_deposits_verified_event_uidx"
  ON "evm_deposits_verified" ("chain_id", lower("tx_hash"), "event_index")
  WHERE "event_index" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "evm_deposits_verified_legacy_uidx"
  ON "evm_deposits_verified" ("tx_hash", "chain_id")
  WHERE "event_index" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "evm_deposits_verified_user_wallet_lower_idx"
  ON "evm_deposits_verified" (lower("user_wallet"));
--> statement-breakpoint
ALTER TABLE "evm_deposits_verified"
  DROP CONSTRAINT IF EXISTS "evm_deposits_verified_pkey";
--> statement-breakpoint
-- 4. WD-01: durable worker claim on the attempt journal. A reserved
--    attempt (provably not transmitted) may be claimed by exactly one
--    worker under a lease; the broadcast guard re-verifies the claim
--    atomically when flipping reserved -> broadcasting, so an expired
--    lease can never produce two broadcasts.
ALTER TABLE "withdrawal_attempts"
  ADD COLUMN IF NOT EXISTS "claimed_by" text;
--> statement-breakpoint
ALTER TABLE "withdrawal_attempts"
  ADD COLUMN IF NOT EXISTS "claim_expires_at" timestamptz;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "withdrawal_attempts_resume_idx"
  ON "withdrawal_attempts" ("state", "claim_expires_at")
  WHERE "state" = 'reserved';
