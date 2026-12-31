-- Additive only: PS-PAY-02 persisted payout/refund settlement evidence.
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "payout_tx" text;
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "payout_amount" numeric(36, 18);
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "refund_tx" text;
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "refund_amount" numeric(36, 18);
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "settlement_status" text;
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "settlement_verified_at" timestamp;
