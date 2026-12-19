/**
 * Operator tool: seed SimpleSwap pair rows into the markets table from a
 * public OrahDEX markets catalog (default https://orahdex.com/api/markets).
 *
 * Why: syncSSPairs() skips silently when SIMPLESWAP_API_KEY is not
 * configured, so a fresh/preview database shows only spot+futures pairs
 * (~3.8k) and every chain tab is missing the ~64k SimpleSwap pairs
 * (e.g. A8/ETH on the ETH tab). This seeds the pair catalog from public
 * data — no provider key, no production secrets, no balances touched.
 *
 * Dry-run by default: fetches and reports counts only. Writes require
 * --confirm-seed-simpleswap-pairs and DATABASE_URL in the environment.
 * Inserts use ON CONFLICT (symbol) DO NOTHING, so reruns are idempotent
 * and existing rows (prices, pinned flags) are never overwritten.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export const CONFIRMATION_FLAG = "--confirm-seed-simpleswap-pairs";
export const DEFAULT_CATALOG_URL = "https://orahdex.com/api/markets";

const SYMBOL_RE = /^[A-Z0-9]{1,12}\/[A-Z0-9]{1,12}$/;

/** Keep only well-formed SimpleSwap rows from a public markets payload. */
export function selectSimpleSwapPairs(payload) {
  if (!Array.isArray(payload)) {
    throw new Error("Catalog payload must be a JSON array of markets.");
  }
  const seen = new Set();
  const rows = [];
  for (const m of payload) {
    if (!m || m.type !== "simpleswap") continue;
    const symbol = String(m.symbol ?? "");
    const baseAsset = String(m.baseAsset ?? "");
    const quoteAsset = String(m.quoteAsset ?? "");
    if (!SYMBOL_RE.test(symbol)) continue;
    if (symbol !== `${baseAsset}/${quoteAsset}`) continue;
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? String(n) : "0";
    };
    // Price-change fields are signed; clamping negatives to 0 lied.
    const signed = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? String(n) : "0";
    };
    rows.push({
      symbol,
      baseAsset,
      quoteAsset,
      lastPrice: num(m.lastPrice),
      priceChange24h: signed(m.priceChange24h),
      priceChangePercent24h: signed(m.priceChangePercent24h),
      volume24h: num(m.volume24h),
      high24h: num(m.high24h),
      low24h: num(m.low24h),
    });
  }
  return rows;
}

export async function seedSimpleSwapPairs({ pool, rows, confirmed = false, expectedDatabaseName = null }) {
  if (!Array.isArray(rows)) throw new Error("rows must be an array.");
  if (!confirmed) return { candidates: rows.length, inserted: 0, dryRun: true };
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  const client = await pool.connect();
  try {
    // One transaction: a failed chunk must not leave a half-seeded catalog.
    await client.query("BEGIN");
    if (expectedDatabaseName) {
      const { rows: idRows } = await client.query("SELECT current_database() AS db");
      if (idRows[0]?.db !== expectedDatabaseName) {
        throw new Error(
          `Database identity mismatch: connected to "${idRows[0]?.db}", expected "${expectedDatabaseName}". Refusing to seed.`,
        );
      }
    }
    let inserted = 0;
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const values = [];
      const params = [];
      chunk.forEach((m, j) => {
        const b = j * 10;
        values.push(
          `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10})`,
        );
        params.push(
          m.symbol, m.baseAsset, m.quoteAsset, m.lastPrice,
          m.priceChange24h, m.priceChangePercent24h, m.volume24h,
          m.high24h, m.low24h, "simpleswap",
        );
      });
      const result = await client.query(
        `INSERT INTO markets(symbol,base_asset,quote_asset,last_price,price_change_24h,price_change_percent_24h,volume_24h,high_24h,low_24h,type) VALUES ${values.join(",")} ON CONFLICT (symbol) DO NOTHING`,
        params,
      );
      inserted += result.rowCount ?? 0;
    }
    await client.query("COMMIT");
    return { candidates: rows.length, inserted, dryRun: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function main(argv) {
  const confirmed = argv.includes(CONFIRMATION_FLAG);
  const urlArg = argv.find((a) => a.startsWith("--catalog-url="));
  const catalogUrl = urlArg ? urlArg.slice("--catalog-url=".length) : DEFAULT_CATALOG_URL;
  // Allowlist catalog hosts: an arbitrary https URL is operator SSRF /
  // price-poisoning surface (seeded last_price rows are inserted verbatim).
  const ALLOWED_CATALOG_HOSTS = new Set(["orahdex.com", "www.orahdex.com", "orahweb.com", "www.orahweb.com"]);
  let parsedCatalog;
  try { parsedCatalog = new URL(catalogUrl); } catch { throw new Error("--catalog-url must be a valid https URL."); }
  if (parsedCatalog.protocol !== "https:" || !ALLOWED_CATALOG_HOSTS.has(parsedCatalog.hostname)) {
    throw new Error(`--catalog-url host must be one of: ${[...ALLOWED_CATALOG_HOSTS].join(", ")}`);
  }
  const res = await fetch(catalogUrl, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Catalog fetch failed: HTTP ${res.status}`);
  const rows = selectSimpleSwapPairs(await res.json());
  if (!confirmed) {
    console.log(JSON.stringify({ dryRun: true, catalogUrl, candidates: rows.length }));
    console.log(`Re-run with ${CONFIRMATION_FLAG} and DATABASE_URL set to insert.`);
    return;
  }
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set in the environment to write.");
  }
  const dbArg = argv.find((a) => a.startsWith("--expected-database-name="));
  const expectedDatabaseName = dbArg ? dbArg.slice("--expected-database-name=".length) : "";
  if (!expectedDatabaseName) {
    throw new Error("--expected-database-name=<db> is required to write (DB identity check).");
  }
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const out = await seedSimpleSwapPairs({ pool, rows, confirmed, expectedDatabaseName });
    console.log(JSON.stringify({ ...out, catalogUrl }));
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
