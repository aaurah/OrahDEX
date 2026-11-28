import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTransakWidgetParams,
  getTransakApiHosts,
  isValidTransakWidgetUrl,
  normalizeTransakEnvironment,
  validateTransakPurchase,
} from "../src/lib/transakCheckout.mjs";

const validEvmAddress = "0x1111111111111111111111111111111111111111";

test("validates supported EVM purchase details and locks the selected network and wallet", () => {
  const result = validateTransakPurchase({
    asset: "ETH",
    fiat: "USD",
    amount: "100",
    address: validEvmAddress,
    paymentMethod: "card",
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.network, "ethereum");

  const params = buildTransakWidgetParams(result.value, {
    apiKey: "public-widget-key",
    environment: "STAGING",
    referrerDomain: "orahdex.com",
  });
  assert.equal(params.cryptoCurrencyCode, "ETH");
  assert.equal(params.network, "ethereum");
  assert.equal(params.walletAddress, validEvmAddress);
  assert.equal(params.disableWalletAddressForm, true);
  assert.equal(params.defaultPaymentMethod, "credit_debit_card");
});

test("rejects unsupported assets, fiat, payment methods, and network-mismatched address formats", () => {
  const base = { fiat: "USD", amount: 100, address: validEvmAddress, paymentMethod: "card" };
  assert.match(validateTransakPurchase({ ...base, asset: "BSV" }).error, /not supported/i);
  assert.match(validateTransakPurchase({ ...base, asset: "ETH", fiat: "XYZ" }).error, /fiat currency/i);
  assert.match(validateTransakPurchase({ ...base, asset: "BTC" }).error, /bitcoin wallet address/i);
  assert.match(validateTransakPurchase({ ...base, asset: "ETH", paymentMethod: "apple" }).error, /payment method/i);
});

test("rejects invalid amounts and never creates a checkout URL for invalid input", () => {
  const base = { asset: "SOL", fiat: "USD", address: "11111111111111111111111111111111", paymentMethod: "google" };
  assert.match(validateTransakPurchase({ ...base, amount: 0 }).error, /amount/i);
  assert.match(validateTransakPurchase({ ...base, amount: 50001 }).error, /amount/i);
  assert.match(validateTransakPurchase({ ...base, amount: 100, address: "0x2222222222222222222222222222222222222222" }).error, /solana wallet address/i);
});

test("uses separate Transak staging and production API hosts and defaults safely to staging", () => {
  assert.equal(normalizeTransakEnvironment("PRODUCTION"), "PRODUCTION");
  assert.equal(normalizeTransakEnvironment(undefined), "STAGING");
  assert.throws(() => normalizeTransakEnvironment("invalid"), /must be STAGING or PRODUCTION/);
  assert.match(getTransakApiHosts("STAGING").widget, /api-gateway-stg/);
  assert.match(getTransakApiHosts("PRODUCTION").widget, /api-gateway\.transak\.com/);
});

test("accepts only Transak widget hosts for the final redirect", () => {
  assert.equal(isValidTransakWidgetUrl("https://global.transak.com?sessionId=abc"), true);
  assert.equal(isValidTransakWidgetUrl("https://global-stg.transak.com?sessionId=abc"), true);
  assert.equal(isValidTransakWidgetUrl("https://evil.example/"), false);
  assert.equal(isValidTransakWidgetUrl("javascript:alert(1)"), false);
});
