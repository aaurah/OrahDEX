import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

async function loadReceiptWait() {
  const source = await read("../src/lib/receiptWait.ts");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: () => ({}) });
  return exports;
}

const hash = `0x${"b".repeat(64)}`;
const noSleep = async () => {};

test("null/RPC errors while polling are unknown, then mined receipt succeeds", async () => {
  const { waitForReceiptResilient } = await loadReceiptWait();
  const replies = [
    () => { throw new TypeError("null is not an object (evaluating 'e.message')"); },
    () => null,
    () => { throw new Error("429 rate limited"); },
    () => ({ status: "success", blockNumber: 100n }),
  ];
  let calls = 0;
  const receipt = await waitForReceiptResilient({
    txHash: hash,
    getReceipt: async () => replies[calls++](),
    sleep: noSleep,
  });
  assert.equal(receipt.status, "success");
  assert.equal(calls, 4);
});

test("reverted receipt is returned truthfully, not masked as unknown", async () => {
  const { waitForReceiptResilient } = await loadReceiptWait();
  const receipt = await waitForReceiptResilient({
    txHash: hash,
    getReceipt: async () => ({ status: "reverted", blockNumber: 100n }),
    sleep: noSleep,
  });
  assert.equal(receipt.status, "reverted");
});

test("deadline with only RPC errors reports unknown, never failure", async () => {
  const { waitForReceiptResilient, isReceiptConfirmationUnknown } = await loadReceiptWait();
  let clock = 0;
  await assert.rejects(
    () => waitForReceiptResilient({
      txHash: hash,
      getReceipt: async () => { throw new Error("proxy timeout"); },
      timeoutMs: 100,
      pollMs: 40,
      sleep: async ms => { clock += ms; },
      now: () => clock,
    }),
    error => {
      assert.equal(isReceiptConfirmationUnknown(error), true);
      assert.match(error.message, /may already have succeeded/);
      assert.match(error.message, /do not resubmit/);
      return true;
    },
  );
});

test("confirmations wait through unknown head reads", async () => {
  const { waitForReceiptResilient } = await loadReceiptWait();
  const heads = [
    () => { throw new Error("null response"); },
    () => 101n,
    () => 102n,
  ];
  let headCalls = 0;
  const receipt = await waitForReceiptResilient({
    txHash: hash,
    getReceipt: async () => ({ status: "success", blockNumber: 100n }),
    getBlockNumber: async () => heads[headCalls++](),
    confirmations: 3,
    sleep: noSleep,
  });
  assert.equal(receipt.status, "success");
  assert.equal(headCalls, 3);
});

test("toast viewport renders above mobile order sheets", async () => {
  const toast = await read("../src/components/ui/toast.tsx");
  const mobile = await read("../src/pages/mobile/MobileTrade.tsx");
  const toastZ = Number(toast.match(/fixed top-0[^"]*z-\[(\d+)\]/)?.[1]);
  const sheetZs = [...mobile.matchAll(/fixed inset-0 z-\[(\d+)\]/g)].map(m => Number(m[1]));
  assert.ok(sheetZs.length >= 2, "order sheets present");
  assert.ok(toastZ > Math.max(...sheetZs), `toast z-${toastZ} above sheets ${sheetZs}`);
  assert.ok(toastZ < 9999, "toast stays below AppKit wallet modal");
});

test("escrow approval/lock path uses resilient receipt polling", async () => {
  const escrow = await read("../src/lib/escrow.ts");
  assert.match(escrow, /waitForReceiptResilient/);
  assert.doesNotMatch(escrow, /\.waitForTransactionReceipt\(/);
  const mobile = await read("../src/pages/mobile/MobileTrade.tsx");
  assert.match(mobile, /Confirmation unknown — do not retry yet/);
});
