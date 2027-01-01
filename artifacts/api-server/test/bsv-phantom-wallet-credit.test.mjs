import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import {
  bsvAddressFromPrivateKey,
  encryptBsvWalletKey,
} from "../src/lib/bsvWalletCrypto.mjs";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";
import * as moneyPathState from "../src/lib/moneyPathState.mjs";
import * as spotTradingFlags from "../src/lib/spotTradingFlags.mjs";
import * as dwPolicy from "../src/lib/dwPolicy.mjs";

const nodeRequire = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function load(relativePath, dependencies, globals = {}, transformSource) {
  const rawSource = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const source = transformSource ? transformSource(rawSource) : rawSource;
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    Buffer,
    URL,
    URLSearchParams,
    Date,
    BigInt,
    console,
    crypto,
    // Harness simulates an active watcher, so deposit crediting is enabled too.
    process: { env: { DEPOSIT_CREDITING_ENABLED: "true", DEPOSIT_CREDIT_MAX_PER_EVENT: "1000000", TRADING_KILL_SWITCH: "false", DEPOSIT_WALLET_ALLOWLIST: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,0xcccccccccccccccccccccccccccccccccccccccc" } },
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "./moneyPathState.mjs" && !(name in dependencies)) return moneyPathState;
      if (name.endsWith("spotTradingFlags.mjs")) return spotTradingFlags;
      if (name.endsWith("dwPolicy.mjs")) return dwPolicy;
      return name in dependencies ? dependencies[name] : nodeRequire(name);
    },
    ...globals,
  });
  return exports;
}

function normalize(sql) {
  return sql.replace(/\s+/g, " ").trim();
}

const PHANTOM_PREDICATE = /encrypted_key\s*<>\s*'phantom-native'/;
const PHANTOM_POSITIVE = /encrypted_key\s*=\s*'phantom-native'/;

/**
 * Minimal in-memory SQL double for the BSV watcher queries. It interprets the
 * row-visibility predicates in each query so the tests exercise real behaviour:
 * removing a phantom filter or wallet join in the watcher makes phantom rows
 * visible and the assertions fail.
 */
function createDb(seed = {}) {
  const state = {
    internal_bsv_wallets: (seed.wallets ?? []).map(w => ({ created_at: "2026-01-01T00:00:00Z", ...w })),
    bsv_pending_deposits: (seed.pending ?? []).map(p => ({
      amount_sat: 0,
      status: "mempool",
      block_height: null,
      detected_at: "2026-12-18T00:00:00Z",
      confirmed_at: null,
      proof_tries: 0,
      ...p,
    })),
    bsv_deposits_credited: new Map((seed.credited ?? []).map(c => [c.bsv_address, { ...c }])),
    user_balances: new Map((seed.balances ?? []).map(b => [
      `${b.wallet_address}|${b.asset_symbol}`,
      { locked: "0", updated_at: "2026-12-18T00:00:00Z", ...b },
    ])),
    bsv_block_headers: [],
    deposit_events_consumed: new Set(),
  };

  const snapshot = () => JSON.stringify({
    pending: state.bsv_pending_deposits,
    credited: [...state.bsv_deposits_credited.entries()],
    balances: [...state.user_balances.entries()],
    consumed: [...state.deposit_events_consumed],
  });
  const restore = raw => {
    const parsed = JSON.parse(raw);
    state.bsv_pending_deposits = parsed.pending;
    state.bsv_deposits_credited = new Map(parsed.credited);
    state.user_balances = new Map(parsed.balances);
    state.deposit_events_consumed = new Set(parsed.consumed ?? []);
  };

  function execute(sql, params = []) {
    const q = normalize(sql);

    if (/^CREATE TABLE/i.test(q) || /^CREATE INDEX/i.test(q)) {
      return { rows: [], rowCount: 0 };
    }

    if (/^SELECT COUNT\(\*\)::text AS c FROM internal_bsv_wallets/i.test(q)) {
      let wallets = state.internal_bsv_wallets;
      if (/bsv_address IS NOT NULL/i.test(q)) wallets = wallets.filter(w => w.bsv_address);
      if (PHANTOM_PREDICATE.test(q)) wallets = wallets.filter(w =>
        w.encrypted_key !== null && w.encrypted_key !== undefined && w.encrypted_key !== "phantom-native");
      if (PHANTOM_POSITIVE.test(q)) wallets = wallets.filter(w => w.encrypted_key === "phantom-native");
      return { rows: [{ c: String(wallets.length) }], rowCount: 1 };
    }

    if (/^SELECT evm_address, bsv_address, encrypted_key FROM internal_bsv_wallets WHERE bsv_address IS NOT NULL/i.test(q)) {
      let wallets = state.internal_bsv_wallets.filter(w => w.bsv_address);
      if (PHANTOM_PREDICATE.test(q)) wallets = wallets.filter(w =>
        w.encrypted_key !== null && w.encrypted_key !== undefined && w.encrypted_key !== "phantom-native");
      if (PHANTOM_POSITIVE.test(q)) wallets = wallets.filter(w => w.encrypted_key === "phantom-native");
      wallets = [...wallets].sort((a, b) => a.evm_address.localeCompare(b.evm_address));
      const [limit, offset] = params;
      const rows = wallets.slice(offset ?? 0, (offset ?? 0) + (limit ?? wallets.length))
        .map(w => ({
          evm_address: w.evm_address, bsv_address: w.bsv_address, encrypted_key: w.encrypted_key,
        }));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT txid FROM bsv_pending_deposits WHERE txid = \$1 AND bsv_address = \$2/i.test(q)) {
      const rows = state.bsv_pending_deposits
        .filter(p => p.txid === params[0] && p.bsv_address === params[1])
        .map(p => ({ txid: p.txid }));
      return { rows, rowCount: rows.length };
    }

    if (/^INSERT INTO bsv_pending_deposits/i.test(q)) {
      const [txid, bsv_address, user_wallet, amount_sat] = params;
      const exists = state.bsv_pending_deposits.some(p => p.txid === txid && p.bsv_address === bsv_address);
      if (!exists) {
        state.bsv_pending_deposits.push({
          txid, bsv_address, user_wallet, amount_sat, status: "mempool", block_height: null,
          detected_at: new Date().toISOString(), confirmed_at: null, proof_tries: 0,
        });
      }
      return { rows: [], rowCount: exists ? 0 : 1 };
    }

    if (/^SELECT p\.txid, p\.bsv_address, p\.user_wallet, p\.proof_tries, w\.encrypted_key FROM bsv_pending_deposits p/i.test(q)) {
      const usesWalletJoin = /JOIN internal_bsv_wallets w/i.test(q);
      const requiresUserMatch = /(?:lower\(w\.evm_address\)\s*=\s*lower\(p\.user_wallet\)|w\.evm_address\s*=\s*p\.user_wallet)/i.test(q);
      const excludesPhantom = /w\.encrypted_key\s*<>\s*'phantom-native'/i.test(q);
      let pending = state.bsv_pending_deposits.filter(p =>
        p.status === "mempool" && p.proof_tries < (params[0] ?? 8));
      if (usesWalletJoin) {
        pending = pending.filter(p => state.internal_bsv_wallets.some(w =>
          w.bsv_address === p.bsv_address
          && (!requiresUserMatch || w.evm_address.toLowerCase() === p.user_wallet.toLowerCase())
          && (!excludesPhantom || (w.encrypted_key !== null && w.encrypted_key !== undefined && w.encrypted_key !== "phantom-native"))));
      }
      pending = [...pending].sort((a, b) => String(a.detected_at).localeCompare(String(b.detected_at))).slice(0, 20);
      return {
        rows: pending.map(p => {
          const wallet = state.internal_bsv_wallets.find(w =>
            w.bsv_address === p.bsv_address && w.evm_address.toLowerCase() === p.user_wallet.toLowerCase());
          return {
            txid: p.txid, bsv_address: p.bsv_address, user_wallet: p.user_wallet,
            proof_tries: p.proof_tries, encrypted_key: wallet?.encrypted_key,
          };
        }),
        rowCount: pending.length,
      };
    }

    if (/^UPDATE bsv_pending_deposits SET proof_tries = proof_tries \+ 1/i.test(q)) {
      let changed = 0;
      for (const p of state.bsv_pending_deposits) {
        if (p.txid === params[0] && p.bsv_address === params[1]) { p.proof_tries += 1; changed++; }
      }
      return { rows: [], rowCount: changed };
    }

    if (/^UPDATE bsv_pending_deposits SET proof_tries = GREATEST\(0, proof_tries - 1\)/i.test(q)) {
      let changed = 0;
      for (const p of state.bsv_pending_deposits) {
        if (p.txid === params[0] && p.bsv_address === params[1] && p.status === "mempool") {
          p.proof_tries = Math.max(0, p.proof_tries - 1);
          changed++;
        }
      }
      return { rows: [], rowCount: changed };
    }

    if (/^SELECT height FROM bsv_block_headers/i.test(q)) {
      return { rows: [], rowCount: 0 };
    }

    if (/^UPDATE bsv_pending_deposits SET status = 'confirmed'/i.test(q)) {
      let changed = 0;
      for (const p of state.bsv_pending_deposits) {
        if (p.txid === params[0] && p.bsv_address === params[1]) {
          p.status = "confirmed"; p.block_height = params[2] ?? null; p.confirmed_at = new Date().toISOString(); changed++;
        }
      }
      return { rows: [], rowCount: changed };
    }

    if (/^UPDATE bsv_pending_deposits SET status = 'stale'/i.test(q)) {
      let changed = 0;
      const now = Date.now();
      for (const p of state.bsv_pending_deposits) {
        if (
          p.status === "mempool" &&
          p.proof_tries >= params[0] &&
          Date.parse(p.detected_at) < now - 24 * 60 * 60 * 1000
        ) {
          p.status = "stale";
          changed++;
        }
      }
      return { rows: [], rowCount: changed };
    }

    if (/^CREATE TABLE IF NOT EXISTS internal_bsv_wallets/i.test(q)) return { rows: [], rowCount: 0 };
    if (/^ALTER TABLE internal_bsv_wallets/i.test(q)) return { rows: [], rowCount: 0 };
    if (/^CREATE INDEX IF NOT EXISTS idx_internal_bsv_wallets/i.test(q)) return { rows: [], rowCount: 0 };

    if (/^SELECT evm_address, bsv_address, encrypted_key FROM internal_bsv_wallets WHERE bsv_address = \$1 FOR UPDATE/i.test(q)) {
      const rows = state.internal_bsv_wallets
        .filter(w => w.bsv_address === params[0])
        .map(({ evm_address, bsv_address, encrypted_key }) => ({ evm_address, bsv_address, encrypted_key }));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT evm_address, bsv_address, encrypted_key FROM internal_bsv_wallets WHERE lower\(evm_address\) = \$1/i.test(q)) {
      const rows = state.internal_bsv_wallets
        .filter(w => w.evm_address.toLowerCase() === params[0])
        .map(({ evm_address, bsv_address, encrypted_key }) => ({ evm_address, bsv_address, encrypted_key }));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT evm_address, bsv_address, bch_address, encrypted_key FROM internal_bsv_wallets WHERE lower\(evm_address\) = \$1/i.test(q)) {
      const rows = state.internal_bsv_wallets
        .filter(w => w.evm_address.toLowerCase() === params[0])
        .map(({ evm_address, bsv_address, bch_address, encrypted_key }) => ({
          evm_address, bsv_address, bch_address: bch_address ?? null, encrypted_key,
        }));
      return { rows, rowCount: rows.length };
    }

    if (/^INSERT INTO bsv_deposits_credited .* ON CONFLICT \(bsv_address\) DO NOTHING/i.test(q)) {
      if (!state.bsv_deposits_credited.has(params[0])) {
        state.bsv_deposits_credited.set(params[0], {
          bsv_address: params[0], user_wallet: params[1], total_satoshis: 0, last_seen_at: new Date().toISOString(),
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (/^SELECT user_wallet, total_satoshis::text FROM bsv_deposits_credited/i.test(q)) {
      const row = state.bsv_deposits_credited.get(params[0]);
      return {
        rows: row ? [{ user_wallet: row.user_wallet, total_satoshis: String(row.total_satoshis) }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (/^INSERT INTO bsv_deposits_credited .* DO UPDATE SET last_seen_at = now\(\)/i.test(q)) {
      const row = state.bsv_deposits_credited.get(params[0]);
      if (row) row.last_seen_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }

    if (/^INSERT INTO bsv_deposits_credited .* DO UPDATE SET total_satoshis = EXCLUDED\.total_satoshis/i.test(q)) {
      const existing = state.bsv_deposits_credited.get(params[0]) ?? { bsv_address: params[0], user_wallet: params[1] };
      existing.user_wallet = params[1];
      existing.total_satoshis = Number(params[2]);
      existing.last_seen_at = new Date().toISOString();
      state.bsv_deposits_credited.set(params[0], existing);
      return { rows: [], rowCount: 1 };
    }

    if (/^INSERT INTO deposit_events_consumed/i.test(q)) {
      if (state.deposit_events_consumed.has(params[0])) return { rows: [], rowCount: 0 };
      state.deposit_events_consumed.add(params[0]);
      return { rows: [{ event_key: params[0] }], rowCount: 1 };
    }

    if (/^INSERT INTO user_balances/i.test(q)) {
      const key = `${params[0]}|BSV`;
      const existing = state.user_balances.get(key);
      if (existing) {
        existing.available = (Number(existing.available) + Number(params[1])).toString();
        existing.updated_at = new Date().toISOString();
      } else {
        state.user_balances.set(key, {
          wallet_address: params[0], asset_symbol: "BSV", available: String(params[1]), locked: "0",
          updated_at: new Date().toISOString(),
        });
      }
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unhandled query in test double: ${q}`);
  }

  const pool = {
    async query(sql, params) { return execute(sql, params); },
    async connect() {
      let txSnapshot = null;
      return {
        async query(sql, params) {
          const q = normalize(sql);
          if (q === "BEGIN") { txSnapshot = snapshot(); return { rows: [], rowCount: 0 }; }
          if (q === "COMMIT") { txSnapshot = null; return { rows: [], rowCount: 0 }; }
          if (q === "ROLLBACK") {
            if (txSnapshot !== null) { restore(txSnapshot); txSnapshot = null; }
            return { rows: [], rowCount: 0 };
          }
          return execute(sql, params);
        },
        release() {},
      };
    },
  };

  return { pool, state };
}

async function makeWatcherHarness(db, overrides = {}, { active = true } = {}) {
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const intervalCalls = [];
  const internalWallet = await loadInternalWallet(db);
  const mod = await load("../src/lib/bsvMempoolWatcher.ts", {
    "@workspace/db": { pool: db.pool },
    "./logger.js": { logger },
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false, wocBase: "http://woc.invalid" } },
    "./selfHealing.js": {
      guardedInterval(name, fn, intervalMs, opts) { intervalCalls.push({ name, fn, intervalMs, opts }); },
    },
    "./bsvSpvVerifier.js": {
      async fetchMerkleProof() {
        return { blockHash: "block-1", index: 0, nodes: [], merkleRoot: "root", txOrId: "tx-1" };
      },
      verifyMerkleProof() { return true; },
      async fetchTxAmountToAddress() { return 100_000; },
      async fetchAddressHistory() { return [{ tx_hash: "tx-1", height: 0 }]; },
      ...overrides.spv,
    },
    "./bsvHeaderChain.js": {
      async ensureHeaderTable() {},
      async syncNewHeaders() {},
      async getValidatedMerkleRoot() { return "root"; },
      ...overrides.header,
    },
    "./bsvDepositWatcher.js": {
      applyDeltaCredit: overrides.applyDeltaCredit,
      async fetchBalance() { return { confirmed: 100_000, unconfirmed: 0 }; },
      ...overrides.deposit,
    },
    "./internalBsvWallet.js": internalWallet,
  }, {}, active
    ? source => {
      const pausedFlag = 'import { BSV_MEMPOOL_WATCHER_ACTIVE } from "./moneyPathState.mjs";';
      assert.ok(source.includes(pausedFlag), "test fixture must preserve the production pause gate");
      return source.replace(pausedFlag, "const BSV_MEMPOOL_WATCHER_ACTIVE = true;");
    }
    : undefined);
  return { mod, logger, intervalCalls };
}

async function loadInternalWallet(db) {
  return load("../src/lib/internalBsvWallet.ts", {
    "@workspace/db": { pool: db.pool },
    "./bsvWalletCrypto.mjs": await import("../src/lib/bsvWalletCrypto.mjs"),
  }, { process: { env: { BSV_WALLET_SECRET: TEST_SECRET } } });
}

async function loadDeposit(db, overrides = {}, { active = true } = {}) {
  const internalWallet = await loadInternalWallet(db);
  const mod = await load("../src/lib/bsvDepositWatcher.ts", {
    "@workspace/db": { pool: db.pool },
    "./logger.js": { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false, wocBase: "http://woc.invalid" } },
    "./selfHealing.js": { guardedInterval() {} },
    "./money.js": await load("../src/lib/money.ts", {}),
    "./internalBsvWallet.js": internalWallet,
    "./reservedLedgerIdentity.mjs": reservedLedgerIdentity,
    "./moneyPathState.mjs": moneyPathState,
    "./canonicalCredit.js": {
      creditBalanceCanonical: async (client, wallet, asset, amount) => {
        await client.query(
          `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at) VALUES ($1, '${asset}', $2, '0', now()) ON CONFLICT (wallet_address, asset_symbol) DO UPDATE SET available = user_balances.available + $2, updated_at = now()`,
          [wallet, amount],
        );
      },
    },
    ...overrides,
  }, {}, active
    ? source => {
      const pausedFlag = 'import { BSV_DEPOSIT_WATCHER_ACTIVE } from "./moneyPathState.mjs";';
      assert.ok(source.includes(pausedFlag), "test fixture must preserve the production pause gate");
      return source.replace(pausedFlag, "const BSV_DEPOSIT_WATCHER_ACTIVE = true;");
    }
    : undefined);
  // DW-07: harness supplies a verified tx-level event covering the balance.
  const originalApply = mod.applyDeltaCredit;
  mod.applyDeltaCredit = (params) => originalApply({
    ...params,
    depositEvent: params.depositEvent ?? {
      verified: true, txId: "fixture-tx", outputId: "0", network: "bsv",
      ownerWallet: params.userWallet, asset: "BSV", recipient: params.bsvAddress,
      amount: (params.confirmedSat / 1e8).toString(), confirmations: 6,
    },
  });
  return mod;
}

const ATTACKER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const USER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PHANTOM_ADDRESS = "1PhantomThirdPartyAddress";
const TEST_SECRET = "test-only BSV wallet encryption secret";
const TEST_PRIVATE_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
const OTHER_PRIVATE_KEY = "0000000000000000000000000000000000000000000000000000000000000002";
const REAL_ADDRESS = bsvAddressFromPrivateKey(TEST_PRIVATE_KEY);

function walletRow({
  evmAddress = USER,
  privateKey = TEST_PRIVATE_KEY,
  bsvAddress = bsvAddressFromPrivateKey(privateKey),
} = {}) {
  return {
    evm_address: evmAddress,
    bsv_address: bsvAddress,
    encrypted_key: encryptBsvWalletKey(privateKey, TEST_SECRET),
  };
}

function assertCreditResult(actual, status, deltaSat) {
  assert.equal(actual.status, status);
  assert.equal(actual.deltaSat, deltaSat);
}

test("phantom-native wallet and its pending deposit never receive a ledger credit", async () => {
  const db = createDb({
    wallets: [{ evm_address: ATTACKER, bsv_address: PHANTOM_ADDRESS, encrypted_key: "phantom-native" }],
    pending: [{
      txid: "tx-phantom", bsv_address: PHANTOM_ADDRESS, user_wallet: ATTACKER,
      amount_sat: 100_000, status: "mempool", proof_tries: 0,
    }],
  });
  const deposit = await loadDeposit(db);
  const { mod } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit });

  await mod.mempoolTick();

  assert.equal(db.state.user_balances.size, 0, "phantom address must not create a BSV balance");
  assert.equal(db.state.bsv_deposits_credited.size, 0, "phantom address must not increase bsv_deposits_credited");
  const pending = db.state.bsv_pending_deposits.find(p => p.txid === "tx-phantom");
  assert.equal(pending.status, "mempool", "phantom pending deposit must not be marked confirmed");
});

test("pending deposit for an address with no bound wallet row is never credited", async () => {
  const db = createDb({
    wallets: [],
    pending: [{
      txid: "tx-orphan", bsv_address: "1UnboundAddress", user_wallet: ATTACKER,
      amount_sat: 100_000, status: "mempool", proof_tries: 0,
    }],
  });
  const deposit = await loadDeposit(db);
  const { mod } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit });

  await mod.mempoolTick();

  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
  assert.equal(db.state.bsv_pending_deposits[0].status, "mempool", "unbound deposits must not be marked confirmed");
});

test("applyDeltaCredit refuses a phantom address and credits nothing", async () => {
  const db = createDb({
    wallets: [{ evm_address: ATTACKER, bsv_address: PHANTOM_ADDRESS, encrypted_key: "phantom-native" }],
  });
  const deposit = await loadDeposit(db);

  const result = await deposit.applyDeltaCredit({
    userWallet: ATTACKER,
    bsvAddress: PHANTOM_ADDRESS,
    confirmedSat: 100_000,
  });

  assertCreditResult(result, "refused", 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
});

test("marker variants and NULL keys are refused even when the SQL marker differs", async () => {
  for (const encryptedKey of ["Phantom-Native", "phantom-native ", "", null]) {
    const db = createDb({
      wallets: [{ evm_address: USER, bsv_address: REAL_ADDRESS, encrypted_key: encryptedKey }],
    });
    const deposit = await loadDeposit(db);
    const result = await deposit.applyDeltaCredit({
      userWallet: USER,
      bsvAddress: REAL_ADDRESS,
      confirmedSat: 100_000,
    });

    assertCreditResult(result, "refused", 0);
    assert.equal(db.state.user_balances.size, 0);
    assert.equal(db.state.bsv_deposits_credited.size, 0);
  }
});

test("applyDeltaCredit refuses a wallet row bound to a different user", async () => {
  const db = createDb({
    wallets: [walletRow()],
  });
  const deposit = await loadDeposit(db);

  const result = await deposit.applyDeltaCredit({
    userWallet: ATTACKER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assertCreditResult(result, "refused", 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
});

test("applyDeltaCredit directly refuses an overwritten legitimate wallet key", async () => {
  const db = createDb({
    wallets: [walletRow({ privateKey: OTHER_PRIVATE_KEY, bsvAddress: REAL_ADDRESS })],
  });
  const deposit = await loadDeposit(db);

  const result = await deposit.applyDeltaCredit({
    userWallet: USER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assertCreditResult(result, "refused", 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
});

test("a legitimate server-generated wallet still credits normally", async () => {
  const db = createDb({
    wallets: [walletRow()],
  });
  const deposit = await loadDeposit(db);
  const { mod } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit });

  await mod.mempoolTick();

  const balance = db.state.user_balances.get(`${USER}|BSV`);
  assert.ok(balance, "legitimate deposit must create a BSV balance row");
  assert.equal(Number(balance.available), 0.001, "100000 satoshis must credit as 0.001 BSV");
  const credited = db.state.bsv_deposits_credited.get(REAL_ADDRESS);
  assert.ok(credited, "legitimate deposit must increase bsv_deposits_credited");
  assert.equal(credited.total_satoshis, 100_000);
  assert.equal(credited.user_wallet, USER);
  const pending = db.state.bsv_pending_deposits.find(p => p.bsv_address === REAL_ADDRESS);
  assert.equal(pending.status, "confirmed");
});

test("an overwritten legitimate wallet key is refused and its pending deposit stays unconfirmed", async () => {
  const db = createDb({
    wallets: [walletRow({ privateKey: OTHER_PRIVATE_KEY, bsvAddress: REAL_ADDRESS })],
    pending: [{
      txid: "tx-overwritten", bsv_address: REAL_ADDRESS, user_wallet: USER,
      amount_sat: 100_000, status: "mempool", proof_tries: 0,
    }],
  });
  const deposit = await loadDeposit(db);
  const { mod } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit });

  await mod.mempoolTick();

  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
  assert.equal(db.state.bsv_pending_deposits[0].status, "mempool");
  assert.equal(db.state.bsv_pending_deposits[0].proof_tries, 0, "wallet refusals must not consume the SPV retry budget");
});

test("an unverified row remains retryable after the stored key is repaired", async () => {
  const db = createDb({
    wallets: [walletRow({ privateKey: OTHER_PRIVATE_KEY, bsvAddress: REAL_ADDRESS })],
    pending: [{
      txid: "tx-repaired", bsv_address: REAL_ADDRESS, user_wallet: USER,
      amount_sat: 100_000, status: "mempool", proof_tries: 7,
    }],
  });
  const deposit = await loadDeposit(db);
  let proofLookups = 0;
  const { mod } = await makeWatcherHarness(db, {
    applyDeltaCredit: deposit.applyDeltaCredit,
    spv: {
      async fetchAddressHistory() { return []; },
      async fetchMerkleProof() {
        proofLookups++;
        return { blockHash: "block-1", index: 0, nodes: [], merkleRoot: "root", txOrId: "tx-repaired" };
      },
    },
  });

  await mod.mempoolTick();
  assert.equal(proofLookups, 0);
  assert.equal(db.state.bsv_pending_deposits[0].proof_tries, 7);
  assert.equal(db.state.bsv_pending_deposits[0].status, "mempool");

  db.state.internal_bsv_wallets[0] = walletRow();
  await mod.mempoolTick();

  assert.equal(proofLookups, 1);
  assert.equal(db.state.bsv_pending_deposits[0].status, "confirmed");
  assert.equal(Number(db.state.user_balances.get(`${USER}|BSV`).available), 0.001);
});

test("an old unverified row is not marked stale before its retry budget is used", async () => {
  const db = createDb({
    wallets: [walletRow({ privateKey: OTHER_PRIVATE_KEY, bsvAddress: REAL_ADDRESS })],
    pending: [{
      txid: "tx-old-unverified", bsv_address: REAL_ADDRESS, user_wallet: USER,
      amount_sat: 100_000, status: "mempool", proof_tries: 7,
      detected_at: "2026-01-01T00:00:00Z",
    }],
  });
  const { mod } = await makeWatcherHarness(db);

  await mod.mempoolTick();

  assert.equal(db.state.bsv_pending_deposits[0].status, "mempool");
  assert.equal(db.state.bsv_pending_deposits[0].proof_tries, 7);
});

test("the mempool scanner skips provider lookups for an unverified stored key", async () => {
  const db = createDb({
    wallets: [walletRow({ privateKey: OTHER_PRIVATE_KEY, bsvAddress: REAL_ADDRESS })],
  });
  const calls = { addressHistory: 0, merkleProof: 0 };
  const { mod } = await makeWatcherHarness(db, {
    spv: {
      async fetchAddressHistory() { calls.addressHistory++; return []; },
      async fetchMerkleProof() { calls.merkleProof++; return null; },
    },
  });

  await mod.mempoolTick();

  assert.deepEqual(calls, { addressHistory: 0, merkleProof: 0 });
  assert.equal(db.state.bsv_pending_deposits.length, 0);
});

test("mempoolTick excludes exact markers and NULL keys and refuses marker variants before providers", async () => {
  const db = createDb({
    wallets: [
      { evm_address: USER, bsv_address: PHANTOM_ADDRESS, encrypted_key: "phantom-native" },
      { evm_address: ATTACKER, bsv_address: REAL_ADDRESS, encrypted_key: null },
      { evm_address: "0xcccccccccccccccccccccccccccccccccccccccc", bsv_address: "1VariantMarker", encrypted_key: "Phantom-Native" },
    ],
    pending: [
      { txid: "tx-exact-marker", bsv_address: PHANTOM_ADDRESS, user_wallet: USER, status: "mempool", proof_tries: 0 },
      { txid: "tx-null-key", bsv_address: REAL_ADDRESS, user_wallet: ATTACKER, status: "mempool", proof_tries: 0 },
      { txid: "tx-marker-variant", bsv_address: "1VariantMarker", user_wallet: "0xcccccccccccccccccccccccccccccccccccccccc", status: "mempool", proof_tries: 0 },
    ],
  });
  const calls = { addressHistory: 0, merkleProof: 0 };
  const { mod } = await makeWatcherHarness(db, {
    spv: {
      async fetchAddressHistory() { calls.addressHistory++; return []; },
      async fetchMerkleProof() { calls.merkleProof++; return null; },
    },
  });

  await mod.mempoolTick();

  assert.deepEqual(calls, { addressHistory: 0, merkleProof: 0 });
  assert.equal(db.state.bsv_pending_deposits.length, 3);
  assert.deepEqual(
    db.state.bsv_pending_deposits.map(({ status, proof_tries }) => [status, proof_tries]),
    Array.from({ length: 3 }, () => ["mempool", 0]),
  );
});

test("the balance scanTick skips phantom, NULL, and variant-marker rows before provider lookup", async () => {
  const db = createDb({
    wallets: [
      { evm_address: USER, bsv_address: PHANTOM_ADDRESS, encrypted_key: "phantom-native" },
      { evm_address: ATTACKER, bsv_address: REAL_ADDRESS, encrypted_key: null },
      { evm_address: `${ATTACKER}2`, bsv_address: "1VariantMarker", encrypted_key: "Phantom-Native" },
    ],
  });
  const deposit = await loadDeposit(db, {}, { active: true });
  const providerCalls = [];
  const creditCalls = [];

  await deposit.scanTick({
    db: db.pool,
    async fetchBalance(address) {
      providerCalls.push(address);
      return { confirmed: 100_000, unconfirmed: 0 };
    },
    async applyDeltaCredit(params) {
      creditCalls.push(params);
      return { status: "credited", deltaSat: 100_000 };
    },
  });

  assert.deepEqual(providerCalls, []);
  assert.deepEqual(creditCalls, []);
});

test("the balance scanTick fetches and submits a valid wallet for credit", async () => {
  const db = createDb({ wallets: [walletRow()] });
  const deposit = await loadDeposit(db, {}, { active: true });
  const providerCalls = [];
  const creditCalls = [];

  await deposit.scanTick({
    db: db.pool,
    async fetchBalance(address) {
      providerCalls.push(address);
      return { confirmed: 123_456, unconfirmed: 0 };
    },
    async applyDeltaCredit(params) {
      creditCalls.push(params);
      return { status: "credited", deltaSat: 123_456 };
    },
  });

  assert.deepEqual(providerCalls, [REAL_ADDRESS]);
  assert.deepEqual(JSON.parse(JSON.stringify(creditCalls)), [{
    userWallet: USER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 123_456,
  }]);
});

test("the balance scanTick refuses direct calls while its pause gate is active", async () => {
  const db = createDb({ wallets: [walletRow()] });
  const deposit = await loadDeposit(db, {}, { active: false });
  await assert.rejects(
    deposit.applyDeltaCredit({ userWallet: USER, bsvAddress: REAL_ADDRESS, confirmedSat: 1 }),
    /paused/i,
  );
  let dependencyCalls = 0;

  await assert.rejects(
    deposit.scanTick({
      db: { async query() { dependencyCalls++; return { rows: [] }; } },
      async fetchBalance() { dependencyCalls++; return { confirmed: 1, unconfirmed: 0 }; },
      async applyDeltaCredit() { dependencyCalls++; return { status: "credited", deltaSat: 1 }; },
    }),
    /deposit watcher is paused/i,
  );

  assert.equal(dependencyCalls, 0, "a paused direct call must stop before touching injected dependencies");
  assert.equal(db.state.user_balances.size, 0);
});

test("existing BSV wallet address reads reject a stored key that derives another address", async () => {
  const db = createDb({
    wallets: [walletRow({ privateKey: OTHER_PRIVATE_KEY, bsvAddress: REAL_ADDRESS })],
  });
  const internalWallet = await loadInternalWallet(db);

  await assert.rejects(
    internalWallet.getOrCreateBsvWallet(USER),
    /failed address verification/,
  );
  await assert.rejects(
    internalWallet.getBsvWallet(USER),
    /failed address verification/,
  );
});

test("checksummed EVM owner rows remain discoverable and credit to the normalized owner", async () => {
  const checksummedUser = `0x${USER.slice(2).toUpperCase()}`;
  const db = createDb({
    wallets: [walletRow({ evmAddress: checksummedUser })],
    pending: [{
      txid: "tx-case-owner", bsv_address: REAL_ADDRESS, user_wallet: USER,
      amount_sat: 100_000, status: "mempool", proof_tries: 0,
    }],
  });
  const deposit = await loadDeposit(db);
  const { mod } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit });

  await mod.mempoolTick();

  assert.equal(db.state.bsv_pending_deposits[0].status, "confirmed");
  assert.equal(Number(db.state.user_balances.get(`${USER}|BSV`).available), 0.001);
  const internalWallet = await loadInternalWallet(db);
  const addressRecord = await internalWallet.getBsvWallet(USER);
  assert.equal(addressRecord.bsvAddress, REAL_ADDRESS);
});

test("duplicate wallet rows for one BSV address are refused before any credit", async () => {
  const db = createDb({
    wallets: [walletRow(), walletRow({ evmAddress: ATTACKER })],
  });
  const deposit = await loadDeposit(db);

  const result = await deposit.applyDeltaCredit({
    userWallet: USER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assertCreditResult(result, "refused", 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
});

test("a credited-balance baseline bound to another user is not reassigned", async () => {
  const db = createDb({
    wallets: [walletRow()],
    credited: [{
      bsv_address: REAL_ADDRESS,
      user_wallet: ATTACKER,
      total_satoshis: 50_000,
    }],
  });
  const deposit = await loadDeposit(db);

  const result = await deposit.applyDeltaCredit({
    userWallet: USER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assertCreditResult(result, "refused", 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.get(REAL_ADDRESS).user_wallet, ATTACKER);
});

test("applyDeltaCredit credits a legitimate server-generated wallet directly", async () => {
  const db = createDb({
    wallets: [walletRow()],
  });
  const deposit = await loadDeposit(db);

  const result = await deposit.applyDeltaCredit({
    userWallet: USER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assertCreditResult(result, "credited", 100_000);
  assert.equal(Number(db.state.user_balances.get(`${USER}|BSV`).available), 0.001);
  assert.equal(db.state.bsv_deposits_credited.get(REAL_ADDRESS).total_satoshis, 100_000);
});

test("mempool watcher stays paused by default and does not register its interval", async () => {
  const db = createDb();
  const deposit = await loadDeposit(db, {}, { active: false });
  const { mod, intervalCalls } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit }, { active: false });

  mod.startBsvMempoolWatcher();
  await assert.rejects(mod.mempoolTick(), /paused/i);

  assert.equal(intervalCalls.length, 0, "paused watcher must not schedule mempoolTick");
});

test("balance deposit watcher stays paused by default and does not register its interval", async () => {
  const db = createDb();
  const intervalCalls = [];
  const deposit = await loadDeposit(db, {
    "./selfHealing.js": {
      guardedInterval(...args) { intervalCalls.push(args); },
    },
  }, { active: false });

  deposit.startBsvDepositWatcher();

  assert.equal(intervalCalls.length, 0, "paused watcher must not schedule scanTick");
});
