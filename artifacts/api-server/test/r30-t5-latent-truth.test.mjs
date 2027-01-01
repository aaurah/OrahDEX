import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  withdrawalEnvelopeDecision,
  depositEnvelopeDecision,
} from "../src/lib/dwPolicy.mjs";
import { socketPublicRouteMeta, publicRouteMeta } from "../src/bridges/socketRouteMeta.mjs";

const W = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const repo = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");

// DW allowlists required (DW stays OFF regardless; envelope only tightens).
test("R30-T5 DW missing/empty allowlist fails closed, listed wallet passes envelope", () => {
  const caps = {
    WITHDRAWAL_MAX_PER_REQUEST: "1",
    WITHDRAWAL_DAILY_CAP_PER_WALLET: "2",
    WITHDRAWAL_DAILY_CAP_SYSTEM: "5",
    DEPOSIT_CREDIT_MAX_PER_EVENT: "3",
  };
  for (const env of [caps, { ...caps, WITHDRAWAL_WALLET_ALLOWLIST: "", DEPOSIT_WALLET_ALLOWLIST: " " }]) {
    assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" }, env).allowed, false);
    assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "1" }, env).allowed, false);
  }
  const configured = { ...caps, WITHDRAWAL_WALLET_ALLOWLIST: W, DEPOSIT_WALLET_ALLOWLIST: W };
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" }, configured).allowed, true);
  assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "1" }, configured).allowed, true);
  // Sibling: other wallet still rejected with allowlist configured.
  const other = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: other, amount: "0.1" }, configured).code,
    "DW_WALLET_NOT_ALLOWLISTED");
  assert.equal(depositEnvelopeDecision({ walletAddress: other, amount: "1" }, configured).code,
    "DW_WALLET_NOT_ALLOWLISTED");
});

// Socket routeMeta: display fields only, raw route never leaves the server.
test("R30-T5 socketPublicRouteMeta contains no internal route fields", () => {
  const meta = socketPublicRouteMeta({ bridgeName: "Across", gasFeesUsd: 1.5, outputUsd: 99 });
  assert.deepEqual(meta, { bridgeName: "Across", gasFeesUsd: 1.5, outputUsd: 99 });
  assert.equal("socketRoute" in meta, false);
});

test("R30-T5 publicRouteMeta strips internals from any provider (sibling)", () => {
  const meta = publicRouteMeta({
    bridgeName: "Hop",
    gasFeesUsd: 2,
    outputUsd: Number.NaN,
    socketRoute: { userTxs: [{ steps: [{ protocol: { name: "x" } }] }] },
    routeId: "secret-ish",
    apiKey: "nope",
  });
  assert.deepEqual(meta, { bridgeName: "Hop", gasFeesUsd: 2 });
  assert.equal(publicRouteMeta(undefined), undefined);
  assert.equal(publicRouteMeta(null), undefined);
});

test("R30-T5 Socket provider does not embed raw route; buildTx fails closed", () => {
  const provider = src("bridges/SocketBridgeProvider.ts");
  assert.equal(provider.includes("socketRoute:"), false);
  assert.ok(provider.includes("socketPublicRouteMeta({"));
  assert.ok(provider.includes("Bridge transaction building is disabled (quote-only)"));
  // No client-supplied route is forwarded to Socket build-tx anymore.
  assert.equal(provider.includes("/build-tx"), false);
  const agg = src("routes/bridgeAgg.ts");
  assert.ok(agg.includes("routeMeta: publicRouteMeta(q.routeMeta)"));
  assert.ok(agg.includes("routeMeta: publicRouteMeta(bestQuote.routeMeta)"));
});

// Cloud matcher deleted: no settlement path in the Worker.
test("R30-T5 cloud Worker has no matcher/settlement submission path", () => {
  const cloud = repo("artifacts/orahdex-cloud-api/src/orders.ts");
  assert.equal(cloud.includes("async function matchOrder"), false);
  assert.equal(cloud.includes("functionName: \"settle\""), false);
  assert.equal(cloud.includes("createWalletClient"), false);
  // Read-only reconciliation of already-submitted settlements is retained.
  assert.ok(cloud.includes("async function finalizeSettlement"));
  assert.ok(cloud.includes("Cloudflare matching is disabled for the API-only spot pilot"));
});
