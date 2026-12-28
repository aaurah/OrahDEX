import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const index = read("../index.html");
const meta = read("../src/hooks/usePageMeta.ts");
const sitemap = read("../public/sitemap.xml");
const manifest = read("../public/manifest.json");

test("SEO copy is truthful pilot, no 100x/900+ live claims", () => {
  for (const src of [index, meta, manifest]) {
    assert.doesNotMatch(src, /900\+ markets|100x leverage|100× leverage|Spot trading 900\+/i);
  }
  assert.match(index, /restricted pilot/i);
  assert.match(index, /A8\/ETH/);
  assert.match(index, /swap execution is gated/i);
});

test("all main tabs visible in structured data, noscript and sitemap", () => {
  for (const tab of ["/markets", "/trade/A8-ETH", "/exchange", "/p2p", "/futures/BTC-USDT-PERP", "/prediction", "/support", "/explorer", "/status", "/tutorials", "/fees"]) {
    assert.ok(index.includes(tab), `index missing ${tab}`);
    assert.ok(sitemap.includes(`https://orahdex.com${tab}`), `sitemap missing ${tab}`);
  }
  assert.match(index, /ItemList/);
  assert.match(index, /SiteNavigationElement/);
});

test("per-route meta covers tabs and syncs OG/canonical", () => {
  for (const route of ["/exchange", "/explorer", "/status", "/tutorials", "/prediction", "/p2p"]) {
    assert.ok(meta.includes(`"${route}"`), `meta missing ${route}`);
  }
  assert.match(meta, /og:description/);
  assert.match(meta, /canonical/);
  assert.match(meta, /Futures order execution is currently disabled/);
});
