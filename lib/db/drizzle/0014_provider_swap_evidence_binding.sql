-- Additive only: R31 T2b B1/B2 provider evidence binding.
-- B2 persisted verified funded amount + signed refund-fee cap.
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "funded_amount" numeric(36, 18);
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "max_refund_fee" numeric(36, 18);
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "funded_tx" text;
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "funded_source" text;
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "funded_verified_at" timestamp;
-- B1 one settlement tx (either leg, hex case-insensitive) closes at
-- most one intent. If duplicate settlement txs already exist this
-- fails closed at publish: quarantine duplicates first, never drop.
CREATE UNIQUE INDEX IF NOT EXISTS "provider_swap_intents_settlement_tx_uidx"
  ON "provider_swap_intents" (regexp_replace(lower(coalesce("payout_tx", "refund_tx")), '^0x', ''))
  WHERE coalesce("payout_tx", "refund_tx") IS NOT NULL
    AND btrim(coalesce("payout_tx", "refund_tx")) <> '';
-- One leg only: both-legs rows would hide the refund tx from the index.
ALTER TABLE "provider_swap_intents"
  ADD CONSTRAINT "provider_swap_intents_one_settlement_leg"
  CHECK ("payout_tx" IS NULL OR "refund_tx" IS NULL);
