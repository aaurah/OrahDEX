-- High-6: additive price provenance on markets. Additive only.
ALTER TABLE markets ADD COLUMN IF NOT EXISTS price_source text;
ALTER TABLE markets ADD COLUMN IF NOT EXISTS price_observed boolean NOT NULL DEFAULT false;
ALTER TABLE markets ADD COLUMN IF NOT EXISTS price_observed_at timestamptz;
