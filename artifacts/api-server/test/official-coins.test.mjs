import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  OFFICIAL_ORAHDEX_COINS,
  OFFICIAL_COINS_DISCLAIMER,
  listOfficialCoins,
  officialCoinById,
} from "../src/lib/officialCoins.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const apiSrc = path.join(here, "..", "src");
const frontendSrc = path.join(here, "..", "..", "bsv-dex", "src");

const EXPECTED = [
  ["solana", "E4Sw35f7p4N8t6xJz1vi3Zn8AYbnuiv42kr9hJDRpump", "mint"],
  ["base", "0xe713C21533fa1a50f0aa8ad883982BB6818AdA6c", "creator"],
  ["base", "0xbfff4fbf657fc081747766e149229d5f394668ae", "creator"],
  ["base", "0xa4625bd47869549ce8175361c13907b69456af37", "content"],
  ["base", "0xd98e414336c8ac8630ee87ad952d6707cc4150ff", "tag"],
  ["base", "0x116b6d15a9fb193685dcf83bb88b0024e1c616ae", "content"],
];

test("registry lists exactly the six confirmed coins, contract-scoped", () => {
  assert.equal(OFFICIAL_ORAHDEX_COINS.length, 6);
  assert.deepEqual(
    OFFICIAL_ORAHDEX_COINS.map((c) => [c.chain, c.address, c.type]),
    EXPECTED,
  );
  const ids = OFFICIAL_ORAHDEX_COINS.map((c) => c.id);
  assert.equal(new Set(ids).size, 6, "ids unique despite symbol collisions");
  for (const coin of OFFICIAL_ORAHDEX_COINS) {
    assert.ok(
      coin.id.toLowerCase().includes(coin.address.toLowerCase()),
      `id is contract-scoped: ${coin.id}`,
    );
    assert.equal(officialCoinById(coin.id).address, coin.address);
    if (coin.chain === "base") assert.equal(coin.chainId, 8453);
    else assert.equal(coin.chainId, null);
  }
  // Symbol collisions are real and must not collapse entries.
  assert.equal(OFFICIAL_ORAHDEX_COINS.filter((c) => c.symbol === "orahdex").length, 2);
  assert.equal(OFFICIAL_ORAHDEX_COINS.filter((c) => c.symbol === "OrahDEX").length, 2);
});

test("every coin is display/external-link only, never a money path", () => {
  for (const coin of OFFICIAL_ORAHDEX_COINS) {
    assert.equal(coin.displayOnly, true, coin.id);
    assert.equal(coin.tradableOnOrahdex, false, coin.id);
    assert.equal(coin.depositCrediting, false, coin.id);
    assert.equal(coin.ledgerAsset, false, coin.id);
    assert.equal(coin.separateAsset, true, coin.id);
    assert.match(coin.explorerUrl, /^https:\/\/(basescan\.org|solscan\.io)\/token\//);
    if (coin.externalTradeUrl !== null) {
      assert.match(coin.externalTradeUrl, /^https:\/\/zora\.co\//, coin.id);
    }
  }
  // Solana coin has no verified trade venue yet — no invented link.
  assert.equal(OFFICIAL_ORAHDEX_COINS[0].externalTradeUrl, null);
  assert.match(OFFICIAL_COINS_DISCLAIMER, /separate assets/);
  assert.match(OFFICIAL_COINS_DISCLAIMER, /not bridged/);
  assert.match(OFFICIAL_COINS_DISCLAIMER, /not tradable, depositable or creditable/);
  // Registry is frozen; API copies cannot mutate it.
  assert.ok(Object.isFrozen(OFFICIAL_ORAHDEX_COINS));
  const copy = listOfficialCoins();
  copy[0].tradableOnOrahdex = true;
  assert.equal(OFFICIAL_ORAHDEX_COINS[0].tradableOnOrahdex, false);
});

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("coin contracts appear in no ledger/order/deposit/funding path", async () => {
  const addresses = EXPECTED.map(([, address]) => address.toLowerCase());
  const allowed = new Set([
    path.join(apiSrc, "lib", "officialCoins.mjs"),
    path.join(apiSrc, "lib", "officialCoins.d.mts"),
  ]);
  for (const root of [apiSrc, frontendSrc]) {
    for (const file of await walk(root)) {
      if (allowed.has(file)) continue;
      const src = (await readFile(file, "utf8")).toLowerCase();
      for (const address of addresses) {
        assert.ok(
          !src.includes(address),
          `${path.relative(root, file)} must not reference official coin ${address}`,
        );
      }
    }
  }
  // In particular: not in the funding-verification token registry.
  const tokenRegistry = await readFile(path.join(apiSrc, "lib", "tokenRegistry.ts"), "utf8");
  assert.doesNotMatch(tokenRegistry, /\b(AURAGROUP|ORAHDEX|MTOD)\s*:/);
});

test("API route is a static read with no DB/ledger/order involvement", async () => {
  const tokensRoute = await readFile(path.join(apiSrc, "routes", "tokens.ts"), "utf8");
  const start = tokensRoute.indexOf('router.get("/tokens/official"');
  assert.ok(start >= 0, "GET /tokens/official route exists");
  const handler = tokensRoute.slice(start, tokensRoute.indexOf("/* ── GET /api/tokens/logo", start));
  assert.match(handler, /listOfficialCoins\(\)/);
  assert.match(handler, /tradableOnOrahdex: false/);
  assert.doesNotMatch(handler, /pool\.query|ledger|order|deposit|withdraw/i);
});

test("frontend section renders external links only, no order controls", async () => {
  const component = await readFile(
    path.join(frontendSrc, "components", "markets", "OfficialCoins.tsx"),
    "utf8",
  );
  assert.match(component, /\/tokens\/official/);
  assert.match(component, /displayOnly === true && c\.tradableOnOrahdex === false/);
  assert.match(component, /rel="noopener noreferrer"/);
  assert.match(component, /Not tradable or depositable on OrahDEX/);
  assert.doesNotMatch(component, /placeOrder|submitOrder|onClick/i);
  // Only button allowed is the hard-disabled gated-off swap placeholder.
  assert.match(component, /<button[^>]*\bdisabled\b/);
  assert.match(component, /Swap on OrahDEX — gated off/);
  const markets = await readFile(path.join(frontendSrc, "pages", "Markets.tsx"), "utf8");
  assert.match(markets, /<OfficialCoins \/>/);
});
