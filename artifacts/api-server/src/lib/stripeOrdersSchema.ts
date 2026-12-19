import { pool } from "@workspace/db";

let schemaReady: Promise<void> | null = null;

export function ensureStripeOrdersSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS crypto_orders (
          id TEXT PRIMARY KEY,
          stripe_payment_intent_id TEXT UNIQUE,
          wallet_address TEXT NOT NULL,
          user_wallet TEXT,
          coin_symbol TEXT NOT NULL,
          fiat_amount_cents INTEGER NOT NULL,
          fiat_currency TEXT NOT NULL DEFAULT 'usd',
          crypto_amount TEXT NOT NULL,
          exchange_rate TEXT NOT NULL,
          fee_usd TEXT NOT NULL DEFAULT '0',
          status TEXT NOT NULL DEFAULT 'pending',
          payment_method TEXT,
          error_message TEXT,
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      const alterations = [
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS user_wallet TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS provider TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS le_transaction_id TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS le_deposit_address TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS le_deposit_extra_id TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS le_status TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS fulfilled_at TIMESTAMPTZ",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS ss_transaction_id TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS ss_deposit_address TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS ss_deposit_extra_id TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS ss_status TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS fulfillment_state TEXT NOT NULL DEFAULT 'idle'",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS fulfillment_event_id TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS fulfillment_attempt_id TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS fulfillment_source TEXT",
        "ALTER TABLE crypto_orders ADD COLUMN IF NOT EXISTS fulfillment_started_at TIMESTAMPTZ",
      ];
      for (const sql of alterations) await pool.query(sql);
      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS crypto_orders_fulfillment_event_uidx
          ON crypto_orders (fulfillment_event_id)
          WHERE fulfillment_event_id IS NOT NULL
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS crypto_orders_fulfillment_state_idx
          ON crypto_orders (fulfillment_state, status)
      `);
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}
