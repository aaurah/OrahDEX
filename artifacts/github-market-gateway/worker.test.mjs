import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest, isPublicRead, resetPreviewCache } from "./worker.mjs";

const ORIGIN = "https://aaurah.github.io";
const PAGES_ORIGIN = "https://preview-independent-full-app.orahdex-preview.pages.dev";
const BASE = "https://orahdex-preview-market-data.orahdex.workers.dev";
const request = (path, init = {}, origin = ORIGIN) => new Request(BASE + path, {
  ...init,
  headers: { Origin: origin, ...init.headers },
});

const spotPairs = { result: {
  XBTUSDT: { altname: "XBTUSDT", wsname: "XBT/USDT", status: "online" },
  ETHUSDT: { altname: "ETHUSDT", wsname: "ETH/USDT", status: "online" },
  BADUSDT: { altname: "BADUSDT", wsname: "BAD/USDT", status: "cancel_only" },
} };
const spotTickers = { result: {
  XBTUSDT: {
    c: ["65000.00", "0.01"], o: "64900.00", h: ["66000.00", "66000.00"],
    l: ["64000.00", "64000.00"], v: ["15.00000000", "20.00000000"],
    p: ["65000.00", "65000.00"],
  },
  ETHUSDT: {
    c: ["3500.00", "0.01"], o: "3400.00", h: ["3600.00", "3600.00"],
    l: ["3300.00", "3300.00"], v: ["3.00000000", "3.00000000"],
    p: ["3500.00", "3500.00"],
  },
} };
const candleRows = [
  [1796608800, "65000", "66000", "64000", "65500", "65200", "12.50", 20],
  [1796612400, "65500", "67000", "65000", "66000", "65800", "13.50", 24],
];
const fixtures = async url => {
  const parsed = new URL(url);
  if (parsed.pathname === "/0/public/Time") return Response.json({ error: [], result: { unixtime: 1796610000 } });
  if (parsed.pathname === "/0/public/AssetPairs") return Response.json(spotPairs);
  if (parsed.pathname === "/0/public/Ticker" && !parsed.search) return Response.json(spotTickers);
  if (parsed.pathname === "/0/public/Ticker") return Response.json({ result: { XBTUSDT: spotTickers.result.XBTUSDT }, error: [] });
  if (parsed.pathname === "/0/public/OHLC") return Response.json({
    error: [], result: { XBTUSDT: candleRows, last: 1796616000 },
  });
  if (parsed.pathname === "/0/public/Trades") return Response.json({
    error: [], result: { XBTUSDT: [["65000", "0.01", 1796610000, "b", "l", "", 12]], last: "12" },
  });
  return new Response("not found", { status: 404 });
};

test("public spot listings contain verified Kraken quotes only", async () => {
  resetPreviewCache();
  const spot = await handleRequest(request("/api/markets?type=spot&limit=10"), fixtures, 11_000);
  const spotRows = await spot.json();
  assert.equal(spot.status, 200);
  assert.equal(spot.headers.get("X-Market-Source"), "kraken-public-spot-24h");
  assert.deepEqual(spotRows.map(row => row.symbol), ["BTC/USDT", "ETH/USDT"]);
  assert.equal(spotRows[0].lastPrice, "65000.00");
  assert.equal(spotRows[0].volume24h, "1300000");
  assert.equal(spotRows[0].volumeSource, "24h base volume × 24h volume-weighted average price");
  assert.equal(spotRows[0].source, "kraken-spot-24h");
  assert.equal(spotRows[0].priceChange24h, "100");
  assert.equal(typeof spotRows[0].priceChangePercent24h, "number");
  assert.equal((await handleRequest(request("/api/markets?type=futures"), fixtures, 22_000)).status, 501);
});

test("catalog and search endpoints return paged real listings with a source label", async () => {
  resetPreviewCache();
  const count = await handleRequest(request("/api/markets/count"), fixtures, 18_000);
  const countBody = await count.json();
  assert.equal(countBody.count, 2);
  assert.equal(countBody.source, "kraken-public-spot-listings");

  const search = await handleRequest(request("/api/markets/search?q=BTC&limit=2"), fixtures, 28_000);
  const searchBody = await search.json();
  assert.equal(searchBody.total, 1);
  assert.deepEqual(searchBody.items.map(row => row.symbol), ["BTC/USDT"]);
  assert.equal(searchBody.hasMore, false);

  const unsupported = await handleRequest(request("/api/markets/catalog?sources=simpleswap"), fixtures, 38_000);
  assert.equal(unsupported.status, 501);
  assert.match((await unsupported.json()).error, /no verified data/i);
});

test("real provider candles are normalized and disclose their exact source", async () => {
  resetPreviewCache();
  const response = await handleRequest(
    request("/api/markets/BTC%2FUSDT/candles?interval=1h&limit=2"),
    fixtures,
    33_000,
  );
  const rows = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-Candle-Source"), "kraken-spot-public-ohlc-1h");
  assert.equal(response.headers.get("Access-Control-Expose-Headers").includes("X-Candle-Source"), true);
  assert.deepEqual(rows[0], {
    time: 1796608800, open: 65000, high: 66000, low: 64000, close: 65500, volume: 12.5,
  });

  const threeMinute = await handleRequest(request("/api/markets/BTC%2FUSDT/candles?interval=3m"), fixtures, 44_000);
  assert.equal(threeMinute.headers.get("X-Candle-Source"), "kraken-spot-public-ohlc-1m-aggregated-3m");
  assert.equal((await threeMinute.json()).length, 2);
  const unsupported = await handleRequest(request("/api/markets/BTC%2FUSDT/candles?interval=1M"), fixtures, 45_000);
  assert.equal(unsupported.status, 501);
});

test("real aggregate trades and live tickers are labelled, without exposing an order book", async () => {
  resetPreviewCache();
  const trades = await handleRequest(request("/api/markets/BTC%2FUSDT/trades?limit=5"), fixtures, 55_000);
  assert.equal((await trades.json())[0].source, "kraken-spot-public-trades");
  const ticker = await handleRequest(request("/api/markets/BTC%2FUSDT/ticker"), fixtures, 66_000);
  assert.equal((await ticker.json()).lastPrice, "65000.00");
  const deniedBook = await handleRequest(request("/api/markets/BTC%2FUSDT/orderbook"), async () => {
    throw new Error("Order book route must never contact an upstream.");
  }, 77_000);
  assert.equal(deniedBook.status, 501);
  assert.match((await deniedBook.json()).error, /does not provide an order book/i);
});

test("unsupported data, invalid ranges and provider failure stay explicit", async () => {
  resetPreviewCache();
  assert.equal((await handleRequest(request("/api/markets?type=swap"), fixtures, 88_000)).status, 400);
  assert.equal((await handleRequest(request("/api/markets/BTC%2FUSDT/candles?limit=0"), fixtures, 99_000)).status, 400);
  const failed = await handleRequest(request("/api/markets/BTC%2FUSDT/candles"), async () =>
    new Response("unavailable", { status: 503 }), 111_000);
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).readOnly, true);
});

test("health is read-only and reports the actual market source", async () => {
  resetPreviewCache();
  const response = await handleRequest(request("/api/health"), fixtures, 122_000);
  const health = await response.json();
  assert.equal(response.status, 200);
  assert.equal(health.readOnly, true);
  assert.equal(health.sources.spot, "Kraken public spot market data");
  assert.equal(health.database, "not used for static market preview");
});

test("GitHub Pages and isolated Cloudflare branch previews may read; other origins and credentials may not", async () => {
  resetPreviewCache();
  for (const origin of [ORIGIN, PAGES_ORIGIN]) {
    const response = await handleRequest(request("/api/markets?limit=1", {}, origin), fixtures, origin === ORIGIN ? 133_000 : 144_000);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
    assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
  }
  let upstreamCalls = 0;
  for (const req of [
    request("/api/orders"),
    request("/api/markets/BTC%2FUSDT/orderbook"),
    request("/api/markets", { method: "POST" }),
    request("/api/markets", { headers: { Authorization: "Bearer user" } }),
    request("/api/markets", {}, "https://untrusted.example"),
  ]) {
    const response = await handleRequest(req, async () => {
      upstreamCalls++;
      return Response.json({});
    }, 155_000);
    assert.ok(response.status >= 400);
  }
  assert.equal(upstreamCalls, 0);
});

test("only an explicitly allowed public route is considered a preview read", () => {
  assert.equal(isPublicRead("/api/markets/BTC%2FUSDT/candles"), true);
  assert.equal(isPublicRead("/api/orders"), false);
  assert.equal(isPublicRead("/api/admin/users"), false);
});
