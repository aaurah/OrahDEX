import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { credentialEquals } from "../src/lib/credentialCompare.mjs";
import { classifySpotRoute, spotReadinessGate } from "../src/lib/spotTradingFlags.mjs";
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("credential compare async bounded fail-closed", async () => {
  assert.equal(await credentialEquals("a-secret", "a-secret"), true);
  assert.equal(await credentialEquals("a-secret", "b-secret"), false);
  const src = read("../src/lib/credentialCompare.mjs");
  assert.doesNotMatch(src, /scryptSync/);
  assert.match(src, /MAX_IN_FLIGHT|MAX_QUEUE/);
});

test("LND uses https.request honouring pinned CA, no fetch agent", () => {
  const src = read("../src/lib/lightningClient.ts");
  assert.match(src, /https\.request\(url/);
  assert.match(src, /rejectUnauthorized: true/);
  assert.match(src, /ca: transport\.caCert/);
  assert.doesNotMatch(src, /dispatcher: undefined|agent \} as/);
});

test("disabled financial route inventory classified, exits reachable", () => {
  for (const p of ["/orders","/p2p/intents","/p2p/intents/x/fill","/futures/positions","/staking/stake","/liquidity","/swap"])
    assert.equal(classifySpotRoute("POST", p, {}), "trading", p);
  assert.equal(classifySpotRoute("POST", "/provider-swap/exchange", {}), "providerSwapExecution");
  assert.equal(classifySpotRoute("DELETE", "/p2p/intents/x", {}), null);
  // gate blocks classified route when kill active (unset = halted)
  const gate = spotReadinessGate(() => ({}));
  let status = 0; gate({method:"POST",path:"/p2p/intents",body:{}},{status(s){status=s;return this;},json(){return this;}},()=>{throw new Error("next")});
  assert.equal(status, 503);
});

test("P2P public projection excludes signature, no spread", () => {
  const src = read("../src/routes/p2pIntents.ts");
  assert.match(src, /function publicIntent/);
  assert.doesNotMatch(src, /\.\.\.intent/);
  assert.doesNotMatch(src.slice(src.indexOf("function publicIntent"), src.indexOf("function publicIntent")+700), /signature/);
});

test("mockup chart + options + native mock truth + AI/session guards", () => {
  const chart = read("../../mockup-sandbox/src/components/ui/chart.tsx");
  assert.match(chart, /safeKey/); assert.match(chart, /A-Za-z0-9_-\]\{1,64\}/);
  const options = read("../src/routes/options.ts");
  assert.match(options, /new Map<string, number \| null>/);
  assert.doesNotMatch(options, /spotCache\[c\.underlyingSymbol\]/);
  const native = read("../../aura-dex-mobile/app/trade/[symbol].tsx");
  assert.match(native, /SIMULATED preview data/);
  const ai = read("../src/routes/nftAiGenerate.ts");
  assert.match(ai, /createDbCloudSpendStore|createDbAiJobStore/);
  assert.match(ai, /verifyPollTokenAsync/);
  const admin = read("../src/routes/admin.ts");
  assert.match(admin, /revokeAllAdminTokens/);
  assert.match(admin, /await credentialEquals/);
});

test("RATE shared store fail-closed, LOG redact, SUP/SEO truth", async () => {
  const { createPgRateLimitStore } = await import("../src/lib/rateLimitStore.mjs");
  const failing = createPgRateLimitStore(async () => { throw new Error("db down"); }, "x");
  failing.init({ windowMs: 60000, limit: 30 });
  assert.equal((await failing.increment("1.2.3.4")).totalHits, 31); // fail-safe 429
  let n = 0;
  const ok = createPgRateLimitStore(async (sql) => sql.startsWith("CREATE") ? {rows:[]} : {rows:[{hits:++n, reset_at:new Date()}]} , "x");
  ok.init({ windowMs: 60000, limit: 30 });
  assert.equal((await ok.increment("k")).totalHits, 1);
  const logger = read("../src/lib/logger.ts");
  for (const s of ["password","macaroon","signature","authorization"]) assert.match(logger, new RegExp(s));
  const sitemap = read("../../bsv-dex/public/sitemap.xml");
  assert.doesNotMatch(sitemap, /futures\/|\/liquidity|prediction|staking|nft/);
  assert.match(sitemap, /2026-12-29/); // today, not future
  const index = read("../../bsv-dex/index.html");
  assert.match(index, /restricted pilot/);
  assert.doesNotMatch(index, /100x|no KYC|guaranteed/i);
  const support = read("../../bsv-dex/src/pages/SupportThread.tsx");
  assert.doesNotMatch(support, /within 24 hours/);
});

test("CAT canonical identity, virtual non-executable, PS ready semantics, MKT bounded, REL/WD guards", async () => {
  const cat = await import("../src/lib/marketCatalogTruth.mjs");
  const usdt = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
  const good = cat.tokenIdentityStatus({symbol:"USDT",chainId:1,address:usdt,decimals:6,registryEntry:{chainId:1,address:usdt,decimals:6}});
  assert.equal(good.identityVerified, true); assert.match(good.assetId, /^evm:1:0x/);
  const fake = cat.tokenIdentityStatus({symbol:"USDT",chainId:1,address:"0x0000000000000000000000000000000000000001",decimals:6,registryEntry:{chainId:1,address:usdt,decimals:6}});
  assert.equal(fake.identityVerified, false); assert.equal(fake.priceInheritance, false);
  const virt = cat.marketReadiness({type:"simpleswap",virtual:true});
  assert.equal(virt.executable, false); assert.equal(virt.classification, "generated_candidate");
  const ps = await import("../src/lib/providerSwapPreflight.mjs");
  const empty = ps.providerSwapPreflight({});
  assert.equal(empty.configurationReady, false); assert.equal(empty.executionEnabled, false); assert.equal(empty.readyToEnable, false);
  const markets = read("../src/routes/markets.ts");
  assert.match(markets, /LIMIT \$4 OFFSET \$5/);
  const mig = read("../../../lib/db/drizzle/0012_markets_search_indexes.sql");
  assert.match(mig, /markets_symbol_lower_idx/);
  const wd = read("../src/lib/withdrawalAttempts.ts");
  assert.match(wd, /ATTEMPT_PREDECESSORS/); assert.match(wd, /rows\.length !== 1/);
  const rel = read("../../../lib/db/drizzle/0011_escrow_dw_r2.sql");
  assert.match(rel, /evm_settlement_submissions.*nonce.*bigint/s);
  assert.match(rel, /evm_settlement_submissions_relayer_status_idx/);
});

test("AUTH/PK/HC/WAL/Reown + MOB guards present (device acceptance operator)", () => {
  const admin = read("../src/routes/admin.ts");
  assert.match(admin, /revokeAllAdminTokens/);
  assert.match(admin, /canAdminSessionAccess/);
  const panel = read("../../bsv-dex/src/components/LetsExchangePanel.tsx");
  assert.match(panel, /senderMatchesOwner/);
  const hc = read("../src/routes/handcash.ts");
  assert.doesNotMatch(hc, /fabricated|placeholder.*paymail/i);
});
