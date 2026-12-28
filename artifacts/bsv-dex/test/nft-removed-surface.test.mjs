import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("NFT tab/nav/route/SEO removed from user surface", () => {
  const app = read("../src/App.tsx");
  assert.ok(!app.includes("pages/NFT") && !app.includes("MobileNFT"));
  assert.ok(app.includes('<Route path="/nft"><RedirectTo href="/markets" /></Route>'));
  for (const rel of [
    "../src/components/Layout.tsx",
    "../src/components/mobile/MobileLayout.tsx",
    "../src/components/mobile/MobileTabKeeper.tsx",
    "../src/pages/Landing.tsx",
    "../src/hooks/usePageMeta.ts",
    "../src/lib/navigationMemory.ts",
    "../index.html",
    "../public/sitemap.xml",
  ]) assert.ok(!read(rel).includes('"/nft"') && !read(rel).includes("orahdex.com/nft"), rel);
  assert.ok(!read("../src/lib/capabilityStatus.ts").includes("NFTs"));
});
