-- DW-R01/R02/R04/R07 residual journals (additive only).
-- NOTE: parallel ER work may also claim migration 0009; renumber this file
-- and its journal entry if that lands first. Do not edit after applying.
--
-- 1. attempt_journal_version: 0 = legacy row predating the attempt journal
--    (processing refunds for such rows fail closed); 1 = every broadcast
--    attempt is journaled in withdrawal_attempts before signing.
ALTER TABLE "withdrawal_requests"
  ADD COLUMN IF NOT EXISTS "attempt_journal_version" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
-- 2. Durable per-attempt journal + daily-cap reservation ledger.
--    One row per broadcast attempt, inserted in the same transaction that
--    claims the withdrawal (creation / single retry / bulk retry) BEFORE
--    any signing. States: reserved -> broadcasting (set by the guard
--    immediately before transmission, with the signed txid when known
--    pre-broadcast) -> broadcast | confirmed; or reserved -> no_broadcast
--    (only on a definitive pre-transmission failure). Daily caps sum
--    today's reservations in reserved/broadcasting/broadcast/confirmed,
--    so every attempt reserves against the CURRENT day's envelope.
CREATE TABLE IF NOT EXISTS "withdrawal_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "withdrawal_id" varchar NOT NULL REFERENCES "withdrawal_requests"("id"),
  "wallet_address" text NOT NULL,
  "asset" varchar(32) NOT NULL,
  "amount" numeric(36, 18) NOT NULL,
  "state" varchar(32) NOT NULL DEFAULT 'reserved',
  "txid" varchar(255),
  "reserved_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "withdrawal_attempts_asset_reserved_idx"
  ON "withdrawal_attempts" ("asset", "reserved_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "withdrawal_attempts_withdrawal_idx"
  ON "withdrawal_attempts" ("withdrawal_id");
--> statement-breakpoint
-- A signed/broadcast txid belongs to exactly one attempt, atomically.
CREATE UNIQUE INDEX IF NOT EXISTS "withdrawal_attempts_txid_unique"
  ON "withdrawal_attempts" (lower("txid")) WHERE "txid" IS NOT NULL;
--> statement-breakpoint
-- 3. DW-R01: a txid completes at most one withdrawal, enforced by the
--    database rather than a racy SELECT-then-UPDATE lookup. If legacy
--    duplicate txids exist this index creation fails and the whole
--    migration rolls back (fail-closed): reconcile duplicates first with
--    SELECT lower(txid), count(*) FROM withdrawal_requests
--    WHERE txid IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS "withdrawal_requests_txid_unique"
  ON "withdrawal_requests" (lower("txid")) WHERE "txid" IS NOT NULL;
--> statement-breakpoint
-- 4. DW-R07: consumed deposit-event journal. Watcher credits insert the
--    event identity here in the SAME transaction as the ledger credit;
--    the primary key makes double-consumption impossible.
CREATE TABLE IF NOT EXISTS "deposit_events_consumed" (
  "event_key" text PRIMARY KEY,
  "network" text NOT NULL,
  "tx_id" text NOT NULL,
  "output_id" text NOT NULL,
  "owner_wallet" text NOT NULL,
  "asset" varchar(32) NOT NULL,
  "amount" numeric(36, 18) NOT NULL,
  "deposit_address" text,
  "confirmations" integer NOT NULL,
  "consumed_at" timestamptz NOT NULL DEFAULT now()
);
