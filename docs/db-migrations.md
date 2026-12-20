# Database migrations (DB-01–DB-05)

## History / baseline caveat (DB-01)

The original baseline (`0000_noisy_wilson_fisk`) was applied historically via
`drizzle-kit push`; its SQL file is not in the repo (only
`lib/db/drizzle/meta/0000_snapshot.json` remains) and it is **not replayable**
from this repository. The journal (`lib/db/drizzle/meta/_journal.json`) now
lists exactly the versioned SQL files that exist, in order:

1. `0001_trade_execution_events`
2. `0002_treasury_sweep_recovery`
3. `0003_user_balances_case_insensitive_unique`

A fresh database therefore still needs the baseline schema created first
(e.g. `pnpm --filter @workspace/db run push` against a disposable/dev DB),
then the versioned migrations below. Do not renumber or regenerate these
files against an existing installation.

## Running migrations (DB-02)

One execution path: `runMigrations(client)` in
`artifacts/api-server/src/migrations/runMigrations.mjs` (typed wrapper:
`runMigrations.ts`). It is **not** run at server startup. An operator runs it
explicitly with a dedicated pg client against a reviewed database. It
fail-closes when: journal ≠ files on disk, an applied migration's checksum
changed, or any statement fails (that migration rolls back). Applied
migrations are recorded in `schema_migrations (id, checksum, applied_at)`;
concurrent runners are excluded by an advisory lock. Migrations 0001/0002
are idempotent (`IF NOT EXISTS`), so recording them on a database where they
were applied manually is safe.

## Case-insensitive balance uniqueness (DB-03)

Migration 0003 adds
`UNIQUE (lower(wallet_address), upper(asset_symbol))` on `user_balances`
(the original case-sensitive index stays for `ON CONFLICT` upsert targets).
If case-variant duplicates already exist, index creation fails and the
migration rolls back. Find them first (counts/keys only):

```sql
SELECT lower(wallet_address) AS wallet, upper(asset_symbol) AS asset, count(*)
FROM user_balances GROUP BY 1, 2 HAVING count(*) > 1;
```

Reconcile by merging rows into one canonical (lowercase wallet, uppercase
asset) row with summed `available`/`locked`/`seeded` under operator review —
never delete a row with a non-zero balance without recording where it went.

## Verifying treasury recovery schema (DB-04)

Metadata-only, read-only checks against the live DB:

```sql
SELECT tablename FROM pg_tables WHERE tablename = 'treasury_sweep_attempts';
SELECT indexname FROM pg_indexes WHERE tablename IN ('treasury_sweep_attempts','keeper_earnings');
SELECT conname FROM pg_constraint
WHERE conrelid = 'keeper_earnings'::regclass AND contype = 'f';
SELECT id, applied_at FROM schema_migrations ORDER BY id;
```

Expect `treasury_sweep_active_scope_idx`, `treasury_sweep_tx_hash_idx`,
`treasury_sweep_status_created_idx`, `keeper_earnings_sweep_claim_idx`, and
the `keeper_earnings.sweep_claim_id` foreign key.

## Force-push (DB-05)

`push-force` has been removed. `drizzle-kit push` is for disposable/dev
databases only; production changes go through reviewed, versioned migrations
above. Rollback = restore from backup / forward-fix migration; there is no
automatic down-migration.
