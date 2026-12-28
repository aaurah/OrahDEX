import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

// Regression: every refresh popped iOS "Open this page in 'Rabby Wallet'?".
// Cause: AppKit + Wagmi both auto-restored the WalletConnect session on
// page load, and iOS restoration navigates via the wallet universal link
// with no user tap. Wallet must open only from an explicit Connect/trade tap.

const appkit = await readFile(new URL("../src/lib/reown-appkit.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../src/production-main.tsx", import.meta.url), "utf8");

test("AppKit does not auto-reconnect a wallet session on page load", () => {
  assert.ok(appkit.includes("enableReconnect: false"));
  assert.ok(!appkit.includes("enableReconnect: true"));
});

test("WagmiProvider does not reconnect on mount/refresh", () => {
  assert.ok(main.includes("reconnectOnMount: false"));
  assert.ok(!main.includes("reconnectOnMount: true"));
});

test("explicit user-tap wallet opening path remains available", () => {
  assert.ok(appkit.includes("export async function openReownModal"));
  assert.ok(appkit.includes("connectionFlow.open"));
});
