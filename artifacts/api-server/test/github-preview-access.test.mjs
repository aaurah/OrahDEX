import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";
import express from "express";
import cors from "cors";

const source = await readFile(new URL("../src/lib/githubPreviewAccess.ts", import.meta.url), "utf8");
const compiled = await transform(source, { loader: "ts", format: "cjs" });
const module = { exports: {} };
vm.runInNewContext(compiled.code, { module, exports: module.exports, Set,
  require: name => { if (name === "cors") return cors; throw new Error(name); } });
const { isGithubPreviewRead, githubPreviewAccess, GITHUB_PREVIEW_ORIGIN } = module.exports;

test("preview permits only public market and status reads", () => {
  for (const path of ["/api/health", "/api/markets", "/api/markets/count",
    "/api/markets/A8%2FETH/ticker", "/api/markets/A8%2FETH/orderbook",
    "/api/markets/A8%2FETH/candles", "/api/markets/A8%2FETH/trades",
    "/api/trading/readiness", "/api/order-engine/status", "/api/prices", "/api/dex/prices",
    "/api/letsexchange/pairs", "/api/simpleswap/pairs", "/api/letsexchange/currencies",
    "/api/simpleswap/currencies", "/api/coins/all-sources", "/api/tokens/logo/ETH"]) {
    assert.equal(isGithubPreviewRead(path, "GET"), true, path);
    assert.equal(isGithubPreviewRead(path, "HEAD"), true, path);
    assert.equal(isGithubPreviewRead(path, "POST"), false, path);
  }
});

test("private, financial, nested and spoofed routes remain blocked", () => {
  for (const path of ["/api/orders", "/api/admin/health", "/api/wallet/balance",
    "/api/handcash/profile", "/api/handcash/pay", "/api/orders/123/cancel",
    "/api/markets/A8%2FETH/cancel", "/api/markets/../../admin/health",
    "/api/trading/readiness/execute", "/api/health/private"]) {
    assert.equal(isGithubPreviewRead(path, "GET"), false, path);
  }
});

test("real middleware returns precise non-credentialed CORS and rejects mutations and auth", async () => {
  const app = express();
  app.use(githubPreviewAccess);
  app.use((_req, res) => res.json({ publicData: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/api/health", "/api/markets", "/api/trading/readiness?symbol=A8%2FETH&walletChainId=1", "/api/order-engine/status?symbol=A8%2FETH&walletChainId=1"]) {
      const res = await fetch(base + path, { headers: { Origin: GITHUB_PREVIEW_ORIGIN } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("access-control-allow-origin"), GITHUB_PREVIEW_ORIGIN);
      assert.equal(res.headers.get("access-control-allow-credentials"), null);
      assert.match(res.headers.get("vary"), /Origin/);
    }
    const options = await fetch(base + "/api/markets", { method: "OPTIONS",
      headers: { Origin: GITHUB_PREVIEW_ORIGIN, "Access-Control-Request-Method": "GET" } });
    assert.equal(options.status, 204);
    for (const options of [
      { method: "POST", headers: {} },
      { method: "GET", headers: { Authorization: "Bearer synthetic" } },
      { method: "GET", headers: { "X-Admin-Token": "synthetic" } },
      { method: "OPTIONS", headers: { "Access-Control-Request-Method": "POST" } },
    ]) {
      const res = await fetch(base + "/api/markets", {
        ...options, headers: { Origin: GITHUB_PREVIEW_ORIGIN, ...options.headers },
      });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }
    for (const path of ["/api/orders", "/api/handcash/profile", "/api/admin/health"]) {
      const res = await fetch(base + path, { headers: { Origin: GITHUB_PREVIEW_ORIGIN } });
      assert.equal(res.status, 403);
    }
    const normal = await fetch(base + "/api/orders", { method: "POST", headers: { Origin: "https://orahdex.com" } });
    assert.equal(normal.status, 200, "non-preview origin still reaches normal application handlers");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("API installs the boundary before normal CORS; status no longer uses partial proxy", async () => {
  const app = await readFile(new URL("../src/app.ts", import.meta.url), "utf8");
  const page = await readFile(new URL("../../bsv-dex/src/pages/StatusPage.tsx", import.meta.url), "utf8");
  assert.ok(app.indexOf("app.use(githubPreviewAccess)") < app.indexOf("const standardCors"));
  assert.doesNotMatch(page, /orahdex-github-status/);
  assert.match(page, /VITE_STATUS_API_BASE/);
});

test("GitHub Pages production remains separate from the branch preview artifact", async () => {
  const workflow = await readFile(new URL("../../../.github/workflows/jekyll-gh-pages.yml", import.meta.url), "utf8");
  const preview = await readFile(new URL("../../../.github/workflows/orahdex-pages-preview.yml", import.meta.url), "utf8");
  const legacy = await readFile(new URL("../../../.github/workflows/jekyll-gh-pages-agaim.yml", import.meta.url), "utf8");
  assert.match(workflow, /branches: \[Main\]/);
  assert.match(workflow, /VITE_API_BASE: https:\/\/orahdex-github-markets\.orahdex\.workers\.dev\/api/);
  assert.doesNotMatch(workflow, /VITE_ORAHDEX_READ_ONLY/);
  assert.match(preview, /refs\/heads\/preview\/independent-full-app/);
  assert.match(preview, /VITE_API_BASE: https:\/\/orahdex-preview-market-data\.orahdex\.workers\.dev\/api/);
  assert.match(preview, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(preview, /deploy-pages|pages deploy/i);
  assert.doesNotMatch(legacy, /^\s*push:/m);
  assert.match(legacy, /workflow_dispatch:/);
});
