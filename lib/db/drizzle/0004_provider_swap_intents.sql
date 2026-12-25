-- Durable provider-swap intents. This migration is additive and is not run
-- automatically; see docs/db-migrations.md for the reviewed migration path.
CREATE TABLE IF NOT EXISTS "provider_swap_intents" (
  "idempotency_key" text PRIMARY KEY,
  "request_fingerprint" text NOT NULL,
  "owner_wallet_address" text NOT NULL,
  "wallet_network" text NOT NULL CHECK ("wallet_network" IN ('evm', 'bsv', 'sol')),
  "provider_id" text NOT NULL CHECK ("provider_id" IN ('letsexchange', 'simpleswap', 'changenow', 'stealthex', 'changelly', 'swapzone')),
  "quote_reference" text NOT NULL,
  "from_asset_id" text NOT NULL,
  "to_asset_id" text NOT NULL,
  "from_ticker" text NOT NULL,
  "to_ticker" text NOT NULL,
  "from_network" text NOT NULL,
  "to_network" text NOT NULL,
  "from_amount_atomic" numeric(78,0) NOT NULL CHECK ("from_amount_atomic" > 0),
  "to_amount_atomic" numeric(78,0) NOT NULL CHECK ("to_amount_atomic" > 0),
  "quote_expires_at" timestamptz NOT NULL,
  "recipient_network" text NOT NULL,
  "recipient_address" text NOT NULL,
  "refund_network" text NOT NULL,
  "refund_address" text NOT NULL,
  "authorization_proof_hash" text NOT NULL CHECK ("authorization_proof_hash" ~ '^[a-f0-9]{64}$'),
  "state" text NOT NULL CHECK ("state" IN ('authorized', 'submitting', 'awaiting_deposit', 'commit_unknown', 'deposit_detected', 'confirming', 'payout_pending', 'refund_pending', 'completed', 'refunded', 'failed')),
  "provider_order_id" text,
  "deposit_address" text,
  "deposit_extra_id" text,
  "provider_status" text,
  "commit_unknown_at" timestamptz,
  "version" integer NOT NULL DEFAULT 0 CHECK ("version" >= 0),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "provider_swap_intents_network_binding_check"
    CHECK ("recipient_network" = "to_network" AND "refund_network" = "from_network"),
  CONSTRAINT "provider_swap_intents_distinct_assets_check"
    CHECK ("from_asset_id" <> "to_asset_id"),
  CONSTRAINT "provider_swap_intents_quote_expiry_check"
    CHECK ("quote_expires_at" > "created_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_swap_intents_provider_quote_idx"
  ON "provider_swap_intents" ("provider_id", "quote_reference");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "provider_swap_intents_provider_order_idx"
  ON "provider_swap_intents" ("provider_id", "provider_order_id")
  WHERE "provider_order_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intents_owner_created_idx"
  ON "provider_swap_intents" (lower("owner_wallet_address"), "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intents_state_updated_idx"
  ON "provider_swap_intents" ("state", "updated_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "provider_swap_intent_events" (
  "sequence" bigserial PRIMARY KEY,
  "idempotency_key" text NOT NULL REFERENCES "provider_swap_intents"("idempotency_key"),
  "prior_state" text NOT NULL,
  "next_state" text NOT NULL,
  "event_type" text NOT NULL,
  "event_data" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intent_events_key_sequence_idx"
  ON "provider_swap_intent_events" ("idempotency_key", "sequence");
