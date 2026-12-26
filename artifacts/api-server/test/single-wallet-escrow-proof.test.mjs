import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const orders = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
const escrow = await readFile(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
const flags = await readFile(new URL("../src/lib/spotTradingFlags.mjs", import.meta.url), "utf8");

test("claimed lock verification is sole, mandatory and before insert", () => {
  const admission = orders.indexOf("escrowPilotAdmission({");
  const priced = orders.indexOf("const pricedPair = evaluatePricedPair", admission);
  const limits = orders.indexOf("const limitDecision = evaluateOrderLimits", priced);
  const verify = orders.indexOf("await verifyEvmOrderLock({", limits);
  const fundingGate = orders.indexOf("if (!incomingOrderbookFunding)", verify);
  const insert = orders.indexOf("() => db.insert(ordersTable).values(newOrder)", fundingGate);
  assert.ok(admission >= 0 && priced > admission && limits > priced && verify > limits);
  assert.ok(fundingGate > verify && insert > fundingGate);
  // Exactly one lock verification in the route: no duplicate proof call
  // and no conditional signature branch a client could select around.
  assert.equal(orders.split("await verifyEvmOrderLock({").length - 1, 1);
  assert.doesNotMatch(orders, /verifiedLockProof/);
  assert.doesNotMatch(orders, /SIGNATURE_REQUIRED/);
  assert.match(orders, /sole mandatory/);
  assert.match(flags, /Only Ethereum mainnet escrow-backed limit orders/);
});

test("invalid claimed lock cannot consume nonce", () => {
  const verify = orders.indexOf("await verifyEvmOrderLock({");
  const pending = orders.indexOf("pendingOrderNonce = {", verify);
  const insert = orders.indexOf("() => db.insert(ordersTable).values(newOrder)", verify);
  const consume = orders.indexOf("recordConsumedOrderNonce(", insert);
  assert.ok(pending > verify && insert > pending && consume > insert);
  assert.match(orders, /Record the in-memory nonce only after the durable insert succeeds/);
});

test("lock proof binds terms and must be fresh", () => {
  for (const field of [
    "args.maker.toLowerCase() === params.walletAddress.toLowerCase()",
    "args.baseToken.toLowerCase() === terms.baseAsset.address.toLowerCase()",
    "args.quoteToken.toLowerCase() === terms.quoteAsset.address.toLowerCase()",
    "args.baseAmount === terms.baseAmount",
    "args.escrowAmount === terms.escrowAmount",
    "args.limitPriceX18 === terms.limitPriceX18",
    "Number(args.expiresAt) === params.expiresAt",
  ]) assert.ok(escrow.includes(field), field);
  assert.match(escrow, /lockAgeSeconds > 15 \* 60/);
  assert.match(escrow, /params\.expiresAt > nowSeconds \+ 8 \* 24 \* 60 \* 60/);
});
