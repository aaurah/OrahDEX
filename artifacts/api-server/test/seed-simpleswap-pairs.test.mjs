import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selectSimpleSwapPairs,
  seedSimpleSwapPairs,
} from "../scripts/seed-simpleswap-pairs.mjs";

const payload = [
  { symbol: "A8/ETH", baseAsset: "A8", quoteAsset: "ETH", type: "simpleswap", lastPrice: 0.0000012, volume24h: 0 },
  { symbol: "BTC/USDT", baseAsset: "BTC", quoteAsset: "USDT", type: "spot", lastPrice: 100000 },
  { symbol: "A8/ETH", baseAsset: "A8", quoteAsset: "ETH", type: "simpleswap", lastPrice: 9 },
  { symbol: "BAD", baseAsset: "BAD", quoteAsset: "ETH", type: "simpleswap", lastPrice: 1 },
  { symbol: "X/ETH", baseAsset: "Y", quoteAsset: "ETH", type: "simpleswap", lastPrice: 1 },
  { symbol: "NEG/ETH", baseAsset: "NEG", quoteAsset: "ETH", type: "simpleswap", lastPrice: -5 },
];

test("selects only well-formed unique simpleswap pairs (A8/ETH kept)", () => {
  const rows = selectSimpleSwapPairs(payload);
  assert.deepEqual(rows.map((r) => r.symbol), ["A8/ETH", "NEG/ETH"]);
  assert.equal(rows[0].lastPrice, "0.0000012");
  assert.equal(rows[1].lastPrice, "0"); // negative price clamped, pair still listed
  assert.throws(() => selectSimpleSwapPairs({}), /array/);
});

test("dry-run writes nothing; confirmed inserts on-conflict-nothing chunks", async () => {
  const rows = selectSimpleSwapPairs(payload);
  const dry = await seedSimpleSwapPairs({ pool: null, rows, confirmed: false });
  assert.deepEqual(dry, { candidates: 2, inserted: 0, dryRun: true });

  const queries = [];
  const pool = {
    async connect() {
      return {
        async query(sql, params) {
          queries.push({ sql, params });
          return { rowCount: 2 };
        },
        release() {},
      };
    },
  };
  const out = await seedSimpleSwapPairs({ pool, rows, confirmed: true });
  assert.equal(out.inserted, 2);
  // Single transaction around the chunked inserts (F-10).
  assert.deepEqual(queries.map((q) => q.sql.split(" ")[0]), ["BEGIN", "INSERT", "COMMIT"]);
  assert.match(queries[1].sql, /ON CONFLICT \(symbol\) DO NOTHING/);
  assert.ok(queries[1].params.includes("A8/ETH"));
  assert.ok(queries[1].params.includes("simpleswap"));
});
