import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  formatOrderbookReason,
  getCloudflareOrderbookBlockerMessage,
  verifyCloudflareOrderbookBeforeLock,
} from "../src/lib/ethereumOrderbookReadiness.ts";

const mobileSource = await readFile(
  new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url),
  "utf8",
);

const symbol = "A8/ETH";
const address = "0x1111111111111111111111111111111111111111";
const ready = { backend: "cloudflare-orderbook", chainId: 1, available: true, address, feeBps: 25, supportedPairs: [symbol] };

test("wallet balance cannot make a disabled or unverified escrow tradable", () => {
  assert.match(getCloudflareOrderbookBlockerMessage({ backend: "cloudflare-orderbook", chainId: 1, available: false, supportedPairs: [] }, symbol, 1), /disabled or not configured/);
  assert.match(getCloudflareOrderbookBlockerMessage(undefined, symbol, 1, true), /could not be verified/);
  assert.match(getCloudflareOrderbookBlockerMessage({ ...ready, address: undefined }, symbol, 1), /contract or pair support/);
  assert.match(getCloudflareOrderbookBlockerMessage({ ...ready, supportedPairs: [] }, symbol, 1), /contract or pair support/);
  assert.match(getCloudflareOrderbookBlockerMessage({ ...ready, feeBps: undefined }, symbol, 1), /contract or pair support/);
  assert.match(getCloudflareOrderbookBlockerMessage({ ...ready, available: false, reason: "Relayer gas is insufficient" }, symbol, 1), /Relayer gas is insufficient/);
});

test("only an enabled verified pair on Ethereum can use the wallet-funded route", () => {
  assert.equal(getCloudflareOrderbookBlockerMessage(ready, symbol, 1), null);
  assert.match(getCloudflareOrderbookBlockerMessage(ready, symbol, 56), /Switch wallet to Ethereum Mainnet/);
  assert.match(getCloudflareOrderbookBlockerMessage(ready, "A8/BNB", 1), /contract or pair support/);
});

test("relayer reason codes are never rendered as raw UI text", () => {
  for (const code of [
    "matching_disabled",
    "escrow_not_verified",
    "relayer_not_configured",
    "relayer_gas_low",
    "relayer_check_failed",
  ]) {
    const message = formatOrderbookReason(code, "fallback");
    assert.notEqual(message, code);
    assert.doesNotMatch(message, /^[a-z][a-z0-9_]*$/);
  }
  assert.equal(formatOrderbookReason("some_new_code", "fallback"), "fallback");
  assert.equal(formatOrderbookReason("A human sentence.", "fallback"), "A human sentence.");
  assert.equal(formatOrderbookReason(undefined, "fallback"), "fallback");
  assert.match(
    getCloudflareOrderbookBlockerMessage({ ...ready, available: false, reason: "relayer_gas_low" }, symbol, 1),
    /too little ETH for gas/,
  );
});

test("mobile escrow fallback formats codes instead of printing them", () => {
  assert.match(mobileSource, /formatOrderbookReason\(\s*evmOrderbookConfig\?\.reason/);
});

test("a fresh backend check stops a lock when readiness is lost or escrow changes", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ ...ready, available: false });
    await assert.rejects(verifyCloudflareOrderbookBeforeLock("/api", symbol, 1, ready), /No escrow lock was requested/);
    globalThis.fetch = async () => Response.json({ ...ready, address: "0x2222222222222222222222222222222222222222" });
    await assert.rejects(verifyCloudflareOrderbookBeforeLock("/api", symbol, 1, ready), /configuration changed/);
    globalThis.fetch = async () => Response.json(ready);
    await assert.doesNotReject(verifyCloudflareOrderbookBeforeLock("/api", symbol, 1, ready));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
