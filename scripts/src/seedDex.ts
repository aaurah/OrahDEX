import { db } from "@workspace/db";
import { marketsTable } from "@workspace/db/schema";

// Re-audit 18 (R18-3): this script WIPES the markets catalog and inserts
// fake seed prices. Dry-run by default; a confirmed run requires
// --confirm-seed-dex plus --expected-database <name> matching the
// DATABASE_URL database name, so invoking it in a shell with prod env
// deletes nothing. Database name only is compared/printed, never the URL.
function parseSeedArgs(argv: string[]) {
  let confirm = false;
  let expectedDatabase: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--confirm-seed-dex") confirm = true;
    else if (argv[i] === "--expected-database") expectedDatabase = argv[++i];
    else throw new Error(`Unknown argument ${argv[i]}`);
  }
  if (confirm && !expectedDatabase) {
    throw new Error("--confirm-seed-dex requires --expected-database <name> from the dry-run");
  }
  if (!confirm && expectedDatabase !== undefined) {
    throw new Error("--expected-database is only valid with --confirm-seed-dex");
  }
  return { confirm, expectedDatabase };
}

function databaseNameFromEnv(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const name = new URL(url).pathname.replace(/^\//, "");
  if (!name) throw new Error("DATABASE_URL has no database name");
  return name;
}

const BSV_ETH_PRICE = 55.42 / 3415; // ≈ 0.016228 ETH per BSV
const SPOT_MARKETS = [
  { symbol: "BSV/USDT",  base: "BSV",  quote: "USDT", price: 55.42,          change: 0, changeP: 0, vol: 18500000,    high: 55.42,          low: 55.42,          mcap: 1080000000 },
  { symbol: "BSV/ETH",   base: "BSV",  quote: "ETH",  price: BSV_ETH_PRICE,  change: 0, changeP: 0, vol: 5420000,     high: BSV_ETH_PRICE,  low: BSV_ETH_PRICE,  mcap: null },
  { symbol: "BTC/USDT",  base: "BTC",  quote: "USDT", price: 65234.50,       change: 0, changeP: 0, vol: 1240000000,  high: 65234.50,       low: 65234.50,       mcap: 1280000000000 },
  { symbol: "ETH/USDT",  base: "ETH",  quote: "USDT", price: 3198.70,        change: 0, changeP: 0, vol: 420000000,   high: 3198.70,        low: 3198.70,        mcap: 384000000000 },
  { symbol: "SOL/USDT",  base: "SOL",  quote: "USDT", price: 148.32,         change: 0, changeP: 0, vol: 58000000,    high: 148.32,         low: 148.32,         mcap: 68000000000 },
  { symbol: "XRP/USDT",  base: "XRP",  quote: "USDT", price: 0.5234,         change: 0, changeP: 0, vol: 95000000,    high: 0.5234,         low: 0.5234,         mcap: 29000000000 },
  { symbol: "BNB/USDT",  base: "BNB",  quote: "USDT", price: 412.80,         change: 0, changeP: 0, vol: 120000000,   high: 412.80,         low: 412.80,         mcap: 62000000000 },
  { symbol: "ADA/USDT",  base: "ADA",  quote: "USDT", price: 0.4521,         change: 0, changeP: 0, vol: 28000000,    high: 0.4521,         low: 0.4521,         mcap: 16000000000 },
];

const FUTURES_MARKETS = [
  { symbol: "BSV/USDT-PERP", base: "BSV", quote: "USDT", price: 55.38,    change: 0, changeP: 0, vol: 45000000,    high: 55.38,    low: 55.38 },
  { symbol: "BTC/USDT-PERP", base: "BTC", quote: "USDT", price: 65220.00, change: 0, changeP: 0, vol: 3800000000,  high: 65220.00, low: 65220.00 },
  { symbol: "ETH/USDT-PERP", base: "ETH", quote: "USDT", price: 3196.50,  change: 0, changeP: 0, vol: 1100000000,  high: 3196.50,  low: 3196.50 },
];

async function seed() {
  const { confirm, expectedDatabase } = parseSeedArgs(process.argv.slice(2));
  const databaseName = databaseNameFromEnv();

  const allMarkets = [
    ...SPOT_MARKETS.map((m) => ({
      symbol: m.symbol,
      baseAsset: m.base,
      quoteAsset: m.quote,
      lastPrice: m.price.toString(),
      priceChange24h: m.change.toString(),
      priceChangePercent24h: m.changeP.toString(),
      volume24h: m.vol.toString(),
      high24h: m.high.toString(),
      low24h: m.low.toString(),
      marketCap: m.mcap?.toString() || null,
      status: "active",
      type: "spot",
      minOrderSize: "0.00000001",
      maxOrderSize: "1000000",
      tickSize: m.price > 100 ? "0.01" : m.price > 1 ? "0.0001" : "0.00000001",
      makerFee: "0.001",
      takerFee: "0.001",
    })),
    ...FUTURES_MARKETS.map((m) => ({
      symbol: m.symbol,
      baseAsset: m.base,
      quoteAsset: m.quote,
      lastPrice: m.price.toString(),
      priceChange24h: m.change.toString(),
      priceChangePercent24h: m.changeP.toString(),
      volume24h: m.vol.toString(),
      high24h: m.high.toString(),
      low24h: m.low.toString(),
      marketCap: null,
      status: "active",
      type: "futures",
      minOrderSize: "0.001",
      maxOrderSize: "10000",
      tickSize: m.price > 100 ? "0.01" : "0.0001",
      makerFee: "0.0002",
      takerFee: "0.0005",
    })),
  ];

  if (!confirm) {
    console.log(`DRY-RUN: would DELETE all markets and insert ${allMarkets.length} seed markets (fake prices) into database "${databaseName}".`);
    console.log(`Re-run with --confirm-seed-dex --expected-database ${databaseName} to seed. Nothing deleted.`);
    process.exit(0);
  }
  if (expectedDatabase !== databaseName) {
    throw new Error(`--expected-database ${expectedDatabase} does not match DATABASE_URL database "${databaseName}". Refusing to wipe.`);
  }
  console.log(`Seeding DEX markets into database "${databaseName}" (wiping existing catalog)...`);
  await db.delete(marketsTable);
  await db.insert(marketsTable).values(allMarkets);

  console.log(`Seeded ${allMarkets.length} markets (TOKEN/BSV/BTC fake pairs removed)`);
  process.exit(0);
}

seed().catch((e) => {
  console.error(e);
  process.exit(1);
});
