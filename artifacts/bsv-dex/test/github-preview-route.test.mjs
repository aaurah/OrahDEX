import assert from "node:assert/strict";
import test from "node:test";
import { githubPreviewLiveUrl } from "../src/lib/githubPreviewRoute.ts";

test("GitHub preview sends API-backed app routes to the live app", () => {
  for (const route of ["/swap", "/trade/BSV-USDT", "/spot", "/exchange", "/wallet", "/futures/BTC-USDT", "/p2p", "/admin/login"]) {
    assert.equal(githubPreviewLiveUrl("aaurah.github.io", `/OrahDEX${route}`, "/OrahDEX/"), `https://orahdex.com${route}`);
  }
});

test("public preview pages and other hosts stay on their own origin", () => {
  for (const route of ["/", "/home", "/markets", "/status", "/terms", "/privacy", "/whitepaper", "/tutorials"]) {
    assert.equal(githubPreviewLiveUrl("aaurah.github.io", `/OrahDEX${route}`, "/OrahDEX/"), null);
  }
  assert.equal(githubPreviewLiveUrl("orahdex.com", "/OrahDEX/swap", "/OrahDEX/"), null);
  assert.equal(githubPreviewLiveUrl("aaurah.github.io", "/OtherRepo/swap", "/OrahDEX/"), null);
});
