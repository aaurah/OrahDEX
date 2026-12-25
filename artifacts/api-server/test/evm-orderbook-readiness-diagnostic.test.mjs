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

test("live relayer probe distinguishes funding, RPC and invalid gas without exposing values", async () => {
  const probe = diagnosticModule.checkOrderbookRelayerGasReserve;
  const gas = 123_456_789_123_456_789n;
  const minimum = 2_000_000n * gas;
  assert.equal(await probe(async () => minimum, async () => gas), "ready");
  assert.equal(await probe(async () => minimum - 1n, async () => gas), "insufficient_gas");
  assert.equal(await probe(async () => minimum + 1n, async () => gas), "ready");
  assert.equal(await probe(async () => 0n, async () => 1n), "insufficient_gas");
  for (const invalidGas of [0n, -1n]) {
    assert.equal(await probe(async () => minimum, async () => invalidGas), "gas_price_unreadable");
  }
  const fail = () => { throw new Error("offline fixture private upstream detail"); };
  assert.equal(await probe(fail, async () => gas), "balance_unreadable");
  assert.equal(await probe(async () => minimum, fail), "gas_price_unreadable");
  assert.equal(await probe(fail, fail), "balance_unreadable");
  assert.equal(await probe(async () => -1n, async () => gas), "balance_unreadable");
});

test("settlement and readiness normalize key whitespace consistently without changing keys", () => {
  const start = escrowSource.indexOf("export function selectActiveRelayerKey");
  const end = escrowSource.indexOf("type RelayerPreflightAccount", start);
  const account = escrowSource.slice(start, end);
  assert.match(account, /env\.EVM_ORDERBOOK_RELAYER_KEY\?\.trim\(\)/);
  assert.match(account, /return primary \|\| undefined/);
  assert.doesNotMatch(account, /EVM_WALLET_SECRET/);
  assert.match(account, /selectActiveRelayerKey\(\) \|\| ""/);
  assert.match(account, /privateKeyToAccount\(key\)/);
  assert.equal((escrowSource.match(/selectActiveRelayerKey\(\)/g) ?? []).length, 3);
  assert.doesNotMatch(escrowSource, /EVM_ORDERBOOK_RELAYER_KEY \?\? process\.env\.EVM_WALLET_SECRET/);
  const config = escrowSource.slice(
    escrowSource.indexOf("export async function getEvmOrderbookEscrowConfig"),
    escrowSource.indexOf("export async function verifyEvmOrderLock"),
  );
  assert.match(config, /checkOrderbookRelayerGasReserve/);
  assert.match(config, /relayer_is_escrow_owner/);
  assert.match(config, /account\.address\.toLowerCase\(\) === deployed\.owner\.toLowerCase\(\)/);
  assert.match(config, /relayerStatus !== "ready"/);
  assert.match(config, /available: false/);
  assert.doesNotMatch(config, /sendTransaction|writeContract|sendRawTransaction/);
});

test("relayer reserve diagnostic uses the same two-million-gas threshold", () => {
  const { hasOrderbookRelayerGasReserve } = diagnosticModule;
  assert.equal(hasOrderbookRelayerGasReserve("2000000000000000", 1_000_000_000n), true);
  assert.equal(hasOrderbookRelayerGasReserve("1999999999999999", 1_000_000_000n), false);
  assert.equal(hasOrderbookRelayerGasReserve(null, 1_000_000_000n), null);
  assert.equal(hasOrderbookRelayerGasReserve("not-a-number", 1_000_000_000n), null);
});

test("readiness diagnostics are exposed only through the protected admin router", () => {
  assert.match(adminSource, /router\.use\(\(req, res, next\)[\s\S]*requireAdminToken\(req, res, \(\) => \{[\s\S]*if \(!session\)[\s\S]*res\.status\(401\)[\s\S]*canAdminSessionAccess\(session, requiredPermission\)[\s\S]*res\.status\(403\)/);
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

test("escrow config names the exact relayer blocker and trims pasted secrets", () => {
  assert.match(escrowSource, /reason: "relayer_not_configured" as const/);
  assert.match(escrowSource, /reason: "relayer_gas_low" as const/);
  assert.match(escrowSource, /reason: "escrow_not_verified" as const/);
  const fnStart = escrowSource.indexOf("export function selectActiveRelayerKey");
  const fnEnd = escrowSource.indexOf("type RelayerPreflightAccount", fnStart);
  const relayerAccount = escrowSource.slice(fnStart, fnEnd);
  assert.match(relayerAccount, /env\.EVM_ORDERBOOK_RELAYER_KEY\?\.trim\(\)/);
  assert.match(relayerAccount, /primary \|\| undefined/);
  assert.doesNotMatch(relayerAccount, /EVM_WALLET_SECRET/);
});


test("orderbook relayer selector trims only its dedicated key", async () => {
  const start = escrowSource.indexOf("export function selectActiveRelayerKey");
  const end = escrowSource.indexOf("\nfunction getRelayerAccount()", start);
  assert.ok(start >= 0 && end > start);
  const snippet = escrowSource.slice(start, end);
  const transformedSnippet = await transform(snippet, { loader: "ts", format: "esm" });
  const selectorModule = await import(
    `data:text/javascript;base64,${Buffer.from(transformedSnippet.code).toString("base64")}`
  );
  const select = selectorModule.selectActiveRelayerKey;
  assert.equal(select({ EVM_ORDERBOOK_RELAYER_KEY: " primary ", EVM_WALLET_SECRET: "fallback" }), "primary");
  assert.equal(select({ EVM_ORDERBOOK_RELAYER_KEY: "   ", EVM_WALLET_SECRET: " fallback " }), undefined);
  assert.equal(select({ EVM_ORDERBOOK_RELAYER_KEY: "", EVM_WALLET_SECRET: "fallback" }), undefined);
  assert.equal(select({ EVM_ORDERBOOK_RELAYER_KEY: "  ", EVM_WALLET_SECRET: " " }), undefined);
  assert.equal(select({}), undefined);
});
