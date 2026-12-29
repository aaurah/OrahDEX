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
