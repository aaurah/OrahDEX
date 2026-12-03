import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transform } from "esbuild";

const diagnosticSource = await readFile(
  new URL("../src/lib/evmOrderbookDiagnostics.ts", import.meta.url),
  "utf8",
);
const escrowSource = await readFile(
  new URL("../src/lib/evmOrderbookEscrow.ts", import.meta.url),
  "utf8",
);
const adminSource = await readFile(
  new URL("../src/routes/admin.ts", import.meta.url),
  "utf8",
);
const transformed = await transform(diagnosticSource, { loader: "ts", format: "esm" });
const diagnosticModule = await import(
  `data:text/javascript;base64,${Buffer.from(transformed.code).toString("base64")}`
);

test("relayer reserve diagnostic uses the same two-million-gas threshold", () => {
  const { hasOrderbookRelayerGasReserve } = diagnosticModule;
  assert.equal(hasOrderbookRelayerGasReserve("2000000000000000", 1_000_000_000n), true);
  assert.equal(hasOrderbookRelayerGasReserve("1999999999999999", 1_000_000_000n), false);
  assert.equal(hasOrderbookRelayerGasReserve(null, 1_000_000_000n), null);
  assert.equal(hasOrderbookRelayerGasReserve("not-a-number", 1_000_000_000n), null);
});

test("readiness diagnostics are exposed only through the protected admin router", () => {
  assert.match(adminSource, /router\.use\(\(req, res, next\)[\s\S]*requireAdminToken\(req, res, next\)/);
  assert.match(
    adminSource,
    /router\.get\("\/security-vault\/evm-orderbook-readiness", requireAdminToken/,
  );
  assert.match(adminSource, /getEvmOrderbookLockReadinessDiagnostic\(\)/);
});

test("diagnostic does not inspect relayer keys outside production", () => {
  const diagnosticStart = escrowSource.indexOf("export async function getEvmOrderbookLockReadinessDiagnostic");
  const diagnosticEnd = escrowSource.indexOf("export async function settleEvmOrderFill", diagnosticStart);
  const diagnostic = escrowSource.slice(diagnosticStart, diagnosticEnd);
  assert.match(diagnostic, /if \(process\.env\.NODE_ENV === "production"\)/);
  assert.match(diagnostic, /not_checked_in_non_production/);
  assert.match(diagnostic, /balanceMeetsMinimumGas/);
  assert.doesNotMatch(diagnostic, /privateKey|balanceWei:|balanceEth:|gasPriceWei:/);
  assert.match(diagnostic, /transactionSent: false as const/);
});

test("production relayer diagnostics run independently of the matcher flag", () => {
  const diagnosticStart = escrowSource.indexOf("export async function getEvmOrderbookLockReadinessDiagnostic");
  const diagnosticEnd = escrowSource.indexOf("export async function settleEvmOrderFill", diagnosticStart);
  const diagnostic = escrowSource.slice(diagnosticStart, diagnosticEnd);
  assert.match(diagnostic, /const matcherEnabled = process\.env\.EVM_ORDERBOOK_MATCHING_ENABLED === "true"/);
  assert.match(diagnostic, /if \(process\.env\.NODE_ENV === "production"\)[\s\S]*inspectRelayerKey/);
  assert.doesNotMatch(diagnostic, /matcherEnabled && process\.env\.NODE_ENV === "production"/);
});
