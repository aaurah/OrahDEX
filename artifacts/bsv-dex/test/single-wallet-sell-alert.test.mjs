import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  atomicBatchSupported,
  buildAtomicSendCallsParams,
  extractCallsId,
  isUnsupportedBatchError,
  isWalletRejection,
  parseCallsStatus,
  trimOrderQuantity,
} from "../src/lib/eip5792Batch.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [mobile, desktop, escrow, toast] = await Promise.all([
  read("../src/pages/mobile/MobileTrade.tsx"),
  read("../src/components/trading/OrderForm.tsx"),
  read("../src/lib/escrow.ts"),
  read("../src/components/ui/toast.tsx"),
]);

test("EIP-5792 batch requires advertised atomic support on exact chain", () => {
  assert.equal(atomicBatchSupported({ "0x1": { atomic: { status: "ready" } } }, 1), true);
  assert.equal(atomicBatchSupported({ "0x1": { atomic: { status: "supported" } } }, 1), true);
  assert.equal(atomicBatchSupported({ "0x1": { atomic: { status: "unsupported" } } }, 1), false);
  assert.equal(atomicBatchSupported({ "0x89": { atomic: { status: "ready" } } }, 1), false);
  const params = buildAtomicSendCallsParams({
    from: "0x1111111111111111111111111111111111111111",
    chainId: 1,
    calls: [
      { to: "0x2222222222222222222222222222222222222222", data: "0x1234" },
      { to: "0x3333333333333333333333333333333333333333", data: "0x5678", value: 5n },
    ],
  });
  assert.equal(params[0].atomicRequired, true);
  assert.equal(params[0].calls[0].value, "0x0");
  assert.equal(params[0].calls[1].value, "0x5");
});

test("batch status and error classification fail closed", () => {
  assert.equal(extractCallsId({ id: "batch-1" }), "batch-1");
  assert.deepEqual(
    parseCallsStatus({ status: 200, receipts: [{ transactionHash: `0x${"a".repeat(64)}` }] }),
    { state: "success", txHash: `0x${"a".repeat(64)}` },
  );
  assert.equal(parseCallsStatus({ status: 500, receipts: [] }).state, "failed");
  assert.equal(isUnsupportedBatchError({ code: 4200 }), true);
  assert.equal(isUnsupportedBatchError({ code: 4001, message: "wallet_sendCalls rejected" }), false);
  assert.equal(isWalletRejection({ code: 4001 }), true);
});

test("escrow flow batches exact approve plus lock and never unlimited", () => {
  assert.match(escrow, /method: "wallet_getCapabilities"/);
  assert.match(escrow, /method: "wallet_sendCalls"/);
  assert.match(escrow, /buildApproveCalldata\(escrow, escrowAmount\)/);
  assert.doesNotMatch(escrow, /approve\([^)]*MaxUint|2n \*\* 256n - 1n/);
  assert.match(escrow, /if \(isWalletRejection\(error\)\) throw error;/);
  assert.match(escrow, /do not submit a duplicate order/);
});

test("mobile and desktop skip redundant personal_sign only on escrow route", () => {
  assert.match(mobile, /if \(!walletOrderbookAvailable\) \{\s*\/\/ Canonical message/);
  assert.match(desktop, /if \(!walletOrderbookAvailable\) \{\s*const timeInForce/);
  assert.match(mobile, /evmSignature: walletOrderbookAvailable \? undefined : evmSignature/);
  assert.match(desktop, /evmSignature: walletOrderbookAvailable \? undefined : evmSignature/);
  assert.match(desktop, /beforeLock: runPilotPreflight/);
});

test("success alert is foreground and price uses quote currency", () => {
  assert.match(toast, /z-\[150\]/);
  assert.match(mobile, /setOrderTypeOpen\(false\);\s*setShowOrderForm\(false\);\s*setBottomTab\("orders"\);/);
  assert.match(mobile, /fmt\(Number\(ordPriceDisplay\)\)\} \$\{ordQuote\}/);
  assert.doesNotMatch(mobile, /@ \$\$\{parseFloat\(ordPriceDisplay\)\.toLocaleString\(\)\}/);
  assert.match(desktop, /formatPrice\(parseFloat\(price\)\)\} \$\{quote\}/);
  assert.equal(trimOrderQuantity("375.00020941380103"), "375.00020941");
});

test("fundingRef drives locked copy and locked balance is separate", () => {
  assert.match(mobile, /const fundingRef = typeof data\?\.fundingRef/);
  assert.match(mobile, /Funds locked in Ethereum escrow until filled or canceled/);
  assert.match(mobile, /Locked in open orders/);
  assert.match(mobile, /o\.remainingQuantity \?\? o\.quantity/);
});
