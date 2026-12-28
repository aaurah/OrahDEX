-- Additive only: per-ticket capability token hash for owner ticket reads (R27-1).
-- Legacy tickets keep NULL and are admin/email-only until reissued.
ALTER TABLE "support_tickets" ADD COLUMN IF NOT EXISTS "access_token_hash" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "support_tickets_access_token_hash_uidx" ON "support_tickets" USING btree ("access_token_hash");
