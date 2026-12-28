import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const read = path => readFile(new URL(path, import.meta.url), "utf8");
async function loadHelper() {
  const exports = {};
  const source = await read("../src/lib/recoveryOrderActions.ts");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: () => ({}) });
  return exports;
}

const escrow = `0x${"1".repeat(40)}`;
const orderKey = `0x${"2".repeat(64)}`;
const lockTxHash = `0x${"3".repeat(64)}`;
const wallet = `0x${"a".repeat(40)}`;
const quarantined = { status: "recovery_quarantined", fundingRef: `evm-order:1:${escrow}:${orderKey}:${lockTxHash}` };

test("activation request binds exact order key and lock hash in proof context and body", async () => {
  const { buildRecoveryActivation } = await loadHelper();
  assert.deepEqual(JSON.parse(JSON.stringify(buildRecoveryActivation(quarantined, wallet))), {
    context: { action: "orders.activate-recovered-evm", lockTxHash, orderKey },
    body: { walletAddress: wallet, activateOrderKey: orderKey, lockTxHash },
  });
});

test("only quarantined orders with a valid escrow ref can activate", async () => {
  const { buildRecoveryActivation, isRecoveryQuarantined } = await loadHelper();
  assert.equal(isRecoveryQuarantined(quarantined), true);
  for (const order of [
    { ...quarantined, status: "open" },
    { ...quarantined, status: "cancelled" },
    { status: "recovery_quarantined", fundingRef: "ledger:1" },
    { status: "recovery_quarantined", fundingRef: `evm-order:1:${escrow}:0xzz:${lockTxHash}` },
    { status: "recovery_quarantined", fundingRef: null },
  ]) {
    assert.equal(isRecoveryQuarantined(order), false);
    assert.equal(buildRecoveryActivation(order, wallet), null);
  }
  assert.equal(buildRecoveryActivation(quarantined, "not-a-wallet"), null);
});

test("buttons are explicit-tap only; no activation or cancel fires on load", async () => {
  const mobile = await read("../src/pages/mobile/MobileTrade.tsx");
  assert.match(mobile, /isRecoveryQuarantined\(o\)/);
  assert.match(mobile, /onClick=\{\(\) => void handleActivateRecoveredOrder\(o\)\}/);
  assert.match(mobile, /Cancel \/ refund/);
  assert.match(mobile, /onClick=\{\(\) => handleCancelOrder\(o\)\}/);
  // Handler is only referenced from the button, never from an effect/poll.
  assert.equal(mobile.match(/handleActivateRecoveredOrder/g).length, 2);
  assert.doesNotMatch(mobile, /useEffect\([^)]*handleActivateRecoveredOrder/);
});
