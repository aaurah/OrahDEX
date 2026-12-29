import assert from "node:assert/strict";
import test from "node:test";
import { AdminWalletChallengeStore } from "../src/lib/adminWalletChallengeStore.ts";
import { readFile } from "node:fs/promises";

const wallet = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const otherWallet = "0x3333333333333333333333333333333333333333";

test("admin wallet challenges for one address remain independently usable", () => {
  const store = new AdminWalletChallengeStore();
  store.issue(wallet, "nonce-1", "message-1", Date.now() + 60_000);
  store.issue(wallet.toUpperCase().replace("0X", "0x"), "nonce-2", "message-2", Date.now() + 60_000);

  const candidates = store.forWallet(wallet);
  assert.equal(candidates.length, 2);
  assert.equal(store.consume("nonce-1", wallet), true);
  assert.deepEqual(store.forWallet(wallet).map(([nonce]) => nonce), ["nonce-2"]);
});

test("challenge caps reject new entries without replacing the wallet's older challenge", () => {
  const store = new AdminWalletChallengeStore(2, 2);
  store.issue(wallet, "nonce-1", "message-1", Date.now() + 60_000);
  store.issue(wallet, "nonce-2", "message-2", Date.now() + 60_000);
  assert.throws(() => store.issue(wallet, "nonce-3", "message-3", Date.now() + 60_000), /Too many active/);
  assert.equal(store.consume("nonce-1", otherWallet), false);
  assert.equal(store.forWallet(wallet).length, 2);
  assert.throws(() => store.issue(otherWallet, "nonce-4", "message-4", Date.now() + 60_000), /capacity is full/);
  assert.deepEqual(store.forWallet(wallet).map(([nonce]) => nonce), ["nonce-1", "nonce-2"]);
});

test("expired admin wallet challenges are pruned and cannot be consumed", () => {
  const store = new AdminWalletChallengeStore();
  store.issue(wallet, "expired", "message", Date.now() - 1);
  assert.equal(store.consume("expired", wallet), false);
  assert.equal(store.forWallet(wallet).length, 0);
});

test("admin wallet login verifies against the matched nonce and consumes that nonce", async () => {
  const source = await readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8");
  assert.match(source, /pendingNonces\.forWallet\(address, getClientIp\(req\)\)/);
  assert.match(source, /pendingNonces\.consume\(matchedNonce, address\)/);
  assert.doesNotMatch(source, /pendingNonces\.set\(address\.toLowerCase\(\)/);
});
