import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../src/", import.meta.url);
const [desktopForm, mobileTrade, spotPage] = await Promise.all([
  readFile(new URL("components/trading/OrderForm.tsx", root), "utf8"),
  readFile(new URL("pages/mobile/MobileTrade.tsx", root), "utf8"),
  readFile(new URL("pages/Spot.tsx", root), "utf8"),
]);
const pureReadinessSource = await readFile(
  new URL("../src/lib/ethereumOrderbookReadiness.ts", import.meta.url),
  "utf8",
);

test("Ethereum readiness fails closed on every public activation gate", () => {
  for (const field of [
    "matcherEnabled",
    "escrowEnabled",
    "relayerGasReady",
    "mainnetRpcVerified",
    "escrowInterfaceVerified",
  ]) {
    assert.match(pureReadinessSource, new RegExp(`!activation\\.${field}`));
  }
  assert.match(pureReadinessSource, /walletChainId !== 1/);
  assert.match(pureReadinessSource, /requestFailed \|\| !readiness/);
});

test("readiness blocker explains each disabled state and lets only verified routes pass", () => {
  assert.match(pureReadinessSource, /return null;/);
  assert.match(pureReadinessSource, /Ethereum wallet order matching is disabled or paused by admin/);
  assert.match(pureReadinessSource, /Ethereum wallet escrow is disabled or paused by admin/);
  assert.match(pureReadinessSource, /Ethereum Mainnet RPC or escrow contract interface verification failed/);
  assert.match(pureReadinessSource, /Ethereum relayer or gas reserve readiness check did not pass/);
  assert.match(pureReadinessSource, /No verified wallet-orderbook escrow settlement and refund\/recovery path/);
  assert.match(pureReadinessSource, /readiness could not be verified\. New wallet-funded orders are disabled/);
  assert.match(pureReadinessSource, /Switch wallet to Ethereum Mainnet \(chain ID 1\)/);
});

test("desktop order entry only spends verified wallet balances and fails closed", () => {
  assert.match(desktopForm, /walletChainId === 1/);
  assert.match(desktopForm, /tradingReadinessQuery\.data\?\.routes\.ethereumWalletOrderbook\.available === true/);
  assert.match(desktopForm, /const walletOrderbookViewOnly =\s*shouldUseEthereumOrderbookEscrow && !walletOrderbookAvailable/);
  assert.match(desktopForm, /const usesApiBalance = !walletOrderbookAvailable && !walletOrderbookViewOnly/);
  assert.match(desktopForm, /walletOrderbookViewOnly\s*\?\s*0/);
  assert.match(desktopForm, /walletOrderbookFailureMessage/);
});

test("mobile order entry disables quick fills and submissions when readiness is unavailable", () => {
  assert.match(mobileTrade, /walletChainId === 1/);
  assert.match(mobileTrade, /const walletOrderbookViewOnly =\s*canCheckEthereumOrderbook && !walletOrderbookAvailable/);
  assert.match(mobileTrade, /disabled=\{externalWalletOrderbookUnavailable \|\| available <= 0 \|\| balancesPending/);
  assert.match(mobileTrade, /disabled=\{!address \|\| available <= 0 \|\| balancesPending \|\| externalWalletOrderbookUnavailable/);
  assert.match(mobileTrade, /walletOrderbookFailureMessage\} No order was submitted/);
});

test("spot summary uses verified Ethereum mainnet readiness, not an unknown-chain default", () => {
  assert.match(spotPage, /walletChainId === 1/);
  assert.match(spotPage, /tradingReadinessQuery\.data\?\.routes\.ethereumWalletOrderbook\.available === true/);
  assert.doesNotMatch(spotPage, /\(walletChainId \?\? 1\) === 1/);
});

test("relayer failures name the actionable cause instead of a generic check", () => {
  assert.match(pureReadinessSource, /relayerReason === "relayer_not_configured"/);
  assert.match(pureReadinessSource, /relayerReason === "relayer_gas_low"/);
  assert.match(pureReadinessSource, /signing key is not configured on the server/);
  assert.match(pureReadinessSource, /too little ETH for gas/);
});
