import test from "node:test";
import assert from "node:assert/strict";
import { htlcSigningGuard } from "../src/lib/htlcSigningGuard.ts";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const TOKEN = "0x2222222222222222222222222222222222222222";
const NOW = 1_800_000_000;
const lock = {
  contractAddress: CONTRACT,
  lockId: `0x${"ab".repeat(32)}`,
  amount: "1000",
  tokenAddress: TOKEN,
  timelockUnix: NOW + 3600,
  calldata: "0x12345678abcdef",
};
const guard = (overrides = {}, session = CONTRACT, chainId = 1) =>
  htlcSigningGuard({
    lock: { ...lock, ...overrides },
    sessionContractAddress: session,
    chainId,
    nowSeconds: NOW,
  });

test("R30-T5 verified session-bound lock is signable", () => {
  assert.deepEqual(guard(), { allowed: true, reason: null });
  // Case-insensitive contract match; native-ETH lock (no token) also fine.
  assert.equal(guard({ tokenAddress: null }, CONTRACT.toUpperCase().replace("0X", "0x")).allowed, true);
});

test("R30-T5 arbitrary/mismatched contract never prompts a signature", () => {
  assert.equal(guard({ contractAddress: TOKEN }).allowed, false); // != session
  assert.equal(guard({}, null).allowed, false); // unverified session
  assert.equal(guard({ contractAddress: null }).allowed, false);
  assert.equal(guard({ contractAddress: "UNDEPLOYED" }, "UNDEPLOYED").allowed, false);
  assert.equal(guard({ contractAddress: "0x0000000000000000000000000000000000000000" },
    "0x0000000000000000000000000000000000000000").allowed, false);
});

test("R30-T5 malformed lock terms fail closed", () => {
  assert.equal(guard({ tokenAddress: CONTRACT }).allowed, false); // approve to contract-as-token
  assert.equal(guard({ tokenAddress: "not-an-address" }).allowed, false);
  assert.equal(guard({ amount: "0" }).allowed, false);
  assert.equal(guard({ amount: "-5" }).allowed, false);
  assert.equal(guard({ amount: "1.5" }).allowed, false);
  assert.equal(guard({ lockId: "0x1234" }).allowed, false);
  assert.equal(guard({ calldata: "0x123" }).allowed, false);
  assert.equal(guard({ calldata: "deadbeef" }).allowed, false);
  assert.equal(guard({ timelockUnix: NOW - 1 }).allowed, false);
  assert.equal(guard({}, CONTRACT, 999).allowed, false); // unsupported chain
});
