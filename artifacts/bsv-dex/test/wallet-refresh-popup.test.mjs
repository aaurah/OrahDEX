import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

// Regression 1: every refresh popped iOS "Open this page in 'Rabby Wallet'?".
// Cause: AppKit + Wagmi both auto-restored the WalletConnect session on
// page load, and iOS restoration navigates via the wallet universal link
// with no user tap. Wallet must open only from an explicit Connect/trade tap.
//
// Regression 2: disabling all reconnect left the wallet showing disconnected
// after every refresh. A still-valid session must restore silently — only
// already-authorized connectors (injected accounts / live WalletConnect
// session in storage), never a new pairing/deeplink — and an expired or
// revoked session must fall back to disconnected, never fake-connected.

const appkit = await readFile(new URL("../src/lib/reown-appkit.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../src/production-main.tsx", import.meta.url), "utf8");
const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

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

test("silent restore only reconnects already-authorized connectors", () => {
  assert.ok(appkit.includes("export function restoreWalletSessionSilently"));
  assert.ok(appkit.includes("connector.isAuthorized()"));
  assert.ok(appkit.includes("reconnect(config, { connectors: authorized })"));
  // No authorized connector -> no reconnect attempt, no pairing/deeplink.
  assert.ok(appkit.includes("if (!authorized.length) return false"));
});

test("restore runs before subscribing, only for a persisted Reown wallet", () => {
  const restoreAt = app.indexOf("restoreWalletSessionSilently()");
  const subscribeAt = app.indexOf("unsub = subscribeReownAccount");
  assert.ok(restoreAt > -1 && subscribeAt > restoreAt);
  assert.ok(app.includes('useWalletStore.getState().provider === "reown"'));
});
