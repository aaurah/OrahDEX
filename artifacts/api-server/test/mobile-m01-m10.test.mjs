import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { classifySpotRoute } from "../src/lib/spotTradingFlags.mjs";

const read = (p) => readFile(new URL(`../../../${p}`, import.meta.url), "utf8");

test("M04 receipt sync reachable under kill, prepare gated", () => {
  assert.equal(classifySpotRoute("POST", "/orders/abc/retry-sync", {}), null);
  assert.equal(classifySpotRoute("POST", "/orders/abc/retry-prepare", {}), "trading");
});

test("M01/M02/M03 mobile escrow: relayer-only, persisted hash, re-preflight", async () => {
  const escrow = await read("artifacts/bsv-dex/src/lib/escrow.ts");
  assert.match(escrow, /relayer-only/);
  assert.match(escrow, /beforeLock/);
  const trade = await read("artifacts/bsv-dex/src/pages/mobile/MobileTrade.tsx");
  assert.match(trade, /orahdex:escrow-lock:v1/);
  assert.match(trade, /beforeLock: runPilotPreflight/);
  assert.match(trade, /Verified escrow orders do not need a redundant personal_sign/);
  assert.doesNotMatch(trade, /Order signature expired before escrow lock/);
});

test("M05/M06/M07/M09 native: no unsigned withdraw, watch-only, no mock orders", async () => {
  const withdraw = await read("artifacts/aura-dex-mobile/components/WithdrawSheet.tsx");
  assert.doesNotMatch(withdraw, /\/api\/withdrawals|EXPO_PUBLIC_DOMAIN/);
  assert.match(withdraw, /getWebsiteUrl/);
  const ctx = await read("artifacts/aura-dex-mobile/context/WalletContext.tsx");
  assert.match(ctx, /watchOnly: true/);
  const portfolio = await read("artifacts/aura-dex-mobile/app/(tabs)/portfolio.tsx");
  assert.doesNotMatch(portfolio, /MOCK_ORDERS/);
});

test("M08/M10 NFT preflight + bridge execution is code-disabled", async () => {
  const nft = await read("artifacts/bsv-dex/src/pages/mobile/MobileNFT.tsx");
  assert.match(nft, /preflight BEFORE payment/);
  assert.match(nft, /PAID_NFT_DISABLED/);
  const bridge = await read("artifacts/api-server/src/routes/bridgeAgg.ts");
  assert.match(bridge, /executionSurfaceUnavailable\("bridgeTransactions"\)/);
  assert.doesNotMatch(bridge, /provider\.buildTx|getProvider/);
  const panel = await read("artifacts/bsv-dex/src/components/BridgeAggPanel.tsx");
  assert.match(panel, /const BRIDGE_TRANSACTION_EXECUTION_ENABLED = false/);
  const buildRoute = panel.slice(panel.indexOf("async function buildTx()"));
  assert.ok(buildRoute.indexOf("if (!BRIDGE_TRANSACTION_EXECUTION_ENABLED)") < buildRoute.indexOf("/bridge-agg/build-tx"));
});
