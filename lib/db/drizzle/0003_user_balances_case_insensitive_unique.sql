-- DB-03: wallet identity is case-insensitive in ledger code, so uniqueness
-- must be too. The original (wallet_address, asset_symbol) unique index is
-- kept because existing ON CONFLICT (wallet_address, asset_symbol) upserts
-- target it; this adds the case-insensitive guard alongside it.
-- If case-variant duplicate rows already exist this index creation FAILS
-- (fail-closed) — reconcile duplicates first, see docs/db-migrations.md.
CREATE UNIQUE INDEX IF NOT EXISTS "user_balances_wallet_asset_ci_idx" ON "user_balances" USING btree (lower("wallet_address"), upper("asset_symbol"));
