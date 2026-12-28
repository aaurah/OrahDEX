-- Additive only: validated provider-returned fixed output (PS-R04).
ALTER TABLE "provider_swap_intents" ADD COLUMN IF NOT EXISTS "accepted_output" numeric(36, 18);
