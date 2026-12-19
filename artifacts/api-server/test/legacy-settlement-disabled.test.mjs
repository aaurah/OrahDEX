import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(apiRoot, relativePath), "utf8");

test("legacy bridge status reads cannot change lock records or credit balances", () => {
  const source = readSource("src/routes/bridge.ts");
  const routeStart = source.indexOf('router.get("/htlc/:id"');
  const routeEnd = source.indexOf('router.post("/htlc/:id/cancel"', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const statusRoute = source.slice(routeStart, routeEnd);

  assert.match(statusRoute, /db\.select\(\)\.from\(htlcLocksTable\)/);
  assert.doesNotMatch(statusRoute, /db\.update|pool\.connect|creditConfirmed|checkHtlcFunding/);
  assert.match(statusRoute, /settlementPaused:\s*true/);
  assert.match(statusRoute, /recoveryNotice:/);
  assert.match(statusRoute, /id:\s*lock\.id/);
  assert.match(statusRoute, /htlcAddress:\s*lock\.htlcAddress/);
  assert.match(statusRoute, /fundingTxid:\s*lock\.fundingTxid/);
  assert.doesNotMatch(statusRoute, /secret\s*:\s*|secretHash\s*:|redeemScript\s*:/);
});

test("legacy BSV HTLC watchers and generic escrow release stay disabled", () => {
  const watcher = readSource("src/lib/htlcWatcher.ts");
  assert.match(watcher, /const HTLC_WATCHER_AUTOMATION_ENABLED = false/);
  assert.match(watcher, /if \(!HTLC_WATCHER_AUTOMATION_ENABLED\)\s*\{\s*logger\.warn[\s\S]*?return;\s*\}\s*logger\.info/);
  assert.match(watcher, /if \(!HTLC_WATCHER_AUTOMATION_ENABLED\) \{\s*throw new Error/);

  const relayer = readSource("src/lib/escrowRelayer.ts");
  const releaseStart = relayer.indexOf("export async function releaseEscrow(");
  const releaseEnd = relayer.indexOf("\n}\n", releaseStart);
  assert.ok(releaseStart >= 0 && releaseEnd > releaseStart);
  const releaseBody = relayer.slice(releaseStart, releaseEnd);
  assert.match(releaseBody, /ok:\s*false/);
  assert.match(releaseBody, /Automatic release of legacy generic escrow deposits is disabled/);
  assert.doesNotMatch(releaseBody, /sendTransaction|writeContract/);
});

test("legacy BSV cancellation fails before any database read or status change", () => {
  const source = readSource("src/routes/bsvIntent.ts");
  assert.match(source, /const BSV_HTLC_INTENTS_ENABLED = false/);
  const routeStart = source.indexOf('router.delete("/bsv-intent/:id"');
  const route = source.slice(routeStart);
  const guardAt = route.indexOf("if (!BSV_HTLC_INTENTS_ENABLED)");
  const queryAt = route.indexOf(".select()");
  assert.ok(routeStart >= 0 && guardAt >= 0 && queryAt > guardAt);
  assert.match(route.slice(guardAt, queryAt), /status\(503\)/);
  assert.match(route.slice(guardAt, queryAt), /no intent status changed/i);
});

test("legacy v1 BSV claim, refund, relay, and status paths stay paused before database access", () => {
  const source = readSource("src/routes/v1.ts");
  assert.match(source, /function legacyBridgeUnavailable\(\): boolean\s*\{\s*return true;\s*\}/);

  for (const marker of [
    'router.post("/bridge/reveal"',
    'router.post("/bridge/redeem"',
    'router.post("/bridge/refund"',
    'router.post("/bridge/relay"',
    'router.get("/bridge/:lockId"',
  ]) {
    const start = source.indexOf(marker);
    const end = source.indexOf("\nrouter.", start + marker.length);
    assert.ok(start >= 0, `missing legacy route ${marker}`);
    const route = source.slice(start, end >= 0 ? end : source.indexOf("export default router", start));
    const guardAt = route.indexOf("if (legacyBridgeUnavailable())");
    const queryAt = route.indexOf("db.select()");
    assert.ok(guardAt >= 0, `${marker} must retain its disabled gate`);
    assert.match(route.slice(guardAt, guardAt + 350), /status\(503\)/);
    assert.ok(queryAt < 0 || queryAt > guardAt, `${marker} must stop before reading legacy lock data`);
  }
});

test("paused cross-chain UI cannot send or present legacy statuses as completed", () => {
  const source = readFileSync(
    path.resolve(apiRoot, "../bsv-dex/src/components/trading/CrossChainSwapPanel.tsx"),
    "utf8",
  );
  assert.match(source, /const CROSS_CHAIN_INTENTS_ENABLED = false/);
  assert.match(source, /Legacy status — verify on-chain/);
  assert.match(source, /do not send new BSV to it/i);
  assert.match(source, /CROSS_CHAIN_INTENTS_ENABLED && isOrahWallet/);
  assert.match(source, /CROSS_CHAIN_INTENTS_ENABLED && refundable/);
});

test("cross-chain spot fills fail before any ledger mutation or BSV broadcast", () => {
  const source = readSource("src/lib/spotSettlement.ts");
  const rejectAt = source.indexOf("if (isCrossChain)");
  const ledgerAt = source.indexOf("await settleTrade(");
  const broadcastAt = source.indexOf("await broadcastSettlement(");
  assert.ok(rejectAt >= 0 && ledgerAt > rejectAt && broadcastAt > rejectAt);
  assert.match(source.slice(rejectAt, ledgerAt), /CROSS_CHAIN_HTLC_ERROR/);
  assert.doesNotMatch(source, /buildHtlc|registerHtlc|registerHtlcWatcher/);
});
