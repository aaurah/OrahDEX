-- Additive only: owner binding + USD cap accounting for provider swaps.
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "owner_wallet" text;
--> statement-breakpoint
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "amount_usd" numeric(36, 18);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_swap_intents_owner_created_idx" ON "provider_swap_intents" USING btree ("owner_wallet", "created_at");
