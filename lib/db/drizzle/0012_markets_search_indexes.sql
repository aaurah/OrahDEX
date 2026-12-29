-- MKT: bounded Markets search/sort workload. Additive indexes only.
CREATE INDEX IF NOT EXISTS "markets_symbol_lower_idx" ON "markets" (lower("symbol"));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "markets_base_asset_lower_idx" ON "markets" (lower("base_asset"));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "markets_quote_asset_lower_idx" ON "markets" (lower("quote_asset"));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "markets_type_enabled_idx" ON "markets" ("type", "enabled");
