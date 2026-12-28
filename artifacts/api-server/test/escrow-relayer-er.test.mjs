import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  validateSettlementBinding, assertPriorsNotUndercounted,
  broadcastAfterProof, decideNonceAllocation, isFundingRefUniqueViolation,
} from "../src/lib/escrowRelayerGuard.mjs";

const BUYER = "0x1111111111111111111111111111111111111111";
const SELLER = "0x2222222222222222222222222222222222222222";
const BASE_T = "0x3333333333333333333333333333333333333333";
const QUOTE_T = "0x0000000000000000000000000000000000000000";
const E18 = 10n ** 18n;
function fixture(over = {}) {
  const order = (maker, side) => ({
    maker, side, baseToken: BASE_T, quoteToken: QUOTE_T,
    remainingBaseAmount: 1000n * E18, remainingEscrowAmount: 1000n * E18,
    limitPriceX18: E18 / 1000n, expiresAt: 2_000_000_000, active: true,
  });
  return {
    symbol: "A8/ETH", base: "A8", quote: "ETH",
    buyerAddress: BUYER, sellerAddress: SELLER,
    buyOrderKey: "0x" + "aa".repeat(32), sellOrderKey: "0x" + "bb".repeat(32),
    baseTokenAddress: BASE_T, quoteTokenAddress: QUOTE_T,
    baseAmountRaw: 100n * E18, grossQuoteAmountRaw: E18 / 10n,
    fillPriceRaw: E18 / 1000n,
    buyOrder: order(BUYER, 0), sellOrder: order(SELLER, 1),
    nowSeconds: 1_800_000_000, ...over,
  };
}
const refuses = (over, re) => assert.throws(() => validateSettlementBinding(fixture(over)), re);

// ER-01 broadcast ordering
test("ER01 kill during proof persistence: policy recheck blocks send", async () => {
  let halted = false, sent = 0;
  await assert.rejects(broadcastAfterProof({
    retainProof: async () => { halted = true; },
    assertPolicy: () => { if (halted) throw new Error("kill"); },
    send: async () => { sent++; },
  }), /kill/);
  assert.equal(sent, 0);
});
test("ER01 proof failure: no send", async () => {
  let sent = 0;
  await assert.rejects(broadcastAfterProof({
    retainProof: async () => { throw new Error("db"); },
    assertPolicy: () => {}, send: async () => { sent++; },
  }), /db/);
  assert.equal(sent, 0);
});
test("ER01 order is proof -> policy -> send", async () => {
  const seq = [];
  await broadcastAfterProof({
    retainProof: async () => seq.push("proof"),
    assertPolicy: () => seq.push("policy"),
    send: async () => seq.push("send"),
  });
  assert.deepEqual(seq, ["proof", "policy", "send"]);
});
test("ER01 source: final assert inside broadcastAfterProof after retainProof", () => {
  const src = fs.readFileSync(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("broadcastAfterProof({"));
  assert.ok(block.indexOf("retainProof:") < block.indexOf("assertPolicy:"));
  assert.ok(block.indexOf("assertPolicy:") < block.indexOf("send:"));
  assert.doesNotMatch(src, /before broadcast preparation/);
});

// ER-02 binding
test("ER02 valid binding passes", () => assert.equal(validateSettlementBinding(fixture()), true));
test("ER02 symbol/pair mismatch refused", () => refuses({ symbol: "ETH/A8" }, /symbol/));
test("ER02 self-match refused", () => refuses({ sellerAddress: BUYER }, /differ/));
test("ER02 same order key refused", () => refuses({ sellOrderKey: "0x" + "aa".repeat(32) }, /keys/));
test("ER02 buy maker mismatch refused", () => {
  const f = fixture(); f.buyOrder = { ...f.buyOrder, maker: SELLER };
  assert.throws(() => validateSettlementBinding(f), /buy on-chain maker/);
});
test("ER02 sell maker mismatch refused", () => {
  const f = fixture(); f.sellOrder = { ...f.sellOrder, maker: BUYER };
  assert.throws(() => validateSettlementBinding(f), /sell on-chain maker/);
});
test("ER02 wrong base token refused", () => {
  const f = fixture(); f.sellOrder = { ...f.sellOrder, baseToken: QUOTE_T };
  assert.throws(() => validateSettlementBinding(f), /base token/);
});
test("ER02 wrong quote token refused", () => {
  const f = fixture(); f.buyOrder = { ...f.buyOrder, quoteToken: BASE_T };
  assert.throws(() => validateSettlementBinding(f), /quote token/);
});
test("ER02 wrong side refused", () => {
  const f = fixture(); f.buyOrder = { ...f.buyOrder, side: 1 };
  assert.throws(() => validateSettlementBinding(f), /side/);
});
test("ER02 inactive/expired refused", () => {
  const f = fixture(); f.sellOrder = { ...f.sellOrder, active: false };
  assert.throws(() => validateSettlementBinding(f), /not active/);
  const g = fixture(); g.buyOrder = { ...g.buyOrder, expiresAt: 1 };
  assert.throws(() => validateSettlementBinding(g), /expired/);
});
test("ER02 remaining base below fill refused", () => {
  const f = fixture(); f.sellOrder = { ...f.sellOrder, remainingBaseAmount: 1n };
  assert.throws(() => validateSettlementBinding(f), /remaining base/);
});
test("ER02 buy escrow below gross refused", () => {
  const f = fixture(); f.buyOrder = { ...f.buyOrder, remainingEscrowAmount: 1n };
  assert.throws(() => validateSettlementBinding(f), /buy escrow/);
});
test("ER02 gross above buyer limit refused", () => {
  const f = fixture({ grossQuoteAmountRaw: E18 / 5n, fillPriceRaw: E18 / 500n });
  assert.throws(() => validateSettlementBinding(f), /buyer limit/);
});
test("ER02 gross below seller limit refused", () => {
  const f = fixture({ grossQuoteAmountRaw: E18 / 20n, fillPriceRaw: E18 / 2000n });
  assert.throws(() => validateSettlementBinding(f), /seller limit/);
});
test("ER02 gross inconsistent with cap fill price refused", () => {
  // Within both limits (widen them) but double the cap-priced amount.
  const f = fixture({ grossQuoteAmountRaw: E18 / 5n });
  f.buyOrder = { ...f.buyOrder, limitPriceX18: E18 / 100n };
  f.sellOrder = { ...f.sellOrder, limitPriceX18: E18 / 10000n };
  assert.throws(() => validateSettlementBinding(f), /fill price/);
});
test("ER02 priors undercount refused, exact/over pass", () => {
  assert.throws(() => assertPriorsNotUndercounted(
    { buyer: "0.01", seller: "0", system: "0.01" },
    { buyer: "0.02", seller: "0", system: "0.01" }), /undercounts/);
  assert.equal(assertPriorsNotUndercounted(
    { buyer: "0.02", seller: "0", system: "0.03" },
    { buyer: "0.02", seller: "0", system: "0.01" }), true);
});
test("ER02 unknown prior fails closed", () => {
  assert.throws(() => assertPriorsNotUndercounted(
    { buyer: "unknown", seller: "0", system: "0" },
    { buyer: "0", seller: "0", system: "0" }), /unknown/);
});

// ER-04 nonce journal decisions
test("ER04 no unresolved rows: allocation allowed", () => {
  assert.equal(decideNonceAllocation({ rows: [], chainPendingNonce: 5 }).allowed, true);
});
test("ER04 unknown submission at pending nonce blocks", () => {
  const d = decideNonceAllocation({
    rows: [{ nonce: 5, status: "signed_unknown", txFound: false }], chainPendingNonce: 5,
  });
  assert.equal(d.allowed, false);
});
test("ER-R03 tx merely known (mempool) does not clear; finality does", () => {
  assert.equal(decideNonceAllocation({
    rows: [{ nonce: 5, status: "submitted", txFound: true }], chainPendingNonce: 6,
  }).allowed, false);
  const d = decideNonceAllocation({
    rows: [{ nonce: 5, status: "submitted", txState: "confirmed" }], chainPendingNonce: 6,
  });
  assert.deepEqual([d.allowed, d.clear], [true, [5]]);
});
test("ER-R03 advanced pending nonce without finality does not supersede", () => {
  const d = decideNonceAllocation({
    rows: [{ nonce: 5, status: "signed_unknown", txFound: false }], chainPendingNonce: 7,
  });
  assert.equal(d.allowed, false);
  assert.deepEqual(d.clear, []);
});
test("ER04 withheld blocks even if chain nonce advanced", () => {
  const d = decideNonceAllocation({
    rows: [{ nonce: 5, status: "withheld", txFound: false }], chainPendingNonce: 9,
  });
  assert.equal(d.allowed, false);
  assert.match(d.reason, /operator reconciliation/);
});
test("ER04 journal recorded before broadcast in source", () => {
  const src = fs.readFileSync(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
  assert.ok(src.indexOf("recordSignedSettlement") < src.indexOf("broadcastAfterProof({"));
  assert.ok(src.indexOf("assertRelayerNonceClear") < src.indexOf("prepareTransactionRequest"));
});

// R24-A1 funding consumption
test("R24 duplicate funding violation classified", () => {
  assert.equal(isFundingRefUniqueViolation(
    new Error('duplicate key value violates unique constraint "orders_evm_funding_ref_uidx"')), true);
  assert.equal(isFundingRefUniqueViolation(new Error("orders_wallet_nonce_uidx")), false);
});
test("R24 migration + schema carry unique funding index, additive only", () => {
  const sql = fs.readFileSync(new URL("../../../lib/db/drizzle/0007_escrow_relayer_nonce_funding.sql", import.meta.url), "utf8");
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "orders_evm_funding_ref_uidx"/);
  assert.match(sql, /lower\("funding_ref"\)/);
  assert.doesNotMatch(sql, /DROP|DELETE|UPDATE\s+"orders"/i);
  const schema = fs.readFileSync(new URL("../../../lib/db/src/schema/orders.ts", import.meta.url), "utf8");
  assert.match(schema, /orders_evm_funding_ref_uidx/);
});
test("R24 admission binds authenticated wallet to verified maker in source", () => {
  const orders = fs.readFileSync(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.match(orders, /verifyEvmSignature\(body\.walletAddress, authMsg, evmSig\)/);
  assert.match(orders, /walletAddress: body\.walletAddress,\s*\n\s*nonce: String\(body\.nonce\)/);
  assert.match(orders, /FUNDING_REF_ALREADY_CONSUMED/);
  const escrow = fs.readFileSync(new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url), "utf8");
  assert.match(escrow, /args\.maker\.toLowerCase\(\) === params\.walletAddress\.toLowerCase\(\)/);
  assert.match(escrow, /remainingBaseAmount !== terms\.baseAmount/);
});
