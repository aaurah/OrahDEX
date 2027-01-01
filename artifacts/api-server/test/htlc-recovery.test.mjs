// H1 (REAUDIT29) HTLC recovery — behavioural tests, positive + negative.
// Server evidence verification and UI signing guard are exercised as
// functions with crafted tx/receipt/lock/provider fixtures, not regex.
import test from "node:test";
import assert from "node:assert/strict";
import {
  HTLC_LOCKED_TOPIC,
  HTLC_MIN_CONFIRMATIONS,
  parseHtlcLockCalldata,
  verifyHtlcLockReceipt,
  bindHtlcLockState,
  htlcRefundCalldata,
} from "../src/lib/htlcRecovery.mjs";
import {
  htlcChainMeta,
  validateHtlcRefundInfo,
  htlcRefundSendDecision,
  ensureHtlcRefundWallet,
} from "../../bsv-dex/src/lib/htlcRecovery.mjs";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const SENDER = "0x2222222222222222222222222222222222222222";
const RECIPIENT = "0x3333333333333333333333333333333333333333";
const TOKEN = "0x4444444444444444444444444444444444444444";
const OTHER = "0x5555555555555555555555555555555555555555";
const ZERO = "0x0000000000000000000000000000000000000000";
const LOCK_ID = "0x" + "ab".repeat(32);
const SECRET_HASH = "0x" + "cd".repeat(32);
const TX_HASH = "0x" + "ef".repeat(32);
const BLOCK_HASH = "0x" + "12".repeat(32);
const TIMELOCK = 1_700_000_000;
const AMOUNT = 500_000_000_000_000_000n; // 0.5 native

const word = (hex) => hex.replace(/^0x/, "").padStart(64, "0");
const addrWord = (a) => "0".repeat(24) + a.slice(2).toLowerCase();
const uintWord = (n) => BigInt(n).toString(16).padStart(64, "0");

function lockEthCalldata(patch = {}) {
  return "0xce4bd42a"
    + word(patch.lockId ?? LOCK_ID)
    + word(patch.secretHash ?? SECRET_HASH)
    + addrWord(patch.recipient ?? RECIPIENT)
    + uintWord(patch.timelock ?? TIMELOCK);
}
function lockTokenCalldata(patch = {}) {
  return "0x2f13d0fe"
    + word(patch.lockId ?? LOCK_ID)
    + word(patch.secretHash ?? SECRET_HASH)
    + addrWord(patch.token ?? TOKEN)
    + uintWord(patch.amount ?? AMOUNT)
    + addrWord(patch.recipient ?? RECIPIENT)
    + uintWord(patch.timelock ?? TIMELOCK);
}
function lockedLog(patch = {}) {
  return {
    address: patch.address ?? CONTRACT,
    topics: [
      HTLC_LOCKED_TOPIC,
      patch.lockId ?? LOCK_ID,
      "0x" + addrWord(patch.sender ?? SENDER),
      "0x" + addrWord(patch.recipient ?? RECIPIENT),
    ],
    data: "0x"
      + addrWord(patch.token ?? ZERO)
      + uintWord(patch.amount ?? AMOUNT)
      + word(patch.secretHash ?? SECRET_HASH)
      + uintWord(patch.timelock ?? TIMELOCK),
  };
}
function fixture(patch = {}) {
  const tx = {
    hash: TX_HASH, from: SENDER, to: CONTRACT,
    input: lockEthCalldata(), value: AMOUNT,
    blockNumber: 100n, blockHash: BLOCK_HASH,
    ...(patch.tx ?? {}),
  };
  const receipt = {
    transactionHash: TX_HASH, status: "success",
    from: SENDER, to: CONTRACT,
    blockNumber: 100n, blockHash: BLOCK_HASH,
    logs: [lockedLog()],
    ...(patch.receipt ?? {}),
  };
  return {
    tx, receipt,
    approvedContract: "approvedContract" in patch ? patch.approvedContract : CONTRACT,
    canonicalBlockHash: "canonicalBlockHash" in patch ? patch.canonicalBlockHash : BLOCK_HASH,
    headBlockNumber: "headBlockNumber" in patch ? patch.headBlockNumber : 102n, // 3 conf
  };
}
function lockTuple(patch = {}) {
  return [
    patch.sender ?? SENDER,
    patch.recipient ?? RECIPIENT,
    patch.token ?? ZERO,
    patch.amount ?? AMOUNT,
    patch.secretHash ?? SECRET_HASH,
    BigInt(patch.timelock ?? TIMELOCK),
    patch.revealed ?? false,
    patch.refunded ?? false,
  ];
}

test("positive: verified native lock, expired -> canRefund + refund calldata", () => {
  const verified = verifyHtlcLockReceipt(fixture());
  assert.equal(verified.ok, true);
  assert.equal(verified.confirmations, HTLC_MIN_CONFIRMATIONS);
  assert.equal(verified.amount, AMOUNT);
  const bound = bindHtlcLockState({
    verified, lock: lockTuple(), nowSecs: TIMELOCK + 1,
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.isExpired, true);
  assert.equal(bound.canRefund, true);
  assert.equal(htlcRefundCalldata(LOCK_ID), "0x7249fbb6" + LOCK_ID.slice(2));
  // At the exact timelock the contract allows refund (>=).
  assert.equal(bindHtlcLockState({
    verified, lock: lockTuple(), nowSecs: TIMELOCK,
  }).canRefund, true);
});

test("positive: token lock binds token/amount, zero tx value", () => {
  const f = fixture({
    tx: { input: lockTokenCalldata(), value: 0n },
    receipt: { logs: [lockedLog({ token: TOKEN })] },
  });
  const verified = verifyHtlcLockReceipt(f);
  assert.equal(verified.ok, true, verified.reason);
  const bound = bindHtlcLockState({
    verified, lock: lockTuple({ token: TOKEN }), nowSecs: TIMELOCK + 10,
  });
  assert.equal(bound.canRefund, true);
});

test("not expired / revealed / refunded are never refundable", () => {
  const verified = verifyHtlcLockReceipt(fixture());
  const early = bindHtlcLockState({
    verified, lock: lockTuple(), nowSecs: TIMELOCK - 1,
  });
  assert.equal(early.ok, true);
  assert.equal(early.isExpired, false);
  assert.equal(early.canRefund, false);
  for (const patch of [{ revealed: true }, { refunded: true }]) {
    assert.equal(bindHtlcLockState({
      verified, lock: lockTuple(patch), nowSecs: TIMELOCK + 1,
    }).canRefund, false);
  }
});

test("wrong contract / unconfigured contract fails closed", () => {
  assert.equal(verifyHtlcLockReceipt(fixture({ tx: { to: OTHER } })).reason,
    "tx_recipient_not_approved_contract");
  assert.equal(verifyHtlcLockReceipt(fixture({ approvedContract: null })).reason,
    "approved_contract_unconfigured");
  assert.equal(verifyHtlcLockReceipt(fixture({ approvedContract: OTHER })).reason,
    "tx_recipient_not_approved_contract");
  assert.equal(verifyHtlcLockReceipt(fixture({
    receipt: { to: OTHER },
  })).reason, "receipt_recipient_mismatch");
  assert.equal(verifyHtlcLockReceipt(fixture({
    receipt: { logs: [lockedLog({ address: OTHER })] },
  })).reason, "locked_event_missing_or_ambiguous");
});

test("selector/calldata: only exact lockETH/lockToken shapes pass", () => {
  // Escrow 1-param lockETH(bytes32), refund, cancel, reveal-style calls.
  for (const input of [
    "0x77ffd451" + word(LOCK_ID),
    "0x7249fbb6" + word(LOCK_ID),
    "0xc4d252f5" + word(LOCK_ID),
    "0xce4bd42a" + word(LOCK_ID),                       // truncated
    lockEthCalldata() + uintWord(1),                    // trailing word
    lockTokenCalldata().slice(0, -64),                  // truncated token
    lockEthCalldata({ recipient: ZERO }),
    lockEthCalldata({ timelock: 0 }),
    lockEthCalldata({ lockId: "0x" + "00".repeat(32) }),
    lockTokenCalldata({ token: ZERO }),
    lockTokenCalldata({ amount: 0n }),
    "0x",
    "not-hex",
  ]) {
    assert.equal(parseHtlcLockCalldata(input).ok, false, input.slice(0, 20));
    assert.equal(verifyHtlcLockReceipt(fixture({ tx: { input } })).ok, false);
  }
  // Dirty high bytes in an address word reject (non-canonical ABI).
  const dirty = "0xce4bd42a" + word(LOCK_ID) + word(SECRET_HASH)
    + "ff".repeat(12) + RECIPIENT.slice(2) + uintWord(TIMELOCK);
  assert.equal(parseHtlcLockCalldata(dirty).ok, false);
  assert.equal(parseHtlcLockCalldata(lockEthCalldata()).ok, true);
  assert.equal(parseHtlcLockCalldata(lockTokenCalldata()).kind, "token");
});

test("failed / pending / mismatched receipt fails closed", () => {
  for (const [patch, reason] of [
    [{ receipt: { status: "reverted" } }, "receipt_not_successful"],
    [{ receipt: { status: "0x0" } }, "receipt_not_successful"],
    [{ receipt: { status: undefined } }, "receipt_not_successful"],
    [{ receipt: null }, "receipt_missing"],
    [{ receipt: { transactionHash: "0x" + "99".repeat(32) } }, "receipt_tx_mismatch"],
    [{ receipt: { from: OTHER } }, "receipt_sender_mismatch"],
    [{ receipt: { blockNumber: 101n } }, "receipt_block_mismatch"],
    [{ tx: { blockNumber: null, blockHash: null } }, "tx_not_mined"],
    [{ tx: { value: 0n } }, "tx_value_missing_for_native_lock"],
  ]) {
    const f = fixture(patch.receipt === null ? {} : patch);
    if (patch.receipt === null) f.receipt = null;
    const r = verifyHtlcLockReceipt(f);
    assert.equal(r.ok, false, reason);
    assert.equal(r.reason, reason);
  }
});

test("canonical + confirmations: reorg shape and <3 conf reject", () => {
  // Receipt block hash != canonical block at that height (reorged out).
  assert.equal(verifyHtlcLockReceipt(fixture({
    canonicalBlockHash: "0x" + "34".repeat(32),
  })).reason, "receipt_not_canonical");
  assert.equal(verifyHtlcLockReceipt(fixture({
    canonicalBlockHash: null,
  })).reason, "receipt_not_canonical");
  // Tx and receipt disagree on block hash.
  assert.equal(verifyHtlcLockReceipt(fixture({
    receipt: { blockHash: "0x" + "34".repeat(32) },
  })).reason, "receipt_block_hash_mismatch");
  for (const head of [100n, 101n]) {
    const r = verifyHtlcLockReceipt(fixture({ headBlockNumber: head }));
    assert.equal(r.reason, "insufficient_confirmations");
    assert.equal(r.confirmations, Number(head - 100n + 1n));
  }
  assert.equal(verifyHtlcLockReceipt(fixture({
    headBlockNumber: null,
  })).reason, "head_block_unknown");
  assert.equal(verifyHtlcLockReceipt(fixture({
    headBlockNumber: 99n,
  })).reason, "head_block_unknown");
  assert.equal(verifyHtlcLockReceipt(fixture({
    headBlockNumber: 500n,
  })).ok, true);
});

test("Locked event must bind id/sender/recipient/token/amount/hash/timelock", () => {
  for (const logPatch of [
    { lockId: "0x" + "99".repeat(32) },
    { sender: OTHER },
    { recipient: OTHER },
    { token: TOKEN },
    { amount: AMOUNT + 1n },
    { secretHash: "0x" + "99".repeat(32) },
    { timelock: TIMELOCK + 1 },
  ]) {
    assert.equal(verifyHtlcLockReceipt(fixture({
      receipt: { logs: [lockedLog(logPatch)] },
    })).ok, false, JSON.stringify(Object.keys(logPatch)));
  }
  // No event, and duplicate events, both reject.
  assert.equal(verifyHtlcLockReceipt(fixture({
    receipt: { logs: [] },
  })).ok, false);
  assert.equal(verifyHtlcLockReceipt(fixture({
    receipt: { logs: [lockedLog(), lockedLog()] },
  })).ok, false);
});

test("getLock binding: sender/recipient/token/amount/hash/timelock", () => {
  const verified = verifyHtlcLockReceipt(fixture());
  for (const [patch, reason] of [
    [{ sender: OTHER }, "lock_sender_mismatch"],
    [{ sender: ZERO }, "lock_sender_mismatch"],
    [{ recipient: OTHER }, "lock_recipient_mismatch"],
    [{ recipient: ZERO }, "lock_recipient_mismatch"],
    [{ token: TOKEN }, "lock_token_mismatch"],
    [{ amount: AMOUNT - 1n }, "lock_amount_mismatch"],
    [{ amount: 0n }, "lock_amount_mismatch"],
    [{ secretHash: "0x" + "99".repeat(32) }, "lock_secret_hash_mismatch"],
    [{ timelock: TIMELOCK + 60 }, "lock_timelock_mismatch"],
    [{ revealed: "false" }, "lock_flags_malformed"],
  ]) {
    const r = bindHtlcLockState({
      verified, lock: lockTuple(patch), nowSecs: TIMELOCK + 1,
    });
    assert.equal(r.ok, false, reason);
    assert.equal(r.reason, reason);
    assert.equal(r.canRefund, false);
  }
  assert.equal(bindHtlcLockState({
    verified, lock: null, nowSecs: TIMELOCK + 1,
  }).canRefund, false);
  assert.equal(bindHtlcLockState({
    verified: { ok: false }, lock: lockTuple(), nowSecs: TIMELOCK + 1,
  }).canRefund, false);
});

// ── UI signing guard ──────────────────────────────────────────────────────

function refundInfo(patch = {}) {
  return {
    lockId: LOCK_ID,
    contractAddress: CONTRACT,
    sender: SENDER,
    lockSender: SENDER,
    lockRecipient: RECIPIENT,
    chainId: 137,
    canRefund: true,
    lockStateVerified: true,
    isExpired: true,
    revealed: false,
    refunded: false,
    refundCalldata: "0x7249fbb6" + LOCK_ID.slice(2),
    ...patch,
  };
}

test("UI: per-chain symbol/explorer, unknown chain has no default", () => {
  assert.equal(htlcChainMeta(1).nativeSymbol, "ETH");
  assert.equal(htlcChainMeta(137).nativeSymbol, "POL");
  assert.equal(htlcChainMeta(137).explorerBase, "https://polygonscan.com");
  assert.equal(htlcChainMeta(56).nativeSymbol, "BNB");
  assert.equal(htlcChainMeta(56).explorerBase, "https://bscscan.com");
  assert.equal(htlcChainMeta(8453).explorerBase, "https://basescan.org");
  assert.equal(htlcChainMeta(42161).explorerBase, "https://arbiscan.io");
  assert.equal(htlcChainMeta(11155111).explorerBase, "https://sepolia.etherscan.io");
  for (const bad of [undefined, null, 10, 0, "137", 137.5]) {
    assert.equal(htlcChainMeta(bad), null, String(bad));
  }
});

test("UI: validate refund info rejects unverified/wrong-calldata shapes", () => {
  assert.equal(validateHtlcRefundInfo(refundInfo()).ok, true);
  for (const patch of [
    { canRefund: false },
    { lockStateVerified: false },
    { isExpired: false },
    { isExpired: null },
    { revealed: true },
    { refunded: null },
    { chainId: 10 },
    { chainId: undefined },
    { contractAddress: OTHER.slice(0, 20) },
    { refundCalldata: "0xc4d252f5" + LOCK_ID.slice(2) }, // cancel selector
    { refundCalldata: "0x7249fbb6" + "99".repeat(32) },  // other lock
    { refundCalldata: null },
    { sender: null, lockSender: null },
    { lockSender: OTHER },                               // sender conflict
  ]) {
    assert.equal(validateHtlcRefundInfo(refundInfo(patch)).ok, false,
      JSON.stringify(patch).slice(0, 60));
  }
});

test("UI: wagmi decision — sender mismatch blocks, chain mismatch switches", () => {
  assert.equal(htlcRefundSendDecision({
    info: refundInfo(), connectedAddress: SENDER, walletChainId: 137,
  }).action, "send");
  assert.equal(htlcRefundSendDecision({
    info: refundInfo(), connectedAddress: SENDER.toUpperCase().replace("0X", "0x"),
    walletChainId: 137,
  }).action, "send");
  const wrongSender = htlcRefundSendDecision({
    info: refundInfo(), connectedAddress: OTHER, walletChainId: 137,
  });
  assert.equal(wrongSender.action, "block");
  assert.equal(wrongSender.reason, "sender_mismatch");
  // Wrong sender blocks even when chain also wrong (no switch-then-send).
  assert.equal(htlcRefundSendDecision({
    info: refundInfo(), connectedAddress: OTHER, walletChainId: 1,
  }).action, "block");
  const wrongChain = htlcRefundSendDecision({
    info: refundInfo(), connectedAddress: SENDER, walletChainId: 1,
  });
  assert.equal(wrongChain.action, "switch");
  assert.equal(wrongChain.chainId, 137);
  assert.equal(htlcRefundSendDecision({
    info: refundInfo(), connectedAddress: null, walletChainId: 137,
  }).action, "block");
  assert.equal(htlcRefundSendDecision({
    info: refundInfo({ canRefund: false }),
    connectedAddress: SENDER, walletChainId: 137,
  }).action, "block");
});

function fakeProvider({ chainId = 137, accounts = [SENDER],
  switchTo = null, chainAfterAccounts = null } = {}) {
  const calls = [];
  let current = chainId;
  return {
    calls,
    async request({ method, params }) {
      calls.push(method);
      if (method === "eth_chainId") return "0x" + current.toString(16);
      if (method === "wallet_switchEthereumChain") {
        current = switchTo ?? Number.parseInt(params[0].chainId, 16);
        return null;
      }
      if (method === "eth_accounts") return accounts;
      if (method === "eth_requestAccounts") {
        if (chainAfterAccounts !== null) current = chainAfterAccounts;
        return accounts;
      }
      throw new Error("unexpected method " + method);
    },
  };
}

test("UI: injected provider switches chain, re-verifies, binds sender", async () => {
  const provider = fakeProvider({ chainId: 1 });
  const r = await ensureHtlcRefundWallet({ provider, info: refundInfo() });
  assert.equal(r.from, SENDER);
  assert.equal(r.chainId, 137);
  assert.deepEqual(provider.calls, [
    "eth_chainId", "wallet_switchEthereumChain", "eth_chainId",
    "eth_accounts", "eth_chainId",
  ]);
  // Already on chain: no switch requested.
  const onChain = fakeProvider({ chainId: 137 });
  await ensureHtlcRefundWallet({ provider: onChain, info: refundInfo() });
  assert.ok(!onChain.calls.includes("wallet_switchEthereumChain"));
});

test("UI: injected provider rejects wrong sender / failed switch / drift", async () => {
  await assert.rejects(
    ensureHtlcRefundWallet({
      provider: fakeProvider({ accounts: [OTHER] }), info: refundInfo(),
    }), /only be refunded by its sender/);
  await assert.rejects(
    ensureHtlcRefundWallet({
      provider: fakeProvider({ accounts: [] }), info: refundInfo(),
    }), /only be refunded by its sender/);
  // Switch call succeeds but wallet stays on the wrong chain.
  await assert.rejects(
    ensureHtlcRefundWallet({
      provider: fakeProvider({ chainId: 1, switchTo: 56 }), info: refundInfo(),
    }), /not on Polygon/);
  // Chain drifts during the account prompt.
  await assert.rejects(
    ensureHtlcRefundWallet({
      provider: fakeProvider({ accounts: [], chainAfterAccounts: 1 }),
      info: refundInfo(),
    }), /only be refunded by its sender|left Polygon/);
  const drift = fakeProvider({ accounts: [SENDER] });
  const orig = drift.request.bind(drift);
  let accountReads = 0;
  drift.request = async (args) => {
    if (args.method === "eth_accounts") {
      accountReads += 1;
      const accounts = await orig(args);
      // Simulate wallet switching away right after accounts are read.
      drift.request = async (a2) => a2.method === "eth_chainId"
        ? "0x1" : orig(a2);
      return accounts;
    }
    return orig(args);
  };
  await assert.rejects(
    ensureHtlcRefundWallet({ provider: drift, info: refundInfo() }),
    /left Polygon/);
  assert.equal(accountReads, 1);
  // Unverified info never touches the provider.
  const untouched = fakeProvider({});
  await assert.rejects(
    ensureHtlcRefundWallet({
      provider: untouched, info: refundInfo({ canRefund: false }),
    }), /not verified/);
  assert.deepEqual(untouched.calls, []);
});
