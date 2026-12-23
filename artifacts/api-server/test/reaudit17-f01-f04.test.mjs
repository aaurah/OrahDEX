import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  classifyUnverifiedRoute,
  legacyRefundDecision,
  unverifiedMoneyPathGate,
  unverifiedPathDecision,
} from "../src/lib/unverifiedMoneyPaths.mjs";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("F-03 HandCash pay hard-disabled at gate and handler", async () => {
  assert.equal(classifyUnverifiedRoute("POST", "/handcash/pay", {}), "handcash-pay");
  assert.equal(unverifiedPathDecision("handcash-pay", {}).code, "HANDCASH_PAY_DISABLED");
  assert.equal(unverifiedPathDecision("handcash-pay", { TRADING_ENABLED: "true" }).allowed, false);
  const src = await read("../src/routes/handcash.ts");
  const handler = src.slice(src.indexOf('router.post("/handcash/pay"'));
  assert.ok(handler.indexOf("rejectUnverifiedMoneyPath") < handler.indexOf("Connect.pay"));
});

test("F-04 legacy refunds require exact reconciliation evidence", () => {
  assert.equal(legacyRefundDecision({}).allowed, false);
  assert.equal(legacyRefundDecision({ LEGACY_REFUND_RECONCILIATION_EVIDENCED: "1" }).allowed, false);
  assert.equal(legacyRefundDecision({ LEGACY_REFUND_RECONCILIATION_EVIDENCED: "true" }).allowed, true);
  for (const [method, path] of [["DELETE", "/liquidity/41"], ["POST", "/options/cancel/o1"]]) {
    let status, body, nexted = false;
    const res = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
    unverifiedMoneyPathGate(() => ({}))({ method, path, body: {} }, res, () => { nexted = true; });
    assert.equal(status, 503, path);
    assert.equal(body.code, "LEGACY_REFUND_RECONCILIATION_REQUIRED");
    assert.equal(nexted, false);
  }
});

test("F-02 NFT recovery binds immutable sale fields, returns historical price", async () => {
  const src = await read("../src/routes/nft.ts");
  assert.match(src, /LOWER\(from_address\) = \$2 AND LOWER\(to_address\) = \$3[\s\S]*price = \$5::numeric/);
  assert.match(src, /price: sales\[0\]\.price/);
  assert.doesNotMatch(src, /idempotent: true, listing,\n\s+buyer: buyer\.toLowerCase\(\), price: listing\.price/);
  assert.doesNotMatch(src, /price: bid\.price, currency: bid\.currency/);
});

test("F-01/R17-4 passkey capacity never evicts backed-up entries for provisional churn", async () => {
  const src = await read("../src/lib/passkeyRegistration.ts");
  assert.match(src, /R17-4 eviction/);
  assert.match(src, /evict a backed-up or owner-bound/);
  assert.doesNotMatch(src, /evict oldest provisional entry instead of blocking/);
});
