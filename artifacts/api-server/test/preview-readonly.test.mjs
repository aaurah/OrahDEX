import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import {
  createReadOnlyPreviewApp,
  createLocalMarketFetcher,
  getPreviewOllamaReadiness,
  isAllowedPreviewPath,
  validatePreviewDatabaseUrl,
} from "../preview-readonly.mjs";
import { probeStatic, startIndependentPreview } from "../preview-supervisor.mjs";

const previewUrl = "postgresql://orahdex_preview:preview-only-password-0123456789-abcdef@127.0.0.1:5432/orahdex_preview?sslmode=disable";

function fakePool({ online = true } = {}) {
  const values = new Map();
  const calls = [];
  return {
    values,
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (!online) throw new Error("database unavailable");
      if (sql.includes("SELECT 1")) return { rows: [{ "?column?": 1 }] };
      if (sql.includes("SELECT json_body")) {
        const key = params[0];
        return values.has(key) ? { rows: [values.get(key)] } : { rows: [] };
      }
      if (sql.includes("INSERT INTO orahdex_preview_market_cache")) {
        values.set(params[0], { json_body: JSON.parse(params[1]), data_source: params[2], fetched_at: params[3] });
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

async function withServer(app, run) {
  const server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

test("database URL validator accepts only a dedicated local preview database", () => {
  assert.equal(validatePreviewDatabaseUrl(previewUrl).pathname, "/orahdex_preview");
  for (const invalid of [
    "",
    "postgresql://u:p@example.com:5432/orahdex_preview",
    "postgresql://u:p@127.0.0.1:5432/production",
    "postgresql://other_user:preview-only-password-0123456789-abcdef@localhost/orahdex_preview",
    "postgresql://orahdex_preview:short@localhost/orahdex_preview",
    "https://example.com",
  ]) {
    assert.throws(() => validatePreviewDatabaseUrl(invalid));
  }
});

test("read allowlist admits public market reads only and rejects financial writes", () => {
  assert.equal(isAllowedPreviewPath("/api/markets?limit=1"), true);
  assert.equal(isAllowedPreviewPath("/api/markets/BTC%2FUSDT/candles"), true);
  assert.equal(isAllowedPreviewPath("/api/orders"), false);
  assert.equal(isAllowedPreviewPath("/api/markets/BTC%2FUSDT/orderbook"), false);
  assert.equal(isAllowedPreviewPath("/api/admin/users"), false);
  assert.equal(isAllowedPreviewPath("/api/markets", "POST"), false);
});

test("market reads use the public upstream and a short PostgreSQL cache", async () => {
  const pool = fakePool();
  let upstreamCalls = 0;
  const app = createReadOnlyPreviewApp({
    pool,
    clock: () => 1_796_611_312_000,
    fetcher: async url => {
      upstreamCalls++;
      assert.equal(new URL(url).hostname, "orahdex-preview-market-data.orahdex.workers.dev");
      return Response.json([{ symbol: "BTC/USDT", lastPrice: 65000 }], {
        headers: { "X-Market-Source": "kraken-public-spot-24h" },
      });
    },
  });
  await withServer(app, async base => {
    const first = await fetch(`${base}/api/markets?limit=1`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-market-source"), "kraken-public-spot-24h");
    assert.deepEqual(await first.json(), [{ symbol: "BTC/USDT", lastPrice: 65000 }]);
    const second = await fetch(`${base}/api/markets?limit=1`);
    assert.deepEqual(await second.json(), [{ symbol: "BTC/USDT", lastPrice: 65000 }]);
    assert.equal(upstreamCalls, 1);
    assert.equal(pool.values.size, 1);
  });
});

test("Termux preview resolves its market-data adapter locally without Cloudflare", async () => {
  const pool = fakePool();
  const upstreamHosts = [];
  const fetcher = createLocalMarketFetcher(async input => {
    const url = new URL(input);
    upstreamHosts.push(url.hostname);
    if (url.pathname.endsWith("/Time")) {
      return Response.json({ error: [], result: { unixtime: 1_796_611_312 } });
    }
    if (url.pathname.endsWith("/AssetPairs")) {
      return Response.json({ error: [], result: {
        XXBTZUSD: { altname: "XBTUSD", wsname: "XBT/USD", status: "online" },
      } });
    }
    if (url.pathname.endsWith("/Ticker")) {
      return Response.json({ error: [], result: {
        XXBTZUSD: {
          c: ["65000"], o: "64000", h: ["66000", "67000"],
          l: ["63000", "62000"], v: ["1", "2"], p: ["64000", "65000"],
        },
      } });
    }
    throw new Error(`Unexpected upstream path: ${url.pathname}`);
  });
  const app = createReadOnlyPreviewApp({ pool, fetcher });
  await withServer(app, async base => {
    const response = await fetch(`${base}/api/markets?limit=1`);
    assert.equal(response.status, 200);
    const markets = await response.json();
    assert.equal(markets[0].symbol, "BTC/USD");
    assert.equal(markets[0].lastPrice, "65000");
    assert.ok(upstreamHosts.length > 0);
    assert.ok(upstreamHosts.every(host => host === "api.kraken.com"));
    assert.ok(!upstreamHosts.includes("orahdex-preview-market-data.orahdex.workers.dev"));
  });
});

test("optional Ollama readiness only probes loopback and reports installed models", async () => {
  let probes = 0;
  const readiness = await getPreviewOllamaReadiness({
    probe: true,
    baseUrl: "http://127.0.0.1:11434",
    selectedModel: "qwen3:8b",
    fetcher: async input => {
      probes++;
      assert.equal(new URL(input).origin, "http://127.0.0.1:11434");
      assert.equal(new URL(input).pathname, "/api/tags");
      return Response.json({ models: [{ name: "qwen3:8b" }, { name: "other:latest" }] });
    },
  });
  assert.equal(readiness.status, "ready");
  assert.equal(readiness.ready, true);
  assert.deepEqual(readiness.installedModels, ["qwen3:8b", "other:latest"]);

  const blocked = await getPreviewOllamaReadiness({
    probe: true,
    baseUrl: "https://ollama.example.com",
    fetcher: async () => { probes++; throw new Error("must not request remote hosts"); },
  });
  assert.equal(blocked.status, "loopback_only");
  assert.equal(probes, 1);
  assert.equal((await getPreviewOllamaReadiness()).status, "not_requested");
});

test("writes, credentials, order books and stale data are never passed through", async () => {
  const pool = fakePool();
  let upstreamCalls = 0;
  const app = createReadOnlyPreviewApp({
    pool,
    fetcher: async () => {
      upstreamCalls++;
      return new Response("unavailable", { status: 503 });
    },
  });
  await withServer(app, async base => {
    const blocked = await Promise.all([
      fetch(`${base}/api/orders`),
      fetch(`${base}/api/markets`, { method: "POST" }),
      fetch(`${base}/api/markets/BTC%2FUSDT/orderbook`),
      fetch(`${base}/api/markets`, { headers: { Authorization: "Bearer not-forwarded" } }),
    ]);
    assert.ok(blocked.every(response => response.status >= 400));
    assert.equal(upstreamCalls, 0);
    const unavailable = await fetch(`${base}/api/markets?limit=1`);
    assert.equal(unavailable.status, 503);
    const body = await unavailable.json();
    assert.match(body.error, /provider unavailable/i);
    assert.equal("data" in body, false);
    assert.equal(upstreamCalls, 1);
  });
});

test("local database and market provider health are reported separately", async () => {
  const pool = fakePool();
  const app = createReadOnlyPreviewApp({
    pool,
    clock: () => 1_796_611_312_000,
    fetcher: async url => {
      assert.equal(new URL(url).pathname, "/api/health");
      return Response.json({ status: "ok", readOnly: true });
    },
  });
  await withServer(app, async base => {
    const ping = await fetch(`${base}/api/ping`);
    assert.equal(ping.status, 204);
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.readOnly, true);
    assert.deepEqual(body.database, { status: "ok", name: "orahdex_preview", local: true });
  });

  const downApp = createReadOnlyPreviewApp({ pool: fakePool({ online: false }) });
  await withServer(downApp, async base => {
    assert.equal((await fetch(`${base}/api/ping`)).status, 503);
    assert.equal((await fetch(`${base}/api/markets`)).status, 503);
  });
});

test("supervisor rejects production databases and static readiness requires HTTP 200", async () => {
  assert.throws(() => startIndependentPreview({
    env: { PREVIEW_DATABASE_URL: "postgresql://user:secret@example.com/prod", PREVIEW_API_PORT: "8080", PREVIEW_WEB_PORT: "20180" },
  }));
  const server = http.createServer((_req, res) => { res.writeHead(200); res.end("{}"); })
    .listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    assert.equal(await probeStatic(server.address().port, 100), true);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
