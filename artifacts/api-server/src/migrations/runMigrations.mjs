// Versioned migration runner (DB-01/DB-02).
//
// Single documented execution path for lib/db/drizzle/*.sql. Fail-closed:
//  - journal entries must exactly match the SQL files on disk (tag + order),
//    otherwise nothing runs;
//  - an already-applied migration whose file checksum changed aborts;
//  - each migration runs in its own transaction and is recorded in
//    schema_migrations only on success;
//  - a session advisory lock prevents concurrent runners.
// It is NOT run automatically at server startup. An operator runs it
// explicitly against a reviewed database (see docs/db-migrations.md).
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOCK_KEY = 727_272_001;

export function checksum(sql) {
  return createHash("sha256").update(sql).digest("hex");
}

export function validateJournal(journal, fileTags) {
  const entries = journal?.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("migration journal has no entries");
  }
  const journalTags = entries.map((e) => e.tag);
  entries.forEach((e, i) => {
    if (e.idx !== i) throw new Error(`migration journal idx ${e.idx} != position ${i} (${e.tag})`);
  });
  const sorted = [...fileTags].sort();
  if (JSON.stringify(journalTags) !== JSON.stringify(sorted)) {
    throw new Error(
      `migration journal/files mismatch: journal=${journalTags.join(",")} files=${sorted.join(",")}`,
    );
  }
  return journalTags;
}

export function splitStatements(sql) {
  return sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function defaultMigrationsDir() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.MIGRATIONS_DIR,
    path.resolve(here, "../../../../lib/db/drizzle"),
    path.resolve(process.cwd(), "lib/db/drizzle"),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      await readdir(dir);
      return dir;
    } catch { /* try next */ }
  }
  throw new Error(`migrations directory not found (tried: ${candidates.join(", ")})`);
}

/**
 * @param {{query:(text:string,params?:unknown[])=>Promise<{rows:any[]}>}} client
 *   A dedicated pg client (not a pool): advisory lock + transactions are
 *   session-scoped.
 * @param {{dir?:string}} [opts]
 * @returns {Promise<{applied:string[], skipped:string[]}>}
 */
export async function runMigrations(client, opts = {}) {
  if (!client || typeof client.query !== "function") {
    throw new Error("runMigrations requires a pg client with query()");
  }
  const dir = opts.dir ?? (await defaultMigrationsDir());
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const journal = JSON.parse(await readFile(path.join(dir, "meta", "_journal.json"), "utf8"));
  const tags = validateJournal(journal, files.map((f) => f.replace(/\.sql$/, "")));

  const migrations = [];
  for (const tag of tags) {
    const sql = await readFile(path.join(dir, `${tag}.sql`), "utf8");
    migrations.push({ tag, sql, sum: checksum(sql) });
  }

  await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         id text PRIMARY KEY,
         checksum text NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const { rows } = await client.query("SELECT id, checksum FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.id, r.checksum]));
    const done = [];
    const skipped = [];
    for (const m of migrations) {
      const prior = applied.get(m.tag);
      if (prior !== undefined) {
        if (prior !== m.sum) {
          throw new Error(`migration ${m.tag} checksum changed after being applied; refusing to continue`);
        }
        skipped.push(m.tag);
        continue;
      }
      await client.query("BEGIN");
      try {
        for (const stmt of splitStatements(m.sql)) await client.query(stmt);
        await client.query("INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)", [m.tag, m.sum]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`migration ${m.tag} failed and was rolled back: ${err?.message ?? err}`);
      }
      done.push(m.tag);
    }
    return { applied: done, skipped };
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  }
}
