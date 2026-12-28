import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

// Regression 1: every refresh popped iOS "Open this page in 'Rabby Wallet'?".
// The duplicate wagmi reconnect-on-mount path raced AppKit init; the wallet
// must open only from an explicit Connect/trade tap.
//
// Regression 2: PR #139/#141 set AppKit enableReconnect:false, which in
// @reown/appkit 1.8.x actively disconnects and DELETES the stored
// WalletConnect session on every page load — wallet showed disconnected
// after every refresh, and silent restore found no session. AppKit session
// persistence must stay enabled; restore waits for AppKit ready, only
// reconnects already-authorized connectors, verifies the restored address
// matches the persisted one, and never fakes connected state.

const appkit = await readFile(new URL("../src/lib/reown-appkit.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../src/production-main.tsx", import.meta.url), "utf8");
const app = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");

const restoreSource = await readFile(
  new URL("../src/lib/walletSessionRestore.ts", import.meta.url), "utf8",
);
const restoreExports = {};
vm.runInNewContext(ts.transpileModule(restoreSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: restoreExports, Promise, setTimeout });

const ADDR = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
const OTHER = "0x1111111111111111111111111111111111111111";

function harness({
  connected = null,
  connectors = [],
  ready = async () => {},
  reconnect,
  expectedAddress = ADDR,
} = {}) {
  const calls = [];
  let current = connected;
  const adapter = {
    ready: async () => { calls.push("ready"); await ready(); },
    getConnectedAddress: () => current,
    connectors: () => connectors,
    reconnect: async (list) => {
      calls.push(`reconnect:${list.map((c) => c.id).join(",")}`);
      if (reconnect) await reconnect(list, (addr) => { current = addr; });
    },
    expectedAddress,
    readyTimeoutMs: 50,
    connectorTimeoutMs: 50,
  };
  return { adapter, calls, setConnected: (addr) => { current = addr; } };
}

function connector(id, authorized, type) {
  return { id, type, isAuthorized: async () => authorized };
}

test("AppKit session persistence stays enabled (false deletes the WC session)", () => {
  assert.ok(!appkit.includes("enableReconnect: false"));
  assert.ok(appkit.includes("enableReconnect: true"));
});

test("WagmiProvider does not reconnect on mount/refresh", () => {
  assert.ok(main.includes("reconnectOnMount: false"));
  assert.ok(!main.includes("reconnectOnMount: true"));
});

test("explicit user-tap wallet opening path remains available", () => {
  assert.ok(appkit.includes("export async function openReownModal"));
  assert.ok(appkit.includes("connectionFlow.open"));
});

test("restore waits for AppKit ready before checking connectors", async () => {
  let releaseReady;
  const gate = new Promise((resolve) => { releaseReady = resolve; });
  const checked = [];
  const h = harness({
    ready: () => gate,
    connectors: [{ id: "walletConnect", isAuthorized: async () => { checked.push(1); return true; } }],
    reconnect: async (_list, set) => set(ADDR),
  });
  const pending = restoreExports.restoreWalletSession(h.adapter);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(checked.length, 0);
  releaseReady();
  assert.equal(await pending, "restored");
  assert.deepEqual(h.calls, ["ready", "reconnect:walletConnect"]);
});

test("already-connected matching session restores without reconnect", async () => {
  const h = harness({ connected: ADDR.toLowerCase() });
  assert.equal(await restoreExports.restoreWalletSession(h.adapter), "restored");
  assert.deepEqual(h.calls, ["ready"]);
});

test("already-connected different address is a mismatch, never reconnected", async () => {
  const h = harness({
    connected: OTHER,
    connectors: [connector("walletConnect", true)],
  });
  assert.equal(await restoreExports.restoreWalletSession(h.adapter), "address-mismatch");
  assert.deepEqual(h.calls, ["ready"]);
});

test("unauthorized connectors never reconnect (no pairing/deeplink)", async () => {
  const h = harness({
    connectors: [connector("walletConnect", false), connector("injected", false, "injected")],
  });
  assert.equal(await restoreExports.restoreWalletSession(h.adapter), "no-session");
  assert.deepEqual(h.calls, ["ready"]);
});

test("only authorized connectors reconnect, WalletConnect preferred first", async () => {
  const h = harness({
    connectors: [
      connector("coinbaseWallet", true),
      connector("injected", false, "injected"),
      connector("walletConnect", true),
    ],
    reconnect: async (_list, set) => set(ADDR),
  });
  assert.equal(await restoreExports.restoreWalletSession(h.adapter), "restored");
  assert.deepEqual(h.calls, ["ready", "reconnect:walletConnect,coinbaseWallet"]);
});

test("reconnected address must match the persisted address", async () => {
  const h = harness({
    connectors: [connector("walletConnect", true)],
    reconnect: async (_list, set) => set(OTHER),
  });
  assert.equal(await restoreExports.restoreWalletSession(h.adapter), "address-mismatch");
});

test("ready timeout is unavailable, not no-session", async () => {
  const h = harness({ ready: () => new Promise(() => {}) });
  assert.equal(await restoreExports.restoreWalletSession(h.adapter), "unavailable");
});

test("restore runs before subscribing, only for a persisted Reown wallet", () => {
  const restoreAt = app.indexOf("restoreWalletSessionSilently(");
  const subscribeAt = app.indexOf("unsub = subscribeReownAccount");
  assert.ok(restoreAt > -1 && subscribeAt > restoreAt);
  assert.ok(app.includes('useWalletStore.getState().provider === "reown"'));
  // Transient restore failure must not clear the persisted wallet.
  assert.ok(app.includes('status === "unavailable"'));
});
