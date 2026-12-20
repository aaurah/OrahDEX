// Typed wrapper around the migration runner core (runMigrations.mjs).
// Not invoked at startup: operators run it explicitly — see
// docs/db-migrations.md. DB-02: previously this was a no-op TODO stub.
// @ts-expect-error plain-JS core module, typed via the declaration below
import { runMigrations as run } from "./runMigrations.mjs";

export interface MigrationClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export async function runMigrations(
  client: MigrationClient,
  opts?: { dir?: string },
): Promise<{ applied: string[]; skipped: string[] }> {
  return run(client, opts);
}
