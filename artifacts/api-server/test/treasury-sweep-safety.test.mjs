import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { requiredAdminPermission, canAdminSessionAccess } from "../src/middleware/adminPolicy.mjs";

const source = await readFile(new URL("../src/lib/treasurySweepCore.ts", import.meta.url), "utf8");
const repositorySource = await readFile(new URL("../src/lib/treasurySweepRepository.ts", import.meta.url), "utf8");
const migrationSource = await readFile(new URL("../../../lib/db/drizzle/0002_treasury_sweep_recovery.sql", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const moduleExports = {};
vm.runInNewContext(compiled, { exports: moduleExports }, { timeout: 1_000 });

const {
  calculateTreasurySweepPlan,
  formatBnbWei,
  parseBnbWei,
  resolveTreasurySweepMode,
  runTreasurySweep,
} = moduleExports;

const BNB = (value) => parseBnbWei(value);
const RESERVE = BNB("0.005");
const HOT_WALLET = "0x1111111111111111111111111111111111111111";
const PAYOUT = "0x2222222222222222222222222222222222222222";

function fee(id, amount, asset = "BNB", source = "orderbook", extra = {}) {
  return { id: String(id), amount, asset, source, ...extra };
}

function createStore(initialRows, clock = () => Date.now()) {
  const rows = initialRows.map((row) => ({ ...row }));
  const attempts = new Map();
  let active = null;
  return {
    rows,
    attempts,
    async listEligibleFees() {
      return rows
        .filter((row) =>
          row.asset.toUpperCase() === "BNB" &&
          ["orderbook", "swap", "p2p", "lp_spread", "withdrawal", "buy", "copy_trade"].includes(row.source) &&
          !row.sweptTx &&
          !row.sweepClaimId
        )
        .map((row) => ({ ...row }));
    },
    async getActiveAttempt() {
      return active ? { ...active } : null;
    },
    async claimFeesAndCreateAttempt(input) {
      if (active) return { kind: "active", attempt: { ...active } };
      const candidates = rows.filter((row) =>
        row.asset.toUpperCase() === "BNB" &&
        ["orderbook", "swap", "p2p", "lp_spread", "withdrawal", "buy", "copy_trade"].includes(row.source) &&
        !row.sweptTx &&
        !row.sweepClaimId
      );
      const gasLimit = BigInt(input.gasLimit);
      const gasPriceWei = BigInt(input.gasPriceWei);
      const plan = calculateTreasurySweepPlan(
        candidates,
        BigInt(input.maxAmountWei) + gasLimit * gasPriceWei,
        gasLimit,
        gasPriceWei,
        0n,
      );
      if (!plan.selectedRows.length) {
        return {
          kind: "empty",
          feeLiabilityWei: plan.feeLiabilityWei.toString(),
          reason: plan.reason ?? "no eligible rows",
        };
      }
      active = {
        id: input.id,
        status: "preparing",
        chainId: input.chainId,
        payoutAddress: input.payoutAddress,
        hotWalletAddress: input.hotWalletAddress,
        amountWei: plan.proposedAmountWei.toString(),
        gasLimit: input.gasLimit,
        gasPriceWei: input.gasPriceWei,
        nonce: null,
        rawTransaction: null,
        txHash: null,
        feeRowCount: plan.selectedRows.length,
        leaseUntil: input.leaseUntil,
      };
      attempts.set(active.id, active);
      for (const selected of plan.selectedRows) {
        const row = rows.find((candidate) => candidate.id === selected.id);
        row.sweepClaimId = input.id;
      }
      return { kind: "created", attempt: { ...active } };
    },
    async persistSignedTransaction(input) {
      if (!active || active.id !== input.id || active.status !== "preparing") return false;
      active.status = "ready";
      active.nonce = input.nonce;
      active.rawTransaction = input.rawTransaction;
      active.txHash = input.txHash;
      active.leaseUntil = new Date(clock() + 120_000).toISOString();
      attempts.set(active.id, active);
      return true;
    },
    async markBroadcasting(id) {
      if (!active || active.id !== id || active.status !== "ready") return false;
      active.status = "broadcasting";
      attempts.set(id, active);
      return true;
    },
    async markPending(id) {
      if (!active || active.id !== id) return;
      active.status = "pending";
      attempts.set(id, active);
    },
    async markBlocked(id) {
      if (!active || active.id !== id) return;
      active.status = "blocked";
      attempts.set(id, active);
    },
    async markConfirmed(id, txHash) {
      if (!active || active.id !== id) throw new Error("missing active attempt");
      for (const row of rows) {
        if (row.sweepClaimId === id && !row.sweptTx) row.sweptTx = txHash;
      }
      active.status = "confirmed";
      active.txHash = txHash;
      attempts.set(id, active);
      active = null;
    },
    async markReverted(id, txHash) {
      if (!active || active.id !== id) throw new Error("missing active attempt");
      for (const row of rows) {
        if (row.sweepClaimId === id && !row.sweptTx) row.sweepClaimId = null;
      }
      active.status = "reverted";
      active.txHash = txHash;
      attempts.set(id, active);
      active = null;
    },
    async abortPreparing(id, requireExpiredLease) {
      if (!active || active.id !== id || active.status !== "preparing") return false;
      if (requireExpiredLease && Date.parse(active.leaseUntil) > clock()) return false;
      for (const row of rows) if (row.sweepClaimId === id) row.sweepClaimId = null;
      active.status = "aborted";
      attempts.set(id, active);
      active = null;
      return true;
    },
    async abortReadyBeforeBroadcast(id) {
      if (!active || active.id !== id || active.status !== "ready") return false;
      if (Date.parse(active.leaseUntil) <= clock()) return false;
      for (const row of rows) if (row.sweepClaimId === id) row.sweepClaimId = null;
      active.status = "aborted";
      attempts.set(id, active);
      active = null;
      return true;
    },
    setActive(attempt) {
      active = { ...attempt };
      attempts.set(active.id, active);
    },
  };
}

function createChain(options = {}) {
  const state = {
    chainId: options.chainId ?? 56,
    balance: options.balance ?? BNB("10"),
    gasLimit: options.gasLimit ?? 21_000n,
    gasPrice: options.gasPrice ?? 1_000_000_000n,
    nonce: options.nonce ?? 7n,
    blockNumber: options.blockNumber ?? 100n,
    receipts: new Map(),
    transactions: new Map(),
    hashes: new Map(),
    sendCalls: [],
    signCalls: [],
    accepted: new Set(),
    timeoutAfterAccept: false,
    throwBeforeAcceptOnce: false,
    onSend: null,
  };
  const client = {
    async getChainId() { return state.chainId; },
    async getBalance() { return state.balance; },
    async estimateGas() { return state.gasLimit; },
    async getGasPrice() { return state.gasPrice; },
    async getPendingNonce() { return state.nonce; },
    async signTransaction(params) {
      state.signCalls.push(params);
      const raw = `signed:${params.chainId}:${params.nonce}:${params.value}:${params.to}`;
      state.hashes.set(raw, `0x${createHash("sha256").update(raw).digest("hex")}`);
      return raw;
    },
    hashTransaction(raw) { return state.hashes.get(raw); },
    async sendRawTransaction(raw) {
      state.sendCalls.push(raw);
      const hash = state.hashes.get(raw);
      if (state.throwBeforeAcceptOnce) {
        state.throwBeforeAcceptOnce = false;
        throw new Error("RPC timeout before acknowledgement");
      }
      state.transactions.set(hash, { hash });
      state.nonce = BigInt(state.signCalls.at(-1)?.nonce ?? state.nonce) + 1n;
      if (state.onSend) await state.onSend({ raw, hash });
      if (state.timeoutAfterAccept) {
        state.timeoutAfterAccept = false;
        throw new Error("RPC timeout after accepting the transaction");
      }
      return hash;
    },
    async getTransactionReceipt(hash) {
      const receipt = state.receipts.get(hash);
      if (!receipt) throw new Error("Transaction receipt not found");
      return receipt;
    },
    async getTransaction(hash) {
      const transaction = state.transactions.get(hash);
      if (!transaction) throw new Error("Transaction not found");
      return transaction;
    },
    async getBlockNumber() { return state.blockNumber; },
  };
  return { state, client };
}

function runtimeFor(store, chain, overrides = {}) {
  let id = 0;
  let createCount = 0;
  return {
    store,
    payoutAddress: PAYOUT,
    gasReserveWei: RESERVE,
    requiredConfirmations: 2n,
    leaseDurationMs: 120_000,
    now: overrides.now ?? (() => 1_800_000_000_000),
    createAttemptId: () => `attempt-${++id}`,
    async getExistingWallet() {
      return overrides.existingWallet === null
        ? null
        : { address: HOT_WALLET };
    },
    async getOrCreateWallet() {
      createCount++;
      return { address: HOT_WALLET, privateKey: "test-only-key" };
    },
    createChainClient() { return chain.client; },
    getCreateCount: () => createCount,
  };
}

test("sweep liability includes only unswept BNB platform fees", () => {
  const rows = [
    fee("1", "0.25", "BNB", "orderbook"),
    fee("2", "99", "USDT", "swap"),
    fee("3", "12", "BNB", "bridge"),
    fee("4", "3", "BNB", "copy_trade", { sweptTx: "0xalready" }),
    fee("5", "2", "BNB", "buy", { sweepClaimId: "another-attempt" }),
  ];
  const plan = calculateTreasurySweepPlan(rows, BNB("10"), 21_000n, 1_000_000_000n, RESERVE);
  assert.equal(formatBnbWei(plan.feeLiabilityWei), "0.25");
  assert.equal(formatBnbWei(plan.proposedAmountWei), "0.25");
  assert.deepEqual(Array.from(plan.selectedRows, (row) => row.id), ["1"]);
});

test("fee amount parsing never uses floating-point rounding", () => {
  assert.equal(BNB("0.000000000000000001"), 1n);
  assert.equal(BNB("1.000000000000000001"), 1_000_000_000_000_000_001n);
  assert.throws(() => BNB("-0.1"), /non-negative decimal/);
  assert.throws(() => BNB("0.0000000000000000001"), /precision/);
});

test("insufficient hot-wallet balance cannot claim or send fees", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({
    balance: RESERVE + 21_000n * 1_000_000_000n,
  });
  const result = await runTreasurySweep(false, runtimeFor(store, chain));

  assert.equal(result.action, "skipped");
  assert.match(result.reason, /gas and the protected reserve/);
  assert.equal(store.rows[0].sweepClaimId, undefined);
  assert.equal(chain.state.sendCalls.length, 0);
  assert.equal(store.attempts.size, 0);
});

test("payout is bounded by claimed BNB fees and preserves gas reserve", async () => {
  const store = createStore([fee("1", "0.15"), fee("2", "0.10")]);
  const chain = createChain({
    balance: BNB("0.25"),
    gasPrice: 1_000_000_000n,
  });
  const result = await runTreasurySweep(false, runtimeFor(store, chain));

  assert.equal(result.action, "pending");
  assert.equal(result.amountBnb, "0.15");
  assert.equal(chain.state.signCalls.length, 1);
  assert.equal(chain.state.signCalls[0].value, BNB("0.15"));
  assert.equal(store.rows[0].sweepClaimId, "attempt-1");
  assert.equal(store.rows[1].sweepClaimId, undefined);
  assert.equal(BNB(result.amountBnb) <= BNB("0.25"), true);
  assert.equal(BNB(result.amountBnb) + RESERVE + 21_000n * chain.state.gasPrice <= chain.state.balance, true);
});

test("concurrent sweep requests create one active attempt and one payout", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain();
  const runtime = runtimeFor(store, chain);

  const results = await Promise.all([
    runTreasurySweep(false, runtime),
    runTreasurySweep(false, runtime),
  ]);

  assert.equal(results.filter((result) => result.action === "pending").length, 2);
  assert.equal(store.attempts.size, 1);
  assert.equal(chain.state.signCalls.length, 1);
  assert.equal(chain.state.sendCalls.length, 1);
});

test("broadcast timeout reconciles the persisted hash without a second payout", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({ blockNumber: 200n });
  chain.state.timeoutAfterAccept = true;
  const runtime = runtimeFor(store, chain);

  const first = await runTreasurySweep(false, runtime);
  assert.equal(first.action, "pending");
  assert.equal(chain.state.sendCalls.length, 1);
  const hash = first.txHash;
  chain.state.receipts.set(hash, { status: "success", blockNumber: 199n });

  const recovered = await runTreasurySweep(false, runtime);
  assert.equal(recovered.action, "confirmed");
  assert.equal(recovered.txHash, hash);
  assert.equal(chain.state.sendCalls.length, 1);
  assert.equal(store.rows[0].sweptTx, hash);
});

test("existing sweep reconciliation does not depend on the current payout setting", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({ blockNumber: 250n });
  const runtime = runtimeFor(store, chain);
  const first = await runTreasurySweep(false, runtime);
  const hash = first.txHash;
  chain.state.receipts.set(hash, { status: "success", blockNumber: 249n });

  const recovered = await runTreasurySweep(false, { ...runtime, payoutAddress: "" });
  assert.equal(recovered.action, "confirmed");
  assert.equal(recovered.payout, PAYOUT);
  assert.equal(store.rows[0].sweptTx, hash);
});

test("an unacknowledged transaction retry reuses identical signed bytes and hash", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain();
  chain.state.throwBeforeAcceptOnce = true;
  const runtime = runtimeFor(store, chain);

  const first = await runTreasurySweep(false, runtime);
  const second = await runTreasurySweep(false, runtime);

  assert.equal(first.action, "pending");
  assert.equal(second.action, "pending");
  assert.equal(chain.state.signCalls.length, 1);
  assert.equal(chain.state.sendCalls.length, 2);
  assert.equal(chain.state.sendCalls[0], chain.state.sendCalls[1]);
  assert.equal(first.txHash, second.txHash);
});

test("new fee rows during a broadcast stay unclaimed for the next sweep", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({ blockNumber: 400n });
  chain.state.onSend = async () => {
    store.rows.push(fee("2", "0.3", "BNB", "swap"));
  };
  const runtime = runtimeFor(store, chain);

  const first = await runTreasurySweep(false, runtime);
  assert.equal(first.action, "pending");
  const hash = first.txHash;
  chain.state.receipts.set(hash, { status: "success", blockNumber: 399n });
  await runTreasurySweep(false, runtime);

  assert.equal(store.rows[0].sweptTx, hash);
  assert.equal(store.rows[1].sweptTx, undefined);
  assert.equal(store.rows[1].sweepClaimId, undefined);
});

test("expired preparation releases claims without broadcasting", async () => {
  let now = 1_800_000_000_000;
  const store = createStore([fee("1", "0.2")], () => now);
  store.setActive({
    id: "stale-attempt",
    status: "preparing",
    chainId: 56,
    payoutAddress: PAYOUT,
    hotWalletAddress: HOT_WALLET,
    amountWei: BNB("0.2").toString(),
    gasLimit: "21000",
    gasPriceWei: "1000000000",
    nonce: null,
    rawTransaction: null,
    txHash: null,
    feeRowCount: 1,
    leaseUntil: new Date(now - 1).toISOString(),
  });
  store.rows[0].sweepClaimId = "stale-attempt";
  const chain = createChain();

  const result = await runTreasurySweep(false, runtimeFor(store, chain, { now: () => now }));
  assert.equal(result.action, "aborted");
  assert.equal(store.rows[0].sweepClaimId, null);
  assert.equal(chain.state.sendCalls.length, 0);
});

test("dry-run reports liability and proposed payout without creating wallets or sending", async () => {
  const store = createStore([
    fee("1", "0.4"),
    fee("2", "9", "USDT", "swap"),
    fee("3", "7", "BNB", "bridge"),
  ]);
  const chain = createChain({ balance: BNB("1") });
  const runtime = runtimeFor(store, chain);

  const result = await runTreasurySweep(true, runtime);

  assert.equal(result.action, "dry-run only");
  assert.equal(result.feeLiabilityBnb, "0.4");
  assert.equal(result.proposedAmountBnb, "0.4");
  assert.equal(result.proposedFeeRows, 1);
  assert.equal(result.dryRun, true);
  assert.equal(runtime.getCreateCount(), 0);
  assert.equal(chain.state.signCalls.length, 0);
  assert.equal(chain.state.sendCalls.length, 0);
  assert.equal(store.attempts.size, 0);
});

test("dry-run without a wallet still reports fee liability and does not create one", async () => {
  const store = createStore([fee("1", "0.4")]);
  const chain = createChain();
  const runtime = runtimeFor(store, chain, { existingWallet: null });
  const result = await runTreasurySweep(true, runtime);

  assert.equal(result.feeLiabilityBnb, "0.4");
  assert.equal(result.proposedAmountBnb, "0");
  assert.equal(runtime.getCreateCount(), 0);
  assert.equal(chain.state.sendCalls.length, 0);
});

test("the RPC chain must match BNB Chain before a sweep can be signed", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({ chainId: 1 });
  const result = await runTreasurySweep(false, runtimeFor(store, chain));

  assert.equal(result.action, "blocked");
  assert.equal(chain.state.signCalls.length, 0);
  assert.equal(chain.state.sendCalls.length, 0);
});

test("receipt confirmation is required before fee rows are marked swept", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({ blockNumber: 300n });
  const runtime = runtimeFor(store, chain);
  const first = await runTreasurySweep(false, runtime);
  const hash = first.txHash;
  chain.state.receipts.set(hash, { status: "success", blockNumber: 300n });

  const oneConfirmation = await runTreasurySweep(false, runtime);
  assert.equal(oneConfirmation.action, "pending");
  assert.equal(store.rows[0].sweptTx, undefined);

  chain.state.blockNumber = 301n;
  const confirmed = await runTreasurySweep(false, runtime);
  assert.equal(confirmed.action, "confirmed");
  assert.equal(store.rows[0].sweptTx, hash);
});

test("a confirmed revert releases only its claims for a later reviewed retry", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain({ blockNumber: 500n });
  const runtime = runtimeFor(store, chain);
  const first = await runTreasurySweep(false, runtime);
  const hash = first.txHash;
  chain.state.receipts.set(hash, { status: "reverted", blockNumber: 499n });

  const reverted = await runTreasurySweep(false, runtime);
  assert.equal(reverted.action, "reverted");
  assert.equal(store.rows[0].sweptTx, undefined);
  assert.equal(store.rows[0].sweepClaimId, null);
});

test("zero-address and self-payout destinations are blocked", async () => {
  const store = createStore([fee("1", "0.2")]);
  const chain = createChain();
  const zeroAddress = await runTreasurySweep(false, {
    ...runtimeFor(store, chain),
    payoutAddress: `0x${"0".repeat(40)}`,
  });
  assert.equal(zeroAddress.action, "skipped");
  assert.equal(chain.state.sendCalls.length, 0);

  const selfPayout = await runTreasurySweep(false, {
    ...runtimeFor(store, chain),
    payoutAddress: HOT_WALLET,
  });
  assert.equal(selfPayout.action, "blocked");
  assert.equal(chain.state.sendCalls.length, 0);
});

test("manual sweep mode defaults to dry-run and treasury execution is owner-only", () => {
  assert.equal(resolveTreasurySweepMode(false, false), "dry-run");
  assert.equal(resolveTreasurySweepMode(false, true), "execute");
  assert.equal(resolveTreasurySweepMode(true, true), "invalid");
  assert.equal(requiredAdminPermission("POST", "/treasury/sweep"), "owner:manage");
  assert.equal(canAdminSessionAccess({ principal: "a", role: "admin", permissions: [] }, "owner:manage"), false);
  assert.equal(canAdminSessionAccess({ principal: "o", role: "owner", permissions: ["*"] }, "owner:manage"), true);
  // Malformed claims (no principal) fail closed even with an owner role.
  assert.equal(canAdminSessionAccess({ role: "owner", permissions: [] }, "owner:manage"), false);
});

test("PostgreSQL persistence locks and claims only selected fee rows", () => {
  assert.match(repositorySource, /pg_advisory_xact_lock/);
  assert.match(repositorySource, /FOR UPDATE SKIP LOCKED/);
  assert.match(repositorySource, /sweep_claim_id = \$1/);
  assert.match(repositorySource, /id = ANY\(\$2::bigint\[\]\)/);
  assert.match(migrationSource, /treasury_sweep_active_scope_idx/);
  assert.match(migrationSource, /raw_transaction/);
  assert.match(migrationSource, /sweep_claim_id/);
});
