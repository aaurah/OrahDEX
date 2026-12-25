import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runMigrations, validateJournal, checksum } from "../src/migrations/runMigrations.mjs";

const repoDrizzle = new URL("../../../lib/db/drizzle/", import.meta.url);

test("DB-01: journal exactly matches SQL files on disk", async () => {
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(repoDrizzle)).filter((f) => f.endsWith(".sql")).sort();
  const journal = JSON.parse(await readFile(new URL("meta/_journal.json", repoDrizzle), "utf8"));
  const tags = validateJournal(journal, files.map((f) => f.replace(/\.sql$/, "")));
  assert.deepEqual(tags, [
    "0001_trade_execution_events",
    "0002_treasury_sweep_recovery",
    "0003_user_balances_case_insensitive_unique",
    "0004_provider_swap_intents",
  ]);
});

test("provider swap intent migration is additive and never deletes or alters existing objects", async () => {
  const sql = await readFile(new URL("../../../lib/db/drizzle/0004_provider_swap_intents.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "provider_swap_intents"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "provider_swap_intent_events"/);
  assert.doesNotMatch(sql, /\b(?:ALTER|DROP|DELETE|TRUNCATE)\b/i);
});

test("DB-01: journal mismatch fails closed", () => {
  assert.throws(
    () => validateJournal({ entries: [{ idx: 0, tag: "0000_missing" }] }, ["0001_x"]),
    /mismatch/,
  );
});

async function fixtureDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "orahdex-mig-"));
  await mkdir(path.join(dir, "meta"));
  await writeFile(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id int);\n--> statement-breakpoint\nCREATE INDEX a_idx ON a(id);");
  await writeFile(path.join(dir, "0002_b.sql"), "CREATE TABLE b (id int);");
  await writeFile(path.join(dir, "meta", "_journal.json"), JSON.stringify({
    version: "7", dialect: "postgresql",
    entries: [
      { idx: 0, version: "7", when: 1, tag: "0001_a", breakpoints: true },
      { idx: 1, version: "7", when: 2, tag: "0002_b", breakpoints: true },
    ],
  }));
  return dir;
}

function fakeClient(applied = []) {
  const calls = [];
  return {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      if (text.startsWith("SELECT id, checksum")) return { rows: applied };
      return { rows: [] };
    },
  };
}

test("DB-02: runner applies in order, transactionally, records checksums", async () => {
  const dir = await fixtureDir();
  const client = fakeClient();
  const result = await runMigrations(client, { dir });
  assert.deepEqual(result, { applied: ["0001_a", "0002_b"], skipped: [] });
  const texts = client.calls.map((c) => c.text);
  assert.ok(texts[0].includes("pg_advisory_lock"));
  assert.equal(texts.filter((t) => t === "BEGIN").length, 2);
  assert.equal(texts.filter((t) => t === "COMMIT").length, 2);
  assert.ok(texts.at(-1).includes("pg_advisory_unlock"));
  const inserts = client.calls.filter((c) => c.text.startsWith("INSERT INTO schema_migrations"));
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0].params[1], checksum(await readFile(path.join(dir, "0001_a.sql"), "utf8")));
});

test("DB-02: already-applied skipped; changed checksum aborts", async () => {
  const dir = await fixtureDir();
  const sqlA = await readFile(path.join(dir, "0001_a.sql"), "utf8");
  const ok = fakeClient([{ id: "0001_a", checksum: checksum(sqlA) }]);
  assert.deepEqual(await runMigrations(ok, { dir }), { applied: ["0002_b"], skipped: ["0001_a"] });
  const bad = fakeClient([{ id: "0001_a", checksum: "deadbeef" }]);
  await assert.rejects(() => runMigrations(bad, { dir }), /checksum changed/);
});

test("DB-02: statement failure rolls back and throws", async () => {
  const dir = await fixtureDir();
  const client = fakeClient();
  const orig = client.query.bind(client);
  client.query = async (text, params) => {
    if (text.includes("CREATE TABLE b")) throw new Error("boom");
    return orig(text, params);
  };
  await assert.rejects(() => runMigrations(client, { dir }), /0002_b failed and was rolled back/);
  assert.ok(client.calls.some((c) => c.text === "ROLLBACK"));
});

test("DB-03/DB-05: CI unique index migration exists; push-force removed", async () => {
  const sql = await readFile(new URL("0003_user_balances_case_insensitive_unique.sql", repoDrizzle), "utf8");
  assert.match(sql, /lower\("wallet_address"\), upper\("asset_symbol"\)/);
  const pkg = JSON.parse(await readFile(new URL("../../../lib/db/package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["push-force"], undefined);
});
