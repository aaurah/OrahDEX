import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const ordersRoute = await readFile(
  new URL("../src/routes/orders.ts", import.meta.url),
  "utf8",
);
const desktopOrderForm = await readFile(
  new URL("../../bsv-dex/src/components/trading/OrderForm.tsx", import.meta.url),
  "utf8",
);
const mobileTrade = await readFile(
  new URL("../../bsv-dex/src/pages/mobile/MobileTrade.tsx", import.meta.url),
  "utf8",
);

test("external non-EVM wallet orders fail closed before funding", () => {
  const gate = ordersRoute.indexOf(
    'if (isExternalWallet && !isExplicitOrahLedgerOrder && !isEvmAddress)',
  );
  const funding = ordersRoute.indexOf("verifyAndLockFunding({");
  assert.ok(gate >= 0 && funding > gate);
  assert.match(ordersRoute.slice(gate, funding), /WALLET_SETTLEMENT_UNAVAILABLE/);
  assert.match(ordersRoute, /externalEvmWalletOrder[\s\S]*chainId !== 1/);
});

test("external EVM wallet orders require the active Ethereum escrow route", () => {
  assert.match(ordersRoute, /externalEvmWalletOrder && !isEthereumOrderbookPair/);
  assert.match(ordersRoute, /externalEvmWalletOrder[\s\S]*ORDERBOOK_LOCK_REQUIRED/);
  assert.match(ordersRoute, /verifyEvmOrderLock\(\{/);
});

test("unsupported external wallet routes disable desktop and mobile quick-fill and submission", () => {
  assert.match(desktopOrderForm, /externalWalletOrderbookUnavailable/);
  assert.match(desktopOrderForm, /disabled=\{externalWalletOrderbookUnavailable \|\| availableAmt <= 0 \|\| \(walletOrderbookAvailable && !walletMax\.ready\)\}/);
  assert.match(desktopOrderForm, /!externalWalletOrderbookUnavailable/);

  assert.match(mobileTrade, /externalWalletOrderbookUnavailable/);
  assert.match(mobileTrade, /available <= 0 \|\| balancesPending \|\| externalWalletOrderbookUnavailable/);
  assert.match(mobileTrade, /externalWalletOrderbookUnavailable \|\| pairNetwork\.blocked/);
  assert.doesNotMatch(mobileTrade, /aboveLeMax|leMinData/);
});
