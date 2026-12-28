-- Additive only: new provider-swap intent journal table. No existing table,
-- column or row is altered or removed. Publish requires schema review.
CREATE TABLE IF NOT EXISTS "provider_swap_intents" (
  "idempotency_key" text PRIMARY KEY NOT NULL,
  "fingerprint" text NOT NULL,
  "state" text DEFAULT 'pending_submission' NOT NULL,
  "venue" text NOT NULL,
  "coin_from" text NOT NULL,
  "network_from" text NOT NULL,
  "coin_to" text NOT NULL,
  "network_to" text NOT NULL,
  "amount" numeric(36, 18) NOT NULL,
  "estimated_output" numeric(36, 18),
  "min_received" numeric(36, 18),
  "quote_expires_at" timestamp,
  "recipient" text NOT NULL,
  "refund_address" text NOT NULL,
  "provider_id" text,
  "deposit_address" text,
  "deposit_extra_id" text,
  "provider_error" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_swap_intents_idempotency_idx" ON "provider_swap_intents" USING btree ("idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intents_state_idx" ON "provider_swap_intents" USING btree ("state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intents_provider_idx" ON "provider_swap_intents" USING btree ("venue", "provider_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intents_created_idx" ON "provider_swap_intents" USING btree ("created_at");
