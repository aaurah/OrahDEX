import assert from "node:assert/strict";
import test from "node:test";
import { githubPreviewLiveUrl } from "../src/lib/githubPreviewRoute.ts";
import { routePreviewApiRequest } from "../src/lib/previewApiRoute.ts";

test("GitHub preview keeps API-backed app routes on the preview origin", () => {
  for (const route of ["/swap", "/trade/BSV-USDT", "/spot", "/exchange", "/wallet", "/futures/BTC-USDT", "/p2p", "/admin/login"]) {
    assert.equal(githubPreviewLiveUrl("aaurah.github.io", `/OrahDEX${route}`, "/OrahDEX/"), null);
  }
});

test("public preview pages and other hosts stay on their own origin", () => {
  for (const route of ["/", "/home", "/markets", "/status", "/terms", "/privacy", "/whitepaper", "/tutorials"]) {
    assert.equal(githubPreviewLiveUrl("aaurah.github.io", `/OrahDEX${route}`, "/OrahDEX/"), null);
  }
  assert.equal(githubPreviewLiveUrl("orahdex.com", "/OrahDEX/swap", "/OrahDEX/"), null);
  assert.equal(githubPreviewLiveUrl("aaurah.github.io", "/OtherRepo/swap", "/OrahDEX/"), null);
});

test("same-origin market reads route to the isolated preview API", () => {
  const host = "https://preview-independent-full-app.orahdex-preview.pages.dev";
  const remote = routePreviewApiRequest(
    "/api/markets?limit=1",
    "https://orahdex-preview-market-data.orahdex.workers.dev/api",
    host,
  );
  assert.equal(remote.href, "https://orahdex-preview-market-data.orahdex.workers.dev/api/markets?limit=1");

  const local = routePreviewApiRequest("/api/markets?limit=1", "/api", "http://127.0.0.1:20180");
  assert.equal(local.href, "http://127.0.0.1:20180/api/markets?limit=1");
});
