import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";
import * as moneyPathState from "../src/lib/moneyPathState.mjs";
import * as spotTradingFlags from "../src/lib/spotTradingFlags.mjs";
import * as dwPolicy from "../src/lib/dwPolicy.mjs";
import * as escrowDwR2 from "../src/lib/escrowDwR2.mjs";

const nodeRequire = createRequire(import.meta.url);
const compile = (source) => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function loadWatcher({ pool, guardedInterval = () => {}, logs = [] }, active = false) {
  let source = await readFile(new URL("../src/lib/evmDepositWatcher.ts", import.meta.url), "utf8");
  if (active) {
    source = source.replace(
      'import { EVM_DEPOSIT_WATCHER_ACTIVE } from "./moneyPathState.mjs";',
      "const EVM_DEPOSIT_WATCHER_ACTIVE = true;",
    );
  }
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    BigInt,
    Buffer,
    console,
    // Harness simulates an active watcher, so deposit crediting is enabled too.
    process: { env: { DEPOSIT_CREDITING_ENABLED: "true", DEPOSIT_CREDIT_MAX_PER_EVENT: "1000000", TRADING_KILL_SWITCH: "false", DEPOSIT_WALLET_ALLOWLIST: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } },
    require(name) {
      if (name === "@workspace/db") return { pool };
      if (name === "viem") {
        return {
          createPublicClient() { throw new Error("unexpected live RPC client"); },
          http: (url) => ({ url }),
        };
      }
      if (name === "./logger.js") {
        return { logger: Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [
          level,
          (...args) => logs.push({ level, args }),
        ])) };
      }
      if (name === "./canonicalCredit.js") {
        return {
          creditBalanceCanonical: async (client, wallet, asset, amount) => {
            await client.query(
              "INSERT INTO user_balances (wallet_address, asset_symbol, available) VALUES ($1,$2,$3)",
              [wallet, asset, amount],
            );
          },
        };
      }
      if (name === "./selfHealing.js") return { guardedInterval };
      if (name === "./reservedLedgerIdentity.mjs") return reservedLedgerIdentity;
      if (name === "./moneyPathState.mjs") return moneyPathState;
      if (name.endsWith("spotTradingFlags.mjs")) return spotTradingFlags;
      if (name.endsWith("dwPolicy.mjs")) return dwPolicy;
      if (name === "./depositAddresses.js") {
        return {
          // Fixture keys encode the address they control; a planted row
          // pointing at a third-party address carries a mismatched key.
          verifyDepositKeyMatchesAddress: (encryptedKey, address) =>
            encryptedKey === `key-for:${String(address).toLowerCase()}`,
        };
      }
      return nodeRequire(name);
    },
  });
  return exports;
}

const loadEnabledWatcher = (pool = {}) => loadWatcher({ pool }, true);

async function loadDepositAddressHelpers() {
  const source = await readFile(new URL("../src/lib/depositAddresses.ts", import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    Buffer,
    process: { env: { TRADING_KILL_SWITCH: "false" } },
    require(name) {
      if (name === "@noble/secp256k1") return {};
      if (name === "@noble/hashes/sha3.js") return { keccak_256() { throw new Error("unused in this test"); } };
      if (name === "@workspace/db") return { pool: {} };
      if (name === "./reservedLedgerIdentity.mjs") return reservedLedgerIdentity;
      if (name === "./canonicalCredit.js") return { creditBalanceCanonical: async () => {} };
      if (name === "./spotTradingFlags.mjs") return spotTradingFlags;
      if (name === "./dwPolicy.mjs") return dwPolicy;
      if (name === "./escrowDwR2.mjs") return escrowDwR2;
      return nodeRequire(name);
    },
  });
  return exports;
}

const toWei = (value) => {
  const [whole, fraction = ""] = String(value).split(".");
  return BigInt(whole) * 10n ** 18n + BigInt((fraction + "0".repeat(18)).slice(0, 18) || "0");
};
const fromWei = (wei) => {
  const whole = wei / 10n ** 18n;
  const fraction = String(wei % 10n ** 18n).padStart(18, "0");
  return `${whole}.${fraction}`;
};
const normalized = (sql) => sql.replace(/\s+/g, " ").trim().toLowerCase();
const USER_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const USER_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ADDRESS = "0xcccccccccccccccccccccccccccccccccccccccc";
const otherAddress = "0xdddddddddddddddddddddddddddddddddddddddd";

function createMutex() {
  const tails = new Map();
  return async (key) => {
    const previous = tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    tails.set(key, tail);
    await previous;
    return () => {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    };
  };
}

function createMemoryDb({ assignments = [], transactions = [], sweeps = [], balances = [] } = {}) {
  const state = {
    assignments: assignments.map((row) => ({ encrypted_key: `key-for:${row.deposit_address.toLowerCase()}`, ...row })),
    transactions: transactions.map((row) => ({ ...row })),
    sweeps: new Map(sweeps.map((row) => [`${row.chain_id}|${row.tx_hash}`, { ...row }])),
    balances: new Map(balances.map((row) => [`${row.wallet_address}|${row.asset_symbol}`, row.amountWei])),
    consumedEvents: new Set(),
  };
  const acquire = createMutex();

  const pool = {
    async query(sql) {
      const q = normalized(sql);
      if (q.includes("information_schema.tables")) return { rows: [{ exists: true }], rowCount: 1 };
      if (q.includes("count(*) over (partition by lower(deposit_address))")) {
        return { rows: state.assignments.map((row) => ({ address_assignment_count: 1, ...row })), rowCount: state.assignments.length };
      }
      throw new Error(`Unexpected pool query: ${q}`);
    },
    async connect() {
      let pendingSweep = null;
      const pendingSweeps = new Map();
      let pendingBalance = null;
      const pendingConsumed = new Set();
      let releaseLock = null;
      let released = false;
      const client = {
        async query(sql, params = []) {
          const q = normalized(sql);
          if (q === "begin" || q.startsWith("lock table ")) return { rows: [], rowCount: 0 };
          if (q === "commit") {
            for (const row of pendingSweeps.values()) {
              state.sweeps.set(`${row.chain_id}|${row.tx_hash}`, row);
            }
            pendingSweeps.clear();
            if (pendingBalance) {
              const prior = state.balances.get(pendingBalance.key) ?? 0n;
              state.balances.set(pendingBalance.key, prior + pendingBalance.deltaWei);
            }
            for (const key of pendingConsumed) state.consumedEvents.add(key);
            pendingConsumed.clear();
            releaseLock?.();
            releaseLock = null;
            return { rows: [], rowCount: 0 };
          }
          if (q === "rollback") {
            pendingSweep = null;
            pendingSweeps.clear();
            pendingBalance = null;
            pendingConsumed.clear();
            releaseLock?.();
            releaseLock = null;
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith("select user_wallet, encrypted_key from evm_deposit_addresses")) {
            const address = String(params[0]).toLowerCase();
            return {
              rows: state.assignments
                .filter((row) => row.deposit_address.toLowerCase() === address)
                .map((row) => ({ user_wallet: row.user_wallet, encrypted_key: row.encrypted_key })),
              rowCount: state.assignments.filter((row) => row.deposit_address.toLowerCase() === address).length,
            };
          }
          if (q.includes("as legacy_amount")) {
            const [chainId, wallet, asset, address] = params;
            const relevant = state.transactions
              .filter((row) => row.chain_id === chainId
                && row.user_wallet.toLowerCase() === wallet.toLowerCase()
                && row.asset === asset
                && !row.tx_hash.startsWith("sweep:") && !row.tx_hash.startsWith("sweep-seeded:"));
            // Fixture rows default to attributed to the scanned address;
            // explicit deposit_address: null models legacy unattributed rows.
            const amountWei = relevant
              .filter((row) => (row.deposit_address ?? address).toLowerCase() === String(address).toLowerCase())
              .reduce((sum, row) => sum + toWei(row.amount), 0n);
            const legacyWei = relevant
              .filter((row) => row.deposit_address === null)
              .reduce((sum, row) => sum + toWei(row.amount), 0n);
            return { rows: [{ amount: fromWei(amountWei), legacy_amount: fromWei(legacyWei) }], rowCount: 1 };
          }
          if (q.startsWith("select tx_hash, user_wallet, asset, amount::text, deposit_address from evm_deposits_verified")) {
            const [chainId, ...keys] = params;
            const rows = keys
              .map((k) => pendingSweeps.get(`${chainId}|${k}`) ?? state.sweeps.get(`${chainId}|${k}`))
              .filter(Boolean)
              .map((row) => ({ tx_hash: row.tx_hash, user_wallet: row.user_wallet, asset: row.asset, amount: row.amount, deposit_address: row.deposit_address ?? null }));
            return { rows, rowCount: rows.length };
          }
          if (q.startsWith("insert into evm_deposits_verified")) {
            const [txHash, chainId, userWallet, asset, amount, depositAddress] = params;
            releaseLock = await acquire(`${chainId}|${txHash}`);
            const key = `${chainId}|${txHash}`;
            if (state.sweeps.has(key)) return { rows: [], rowCount: 0 };
            pendingSweep = { tx_hash: txHash, chain_id: chainId, user_wallet: userWallet, asset, amount, deposit_address: depositAddress };
            pendingSweeps.set(key, pendingSweep);
            return { rows: [{ tx_hash: txHash }], rowCount: 1 };
          }
          if (q.startsWith("select user_wallet, asset, amount::text from evm_deposits_verified")) {
            const [txHash, chainId] = params;
            const row = pendingSweep?.tx_hash === txHash && pendingSweep.chain_id === chainId
              ? pendingSweep
              : state.sweeps.get(`${chainId}|${txHash}`);
            return { rows: row ? [{ user_wallet: row.user_wallet, asset: row.asset, amount: row.amount }] : [], rowCount: row ? 1 : 0 };
          }
          if (q.startsWith("update evm_deposits_verified")) {
            const [txHash, chainId, amount] = params;
            const row = pendingSweep?.tx_hash === txHash && pendingSweep.chain_id === chainId
              ? pendingSweep
              : state.sweeps.get(`${chainId}|${txHash}`);
            if (!row) throw new Error("sweep row missing in test database");
            pendingSweep = { ...row, amount };
            pendingSweeps.set(`${chainId}|${txHash}`, pendingSweep);
            return { rows: [], rowCount: 1 };
          }
          if (q.startsWith("insert into deposit_events_consumed")) {
            const eventKey = params[0];
            if (state.consumedEvents.has(eventKey) || pendingConsumed.has(eventKey)) {
              return { rows: [], rowCount: 0 };
            }
            pendingConsumed.add(eventKey);
            return { rows: [{ event_key: eventKey }], rowCount: 1 };
          }
          if (q.startsWith("select wallet_address from user_balances")) {
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith("insert into user_balances")) {
            const [walletAddress, assetSymbol, amount] = params;
            pendingBalance = {
              key: `${walletAddress}|${assetSymbol}`,
              deltaWei: toWei(amount),
            };
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`Unexpected client query: ${q}`);
        },
        release() {
          if (!released) {
            released = true;
            releaseLock?.();
          }
        },
      };
      return client;
    },
  };
  return { pool, state };
}

function scanDb(targets) {
  return {
    async query(sql) {
      const q = normalized(sql);
      if (q.includes("information_schema.tables")) return { rows: [{ exists: true }], rowCount: 1 };
      if (q.includes("count(*) over (partition by lower(deposit_address))")) return { rows: targets, rowCount: targets.length };
      throw new Error(`Unexpected scan query: ${q}`);
    },
    connect() {
      throw new Error("scan test should not open a ledger transaction");
    },
  };
}

const validAddressRow = (extra = {}) => ({
  user_wallet: USER_A,
  deposit_address: ADDRESS,
  address_assignment_count: 1,
  ...extra,
});
const fundingParams = (balanceWei, extra = {}) => ({
  chainId: 1,
  userWallet: USER_A,
  address: ADDRESS,
  asset: "ETH",
  balanceWei,
  // DW-07 verified tx-level event covering the observed balance.
  depositEvent: {
    verified: true, txId: "0xfixture", outputId: "0", chainId: 1,
    ownerWallet: USER_A, asset: "ETH", recipient: ADDRESS,
    amount: (Number(balanceWei) / 1e18).toString(), confirmations: 12,
  },
  ...extra,
});

test("the EVM deposit watcher stays paused until separately approved", async () => {
  const scheduled = [];
  const watcher = await loadWatcher({
    pool: {},
    guardedInterval: (...args) => scheduled.push(args),
  });

  watcher.startEvmDepositWatcher();
  assert.equal(scheduled.length, 0);
  await assert.rejects(watcher.scanTick(), /paused/);
  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(0n)),
    /paused/,
  );
});

test("the legacy float-based sweep helper cannot issue ledger credits", async () => {
  const helpers = await loadDepositAddressHelpers();

  await assert.rejects(
    helpers.sweepAndCreditDeposit({
      sweepKey: `sweep:1:${ADDRESS}`,
      chainId: 1,
      userWallet: USER_A,
      asset: "ETH",
      balanceNative: 5,
    }),
    /disabled/,
  );
});


test("first scan with unseeded funded balance refuses explicitly, writes no baseline", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
  });
  const watcher = await loadEnabledWatcher();

  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(toWei("5")), db.pool),
    /baseline unseeded/,
  );
  assert.equal(db.state.balances.size, 0);
  assert.equal(db.state.sweeps.size, 0);
});

test("operator-seeded baseline credits only the excess above it", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    sweeps: [{
      tx_hash: `sweep-seeded:1:${ADDRESS}`,
      chain_id: 1, user_wallet: USER_A, asset: "ETH",
      amount: "5.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();

  const delta = await watcher.applyEvmDeltaCredit(fundingParams(toWei("7"), { depositEvent: { verified: true, txId: "0xfixture-delta", outputId: "0", chainId: 1, ownerWallet: USER_A, asset: "ETH", recipient: ADDRESS, amount: "2", confirmations: 12 } }), db.pool);

  assert.equal(delta, toWei("2"));
  assert.equal(db.state.balances.get(`${USER_A}|ETH`), toWei("2"));
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}:ETH`).amount, "7.000000000000000000");
});

test("seeded-zero baseline credits the full first deposit", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    sweeps: [{
      tx_hash: `sweep-seeded:1:${ADDRESS}`,
      chain_id: 1, user_wallet: USER_A, asset: "ETH",
      amount: "0.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();

  const delta = await watcher.applyEvmDeltaCredit(fundingParams(toWei("3")), db.pool);

  assert.equal(delta, toWei("3"));
  assert.equal(db.state.balances.get(`${USER_A}|ETH`), toWei("3"));
});

test("zero-balance first observation seeds explicitly; later deposit credits", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
  });
  const watcher = await loadEnabledWatcher();

  assert.equal(await watcher.applyEvmDeltaCredit(fundingParams(0n), db.pool), 0n);
  assert.equal(
    db.state.sweeps.get(`1|sweep-seeded:1:${ADDRESS}:ETH`).amount,
    "0.000000000000000000",
  );
  const delta = await watcher.applyEvmDeltaCredit(fundingParams(toWei("2")), db.pool);
  assert.equal(delta, toWei("2"));
  assert.equal(db.state.balances.get(`${USER_A}|ETH`), toWei("2"));
});


test("first scan above verified total without a seeded baseline refuses", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    transactions: [{ tx_hash: "0xold", chain_id: 1, user_wallet: USER_A, asset: "ETH", amount: "4.000000000000000000" }],
  });
  const watcher = await loadEnabledWatcher();

  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(toWei("6")), db.pool),
    /baseline unseeded/,
  );
  assert.equal(db.state.balances.size, 0);
  assert.equal(db.state.sweeps.size, 0);
});


test("ambiguous legacy zero sweep row refuses instead of silently re-baselining", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    sweeps: [{
      tx_hash: `sweep:1:${ADDRESS}`,
      chain_id: 1,
      user_wallet: USER_A,
      asset: "ETH",
      amount: "0.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();

  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(toWei("5")), db.pool),
    /baseline unseeded/,
  );
  assert.equal(db.state.balances.size, 0);
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}`).amount, "0.000000000000000000");
});

test("legacy zero baselines and prior verified transactions are not credited twice", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    transactions: [{ tx_hash: "0xverified", chain_id: 1, user_wallet: USER_A, asset: "ETH", amount: "4.000000000000000000" }],
    sweeps: [{
      tx_hash: `sweep:1:${ADDRESS}`,
      chain_id: 1,
      user_wallet: USER_A,
      asset: "ETH",
      amount: "0.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();

  const delta = await watcher.applyEvmDeltaCredit(fundingParams(toWei("4")), db.pool);

  assert.equal(delta, 0n);
  assert.equal(db.state.balances.size, 0);
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}`).amount, "4.000000000000000000");
});

test("verified transaction totals permit crediting only new excess", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    transactions: [{ tx_hash: "0xverified", chain_id: 1, user_wallet: USER_A, asset: "ETH", amount: "4.000000000000000000" }],
    sweeps: [{
      tx_hash: `sweep:1:${ADDRESS}`,
      chain_id: 1,
      user_wallet: USER_A,
      asset: "ETH",
      amount: "0.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();

  const delta = await watcher.applyEvmDeltaCredit(fundingParams(toWei("6"), { depositEvent: { verified: true, txId: "0xfixture-delta", outputId: "0", chainId: 1, ownerWallet: USER_A, asset: "ETH", recipient: ADDRESS, amount: "2", confirmations: 12 } }), db.pool);

  assert.equal(delta, toWei("2"));
  assert.equal(db.state.balances.get(`${USER_A}|ETH`), toWei("2"));
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}`).amount, "6.000000000000000000");
});

test("wrong-owner and duplicate address assignments cannot receive ledger credit", async () => {
  const watcher = await loadEnabledWatcher();
  const wrongOwner = createMemoryDb({
    assignments: [{ user_wallet: USER_B, deposit_address: ADDRESS }],
  });
  const duplicate = createMemoryDb({
    assignments: [
      { user_wallet: USER_A, deposit_address: ADDRESS },
      { user_wallet: USER_B, deposit_address: ADDRESS.toUpperCase().replace("0X", "0x") },
    ],
  });

  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(toWei("3")), wrongOwner.pool),
    /belongs to another wallet/,
  );
  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(toWei("3")), duplicate.pool),
    /duplicated/,
  );
  assert.equal(wrongOwner.state.balances.size, 0);
  assert.equal(duplicate.state.balances.size, 0);
});

test("concurrent first scans establish one baseline and never double-credit history", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    transactions: [{ tx_hash: "0xold", chain_id: 1, user_wallet: USER_A, asset: "ETH", amount: "10.000000000000000000" }],
  });
  const watcher = await loadEnabledWatcher();
  const params = fundingParams(toWei("10"));

  const deltas = await Promise.all([
    watcher.applyEvmDeltaCredit(params, db.pool),
    watcher.applyEvmDeltaCredit(params, db.pool),
  ]);

  assert.deepEqual(deltas, [0n, 0n]);
  assert.equal(db.state.balances.size, 0);
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}:ETH`).amount, "10.000000000000000000");
});

test("concurrent sweeps credit the same later balance delta only once", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    sweeps: [{
      tx_hash: `sweep:1:${ADDRESS}`,
      chain_id: 1,
      user_wallet: USER_A,
      asset: "ETH",
      amount: "5.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();
  const params = fundingParams(toWei("8"), { depositEvent: { verified: true, txId: "0xfixture-delta", outputId: "0", chainId: 1, ownerWallet: USER_A, asset: "ETH", recipient: ADDRESS, amount: "3", confirmations: 12 } });

  const deltas = await Promise.all([
    watcher.applyEvmDeltaCredit(params, db.pool),
    watcher.applyEvmDeltaCredit(params, db.pool),
  ]);

  assert.deepEqual(deltas.sort((a, b) => a < b ? -1 : a > b ? 1 : 0), [0n, toWei("3")]);
  assert.equal(db.state.balances.get(`${USER_A}|ETH`), toWei("3"));
});

test("duplicate assignments are skipped before querying chain balances", async () => {
  const calls = { getChainId: 0, getBlockNumber: 0, getBalance: 0, credit: 0 };
  const watcher = await loadWatcher({ pool: {} }, true);
  const result = await watcher.scanTick({
    db: scanDb([validAddressRow({ address_assignment_count: 2 })]),
    chains: [{ id: 1, key: "ETH", rpcUrl: "test", asset: "ETH" }],
    clientFor: () => ({
      async getChainId() { calls.getChainId++; return 1; },
      async getBlockNumber() { calls.getBlockNumber++; return 10n; },
      async getBalance() { calls.getBalance++; return toWei("2"); },
    }),
    async applyDeltaCredit() { calls.credit++; return toWei("2"); },
  });

  assert.equal(result.credited, 0);
  assert.equal(calls.getBalance, 0);
  assert.equal(calls.credit, 0);
});

test("an unexpected RPC chain ID prevents block and balance reads", async () => {
  const calls = { getChainId: 0, getBlockNumber: 0, getBalance: 0, credit: 0 };
  const watcher = await loadWatcher({ pool: {} }, true);
  const result = await watcher.scanTick({
    db: scanDb([validAddressRow()]),
    chains: [{ id: 1, key: "ETH", rpcUrl: "test", asset: "ETH" }],
    clientFor: () => ({
      async getChainId() { calls.getChainId++; return 8453; },
      async getBlockNumber() { calls.getBlockNumber++; return 10n; },
      async getBalance() { calls.getBalance++; return toWei("2"); },
    }),
    async applyDeltaCredit() { calls.credit++; return toWei("2"); },
  });

  assert.equal(result.credited, 0);
  assert.equal(calls.getChainId, 1);
  assert.equal(calls.getBlockNumber, 0);
  assert.equal(calls.getBalance, 0);
  assert.equal(calls.credit, 0);
});

test("credit-time ownership recheck rejects a changed address assignment", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_B, deposit_address: ADDRESS }],
  });
  const calls = { getBalance: 0 };
  const watcher = await loadWatcher({ pool: {} }, true);
  const result = await watcher.scanTick({
    db: scanDb([validAddressRow()]),
    chains: [{ id: 1, key: "ETH", rpcUrl: "test", asset: "ETH" }],
    clientFor: () => ({
      async getChainId() { return 1; },
      async getBlockNumber() { return 10n; },
      async getBalance() { calls.getBalance++; return toWei("2"); },
    }),
    applyDeltaCredit: (params, database) => watcher.applyEvmDeltaCredit(params, database),
  });

  assert.equal(result.credited, 0);
  assert.equal(calls.getBalance, 1);
  assert.equal(db.state.balances.size, 0);
});

test("a misbound deposit row whose key does not control the address cannot credit", async () => {
  const db = createMemoryDb({
    assignments: [{
      user_wallet: USER_A,
      deposit_address: ADDRESS,
      encrypted_key: `key-for:${otherAddress}`,
    }],
    sweeps: [{
      tx_hash: `sweep:1:${ADDRESS}`,
      chain_id: 1,
      user_wallet: USER_A,
      asset: "ETH",
      amount: "1.000000000000000000",
    }],
  });
  const watcher = await loadEnabledWatcher();

  await assert.rejects(
    watcher.applyEvmDeltaCredit(fundingParams(toWei("5")), db.pool),
    /stored key does not control/,
  );
  assert.equal(db.state.balances.size, 0);
});

 test("direct canonical deposit helper refuses credit before any DB access while crediting is off", async () => {
  const helpers = await loadDepositAddressHelpers();
  await assert.rejects(helpers.recordAndCreditDeposit({ txHash:"0x" + "a".repeat(64), chainId:1, eventIndex:-1, userWallet:USER_A,asset:"ETH",amount:"1", recipient:ADDRESS, depositAddress:ADDRESS }), /DEPOSIT_CREDITING_DISABLED/);
});

test("asset-scoped seed credits only its own asset; different asset legacy key is not reused", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    sweeps: [
      { tx_hash: `sweep-seeded:1:${ADDRESS}:ETH`, chain_id: 1, user_wallet: USER_A, asset: "ETH", deposit_address: ADDRESS, amount: "5" },
      { tx_hash: `sweep:1:${ADDRESS}`, chain_id: 1, user_wallet: USER_A, asset: "USDC", deposit_address: ADDRESS, amount: "100" },
    ],
  });
  const watcher = await loadEnabledWatcher();
  assert.equal(await watcher.applyEvmDeltaCredit(fundingParams(toWei("7"), { depositEvent: { verified: true, txId: "0xfixture-delta", outputId: "0", chainId: 1, ownerWallet: USER_A, asset: "ETH", recipient: ADDRESS, amount: "2", confirmations: 12 } }), db.pool), toWei("2"));
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}:ETH`).asset, "ETH");
  assert.equal(db.state.sweeps.get(`1|sweep:1:${ADDRESS}`).amount, "100");
  assert.equal(db.state.balances.get(`${USER_A}|ETH`), toWei("2"));
});
test("conflicting same-asset scoped and legacy seeds refuse without credit", async () => {
  const db = createMemoryDb({
    assignments: [{ user_wallet: USER_A, deposit_address: ADDRESS }],
    sweeps: [
      { tx_hash: `sweep-seeded:1:${ADDRESS}:ETH`, chain_id: 1, user_wallet: USER_A, asset: "ETH", deposit_address: ADDRESS, amount: "5" },
      { tx_hash: `sweep-seeded:1:${ADDRESS}`, chain_id: 1, user_wallet: USER_A, asset: "ETH", amount: "3" },
    ],
  });
  const watcher = await loadEnabledWatcher();
  await assert.rejects(watcher.applyEvmDeltaCredit(fundingParams(toWei("7")), db.pool), /conflicting legacy/);
  assert.equal(db.state.balances.size, 0);
});
