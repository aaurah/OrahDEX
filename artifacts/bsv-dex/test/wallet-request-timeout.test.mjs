import test from "node:test";
import assert from "node:assert/strict";
import { withWalletRequestTimeout } from "../src/lib/walletRequestTimeout.mjs";

test("wallet signature result passes through before the deadline", async () => {
  const result = await withWalletRequestTimeout(Promise.resolve("signature"), 100);
  assert.equal(result, "signature");
});

test("a stalled wallet request times out without returning a signature", async () => {
  await assert.rejects(
    withWalletRequestTimeout(new Promise(() => {}), 5),
    /No order was submitted/,
  );
});

test("stopping a wallet wait ignores a signature that resolves later", async () => {
  const controller = new AbortController();
  let resolveWalletRequest;
  const walletRequest = new Promise((resolve) => {
    resolveWalletRequest = resolve;
  });
  const waiting = withWalletRequestTimeout(walletRequest, 1_000, controller.signal);

  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  resolveWalletRequest("late signature");
  await Promise.resolve();
});

import { runWalletSignExclusive } from "../src/lib/walletSignQueue.ts";

test("cancelled-in-wallet prompt that never rejects times out and frees the sign queue", async () => {
  // WalletConnect-style cancel: underlying request never settles.
  const hung = runWalletSignExclusive(() => new Promise(() => {}), { timeoutMs: 10 });
  await assert.rejects(hung, /Wallet did not respond/);
  // Next Buy/Sell signature must not queue behind the hung request.
  const next = await runWalletSignExclusive(async () => "signature-2", { timeoutMs: 1_000 });
  assert.equal(next, "signature-2");
});

test("stopping the wait frees the sign queue immediately", async () => {
  const controller = new AbortController();
  const waiting = runWalletSignExclusive(() => new Promise(() => {}), {
    timeoutMs: 60_000,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(
    await runWalletSignExclusive(async () => "after-stop", { timeoutMs: 1_000 }),
    "after-stop",
  );
});

test("rejected (cancelled) signature does not block the next sign", async () => {
  const cancelled = Object.assign(new Error("User rejected"), { code: 4001 });
  await assert.rejects(
    runWalletSignExclusive(async () => { throw cancelled; }, { timeoutMs: 1_000 }),
    /User rejected/,
  );
  assert.equal(
    await runWalletSignExclusive(async () => "retry-ok", { timeoutMs: 1_000 }),
    "retry-ok",
  );
});
