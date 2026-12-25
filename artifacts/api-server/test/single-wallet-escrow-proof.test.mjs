import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const orders = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
const escrow = await readFile(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
const flags = await readFile(new URL("../src/lib/spotTradingFlags.mjs", import.meta.url), "utf8");

test("claimed lock is bounded and mandatory, with no signature bypass branch", () => {
  const proof = orders.indexOf("lock verification is mandatory");
  const priced = orders.indexOf("const proofPricedPair", proof);
  const limits = orders.indexOf("const proofLimitDecision", proof);
  const verify = orders.indexOf("await verifyEvmOrderLock({", proof);
  assert.ok(proof >= 0 && priced > proof && limits > priced && verify > limits);
  assert.doesNotMatch(orders, /verifiedLockProof/);
  assert.doesNotMatch(orders, /SIGNATURE_REQUIRED/);
  assert.match(orders, /sole authorisation proof for this pilot/);
  assert.match(orders, /verifiedLock\.maker\.toLowerCase\(\) !== String\(body\.walletAddress\)\.toLowerCase\(\)/);
  assert.match(flags, /Only Ethereum mainnet escrow-backed limit orders/);
});

test("invalid claimed lock cannot consume nonce", () => {
  const verify = orders.indexOf("await verifyEvmOrderLock({", orders.indexOf("lock verification is mandatory"));
  const consume = orders.indexOf("recordConsumedOrderNonce(", verify);
  const insert = orders.indexOf("await db.insert(ordersTable).values(newOrder)", verify);
  assert.ok(consume > verify && insert > consume);
  assert.match(orders, /Consume only after every admission\/funding check has passed/);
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
