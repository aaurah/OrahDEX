CREATE TABLE IF NOT EXISTS "trade_execution_events" (
  "sequence" serial PRIMARY KEY NOT NULL,
  "subject_type" text NOT NULL,
  "subject_id" text NOT NULL,
  "owner_address" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "stage" text NOT NULL,
  "status" text NOT NULL,
  "title" text NOT NULL,
  "detail" text,
  "source" text NOT NULL,
  "chain_id" integer,
  "tx_hash" text,
  "explorer_url" text,
  "confirmations" integer,
  "required_confirmations" integer,
  "provider" text,
  "occurred_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trade_execution_events_idempotency_idx" ON "trade_execution_events" USING btree ("idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trade_execution_events_subject_sequence_idx" ON "trade_execution_events" USING btree ("subject_type", "subject_id", "sequence");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trade_execution_events_owner_created_idx" ON "trade_execution_events" USING btree ("owner_address", "occurred_at");
