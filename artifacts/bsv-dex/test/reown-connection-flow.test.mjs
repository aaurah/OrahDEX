import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/reownConnectionFlow.ts", import.meta.url), "utf8");
const exports = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports, Promise });

function harness({ connected = false, active, sessions = [], disconnect, open, beforeOpen, accountUnavailable = false, confirmRecovery = () => true, ready } = {}) {
  const connections = new Map(sessions);
  const calls = [];
  let disconnects = 0;
  const flow = exports.createReownConnectionFlow({
    getAccount: () => accountUnavailable ? undefined : { isConnected: connected, caipAddress: active },
    getConnections: () => connections,
    beforeOpen,
    ready,
    confirmRecovery,
    clearWalletConnect: ns => {
      connections.set(ns, (connections.get(ns) ?? []).filter(c => c.connectorId !== "walletConnect"));
    },
    open: async target => {
      calls.push(JSON.parse(JSON.stringify(target)));
      await open?.(target);
    },
    disconnect: async () => {
      disconnects++;
      await disconnect?.();
      connections.clear();
    },
  });
  return { flow, calls, connections, disconnects: () => disconnects };
}

test("a fresh picker does not invent a namespace or disconnect a wallet", async () => {
  const h = harness();
  await h.flow.open();
  assert.deepEqual(h.calls, [{ view: "Connect" }]);
  assert.equal(h.disconnects(), 0);
});

for (const namespace of ["eip155", "solana", "bip122"]) {
  test(`fresh ${namespace} connections retain the explicitly requested namespace`, async () => {
    const h = harness();
    await h.flow.open(namespace);
    assert.deepEqual(h.calls, [{ view: "Connect", namespace }]);
  });
}

test("an existing WalletConnect session opens management, not the disabled Connect list", async () => {
  const h = harness({
    connected: true, active: "eip155:1:0x123",
    sessions: [["eip155", [{ connectorId: "walletConnect" }]]],
  });
  await h.flow.open("eip155");
  assert.deepEqual(h.calls, [{ view: "Account", namespace: "eip155" }]);
  assert.equal(h.disconnects(), 0);
  assert.equal(h.connections.size, 1);
});

test("confirmed inactive-session recovery restores the fresh picker without disconnecting live wallets", async () => {
  const h = harness({ sessions: [["eip155", [{ connectorId: "walletConnect" }]]] });
  await h.flow.open("eip155");
  assert.deepEqual(h.calls, [{ view: "Connect", namespace: "eip155" }]);
  assert.deepEqual(h.connections.get("eip155"), []);
  assert.equal(h.disconnects(), 0);
});

test("an uninitialized account is not mistaken for an inactive session", async () => {
  const h = harness({
    accountUnavailable: true,
    sessions: [["eip155", [{ connectorId: "walletConnect" }]]],
  });
  await assert.rejects(h.flow.open(), /still initializing/);
  assert.equal(h.connections.get("eip155").length, 1);
});

test("a WalletConnect session on another namespace cannot silently disable the fresh picker", async () => {
  const h = harness({ sessions: [["solana", [{ connectorId: "walletConnect" }]]] });
  await h.flow.open("eip155");
  assert.deepEqual(h.calls, [{ view: "Connect", namespace: "eip155" }]);
  assert.equal(h.disconnects(), 0);
});

test("management prefers the requested WalletConnect namespace without deleting other sessions", async () => {
  const h = harness({ sessions: [
    ["eip155", [{ connectorId: "walletConnect" }]],
    ["bip122", [{ connectorId: "walletConnect" }]],
  ], connected: true });
  await h.flow.open("bip122");
  assert.deepEqual(h.calls, [{ view: "Account", namespace: "bip122" }]);
  assert.equal(h.connections.size, 2);
});

test("a healthy injected account opens account management", async () => {
  const h = harness({ connected: true, active: "eip155:1:0x123" });
  await h.flow.open();
  assert.deepEqual(h.calls, [{ view: "Account", namespace: "eip155" }]);
});

test("an inactive injected record does not prevent a fresh connection", async () => {
  const h = harness({ sessions: [["eip155", [{ connectorId: "injected" }]]] });
  await h.flow.open("eip155");
  assert.deepEqual(h.calls, [{ view: "Connect", namespace: "eip155" }]);
});

test("picker waits for pending disconnect, then reads fresh session state", async () => {
  let finish;
  let ready = false;
  const pending = new Promise(resolve => { finish = resolve; });
  const h = harness({
    sessions: [["eip155", [{ connectorId: "walletConnect" }]]],
    disconnect: () => pending,
    beforeOpen: () => { ready = true; },
  });
  const disconnecting = h.flow.disconnect();
  assert.equal(h.flow.disconnect(), disconnecting);
  const opening = h.flow.open("eip155");
  await Promise.resolve();
  assert.deepEqual(h.calls, []);
  assert.equal(ready, false);
  finish();
  await Promise.all([disconnecting, opening]);
  assert.deepEqual(h.calls, [{ view: "Connect", namespace: "eip155" }]);
  assert.equal(h.disconnects(), 1);
  assert.equal(ready, true);
});

test("failed pending disconnect prevents reopening over an unresolved session", async () => {
  let fail;
  const h = harness({ disconnect: () => new Promise((_, reject) => { fail = reject; }) });
  const disconnecting = h.flow.disconnect();
  const opening = h.flow.open();
  await Promise.resolve();
  fail(new Error("MOCK disconnect failed"));
  await assert.rejects(disconnecting, /disconnect failed/);
  await assert.rejects(opening, /disconnect failed/);
  assert.deepEqual(h.calls, []);
});

test("SDK modal failures are propagated, not reported as a successful connection", async () => {
  const h = harness({ open: async () => { throw new Error("MOCK modal failed"); } });
  await assert.rejects(h.flow.open(), /modal failed/);
  assert.equal(h.disconnects(), 0);
});

test("production wrapper uses session-aware flow and preserves the parent-dialog cleanup", async () => {
  const wrapper = await readFile(new URL("../src/lib/reown-appkit.ts", import.meta.url), "utf8");
  const chooser = await readFile(new URL("../src/components/WalletChooserDialog.tsx", import.meta.url), "utf8");
  assert.match(wrapper, /await connectionFlow\.open\(namespace\)/);
  assert.match(wrapper, /getConnections: \(\) => ConnectionController\.state\.connections/);
  assert.match(wrapper, /return operation;/);
  assert.match(wrapper, /ready: \(\) => appKit\.ready\(\)/);
  assert.match(wrapper, /confirmRecovery: \(\) => window\.confirm/);
  assert.match(chooser, /onCloseAutoFocus=/);
  assert.match(chooser, /window\.setTimeout\(\(\) => \{\s*void openReownModal\(\)/);
});

test("declining recovery leaves every session untouched and does not open a disabled picker", async () => {
  const h = harness({
    sessions: [["eip155", [{ connectorId: "walletConnect" }]]],
    confirmRecovery: () => false,
  });
  assert.equal(await h.flow.open(), false);
  assert.equal(h.connections.get("eip155").length, 1);
  assert.deepEqual(h.calls, []);
  assert.equal(h.disconnects(), 0);
});

test("recovery preserves injected connection records", async () => {
  const h = harness({ sessions: [
    ["eip155", [{ connectorId: "walletConnect" }, { connectorId: "injected" }]],
    ["solana", [{ connectorId: "injected" }]],
  ] });
  await h.flow.open();
  assert.deepEqual(h.connections.get("eip155"), [{ connectorId: "injected" }]);
  assert.deepEqual(h.connections.get("solana"), [{ connectorId: "injected" }]);
});

test("the SDK restoration promise completes before inspecting or resetting sessions", async () => {
  let finish;
  let prompts = 0;
  const ready = new Promise(resolve => { finish = resolve; });
  const h = harness({
    sessions: [["eip155", [{ connectorId: "walletConnect" }]]],
    ready: () => ready,
    confirmRecovery: () => { prompts++; return true; },
  });
  const opening = h.flow.open();
  await Promise.resolve();
  assert.equal(prompts, 0);
  finish();
  await opening;
  assert.equal(prompts, 1);
});

test("a wallet reconnecting during the recovery prompt is not cleared", async () => {
  let state = false;
  const sessions = new Map([["eip155", [{ connectorId: "walletConnect" }]]]);
  let cleared = false;
  const flow = exports.createReownConnectionFlow({
    getAccount: namespace => ({ isConnected: namespace === "solana" && state }),
    getConnections: () => sessions,
    confirmRecovery: () => { state = true; return true; },
    clearWalletConnect: () => { cleared = true; },
    open: async () => {},
    disconnect: async () => {},
  });
  await assert.rejects(flow.open(), /session changed/);
  assert.equal(cleared, false);
});
