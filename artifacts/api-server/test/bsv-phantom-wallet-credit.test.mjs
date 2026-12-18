import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);
const compile = source => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function load(relativePath, dependencies, globals = {}) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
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
    process: { env: {} },
    setTimeout,
    clearTimeout,
    require(name) {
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
  };

  const snapshot = () => JSON.stringify({
    pending: state.bsv_pending_deposits,
    credited: [...state.bsv_deposits_credited.entries()],
    balances: [...state.user_balances.entries()],
  });
  const restore = raw => {
    const parsed = JSON.parse(raw);
    state.bsv_pending_deposits = parsed.pending;
    state.bsv_deposits_credited = new Map(parsed.credited);
    state.user_balances = new Map(parsed.balances);
  };

  function execute(sql, params = []) {
    const q = normalize(sql);

    if (/^CREATE TABLE/i.test(q) || /^CREATE INDEX/i.test(q)) {
      return { rows: [], rowCount: 0 };
    }

    if (/^SELECT COUNT\(\*\)::text AS c FROM internal_bsv_wallets/i.test(q)) {
      let wallets = state.internal_bsv_wallets;
      if (/bsv_address IS NOT NULL/i.test(q)) wallets = wallets.filter(w => w.bsv_address);
      if (PHANTOM_PREDICATE.test(q)) wallets = wallets.filter(w => w.encrypted_key !== "phantom-native");
      if (PHANTOM_POSITIVE.test(q)) wallets = wallets.filter(w => w.encrypted_key === "phantom-native");
      return { rows: [{ c: String(wallets.length) }], rowCount: 1 };
    }

    if (/^SELECT evm_address, bsv_address FROM internal_bsv_wallets/i.test(q)) {
      let wallets = state.internal_bsv_wallets.filter(w => w.bsv_address);
      if (PHANTOM_PREDICATE.test(q)) wallets = wallets.filter(w => w.encrypted_key !== "phantom-native");
      if (PHANTOM_POSITIVE.test(q)) wallets = wallets.filter(w => w.encrypted_key === "phantom-native");
      wallets = [...wallets].sort((a, b) => a.evm_address.localeCompare(b.evm_address));
      const [limit, offset] = params;
      const rows = wallets.slice(offset ?? 0, (offset ?? 0) + (limit ?? wallets.length))
        .map(w => ({ evm_address: w.evm_address, bsv_address: w.bsv_address }));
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

    if (/^SELECT p\.txid, p\.bsv_address, p\.user_wallet, p\.proof_tries FROM bsv_pending_deposits p/i.test(q)) {
      const usesWalletJoin = /JOIN internal_bsv_wallets w/i.test(q);
      const requiresUserMatch = /w\.evm_address\s*=\s*p\.user_wallet/i.test(q);
      const excludesPhantom = /w\.encrypted_key\s*<>\s*'phantom-native'/i.test(q);
      let pending = state.bsv_pending_deposits.filter(p =>
        p.status === "mempool" && p.proof_tries < (params[0] ?? 8));
      if (usesWalletJoin) {
        pending = pending.filter(p => state.internal_bsv_wallets.some(w =>
          w.bsv_address === p.bsv_address
          && (!requiresUserMatch || w.evm_address === p.user_wallet)
          && (!excludesPhantom || (w.encrypted_key !== null && w.encrypted_key !== undefined && w.encrypted_key !== "phantom-native"))));
      }
      pending = [...pending].sort((a, b) => String(a.detected_at).localeCompare(String(b.detected_at))).slice(0, 20);
      return {
        rows: pending.map(p => ({
          txid: p.txid, bsv_address: p.bsv_address, user_wallet: p.user_wallet, proof_tries: p.proof_tries,
        })),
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
      return { rows: [], rowCount: 0 };
    }

    if (/^SELECT 1 AS ok FROM internal_bsv_wallets/i.test(q)) {
      const checksAddress = /bsv_address\s*=\s*\$1/i.test(q);
      const checksUser = /evm_address\s*=\s*\$2/i.test(q);
      const excludesPhantom = /encrypted_key\s*<>\s*'phantom-native'/i.test(q);
      const requiresPhantom = /encrypted_key\s*=\s*'phantom-native'/i.test(q);
      const match = state.internal_bsv_wallets.find(w =>
        (!checksAddress || w.bsv_address === params[0])
        && (!checksUser || w.evm_address === params[1])
        && (!excludesPhantom || (w.encrypted_key !== null && w.encrypted_key !== undefined && w.encrypted_key !== "phantom-native"))
        && (!requiresPhantom || w.encrypted_key === "phantom-native"));
      const rows = match ? [{ ok: 1 }] : [];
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

    if (/^SELECT total_satoshis::text FROM bsv_deposits_credited/i.test(q)) {
      const row = state.bsv_deposits_credited.get(params[0]);
      return { rows: row ? [{ total_satoshis: String(row.total_satoshis) }] : [], rowCount: row ? 1 : 0 };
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

function makeWatcherHarness(db, overrides = {}) {
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const intervalCalls = [];
  return load("../src/lib/bsvMempoolWatcher.ts", {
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
  }).then(mod => ({ mod, logger, intervalCalls }));
}

async function loadDeposit(db, overrides = {}) {
  return load("../src/lib/bsvDepositWatcher.ts", {
    "@workspace/db": { pool: db.pool },
    "./logger.js": { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    "./bsvNetworkConfig.js": { BSV_NET: { isTestnet: false, wocBase: "http://woc.invalid" } },
    "./selfHealing.js": { guardedInterval() {} },
    ...overrides,
  });
}

const ATTACKER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const USER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PHANTOM_ADDRESS = "1PhantomThirdPartyAddress";
const REAL_ADDRESS = "1ServerGeneratedUserAddress";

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
});

test("applyDeltaCredit refuses a phantom address and credits nothing", async () => {
  const db = createDb({
    wallets: [{ evm_address: ATTACKER, bsv_address: PHANTOM_ADDRESS, encrypted_key: "phantom-native" }],
  });
  const deposit = await loadDeposit(db);

  const delta = await deposit.applyDeltaCredit({
    userWallet: ATTACKER,
    bsvAddress: PHANTOM_ADDRESS,
    confirmedSat: 100_000,
  });

  assert.equal(delta, 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
});

test("applyDeltaCredit refuses a wallet row bound to a different user", async () => {
  const db = createDb({
    wallets: [{ evm_address: USER, bsv_address: REAL_ADDRESS, encrypted_key: "enc:v1:server-generated" }],
  });
  const deposit = await loadDeposit(db);

  const delta = await deposit.applyDeltaCredit({
    userWallet: ATTACKER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assert.equal(delta, 0);
  assert.equal(db.state.user_balances.size, 0);
  assert.equal(db.state.bsv_deposits_credited.size, 0);
});

test("a legitimate server-generated wallet still credits normally", async () => {
  const db = createDb({
    wallets: [{ evm_address: USER, bsv_address: REAL_ADDRESS, encrypted_key: "enc:v1:server-generated" }],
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

test("applyDeltaCredit credits a legitimate server-generated wallet directly", async () => {
  const db = createDb({
    wallets: [{ evm_address: USER, bsv_address: REAL_ADDRESS, encrypted_key: "enc:v1:server-generated" }],
  });
  const deposit = await loadDeposit(db);

  const delta = await deposit.applyDeltaCredit({
    userWallet: USER,
    bsvAddress: REAL_ADDRESS,
    confirmedSat: 100_000,
  });

  assert.equal(delta, 100_000);
  assert.equal(Number(db.state.user_balances.get(`${USER}|BSV`).available), 0.001);
  assert.equal(db.state.bsv_deposits_credited.get(REAL_ADDRESS).total_satoshis, 100_000);
});

test("mempool watcher stays paused by default and does not register its interval", async () => {
  const db = createDb();
  const deposit = await loadDeposit(db);
  const { mod, intervalCalls } = await makeWatcherHarness(db, { applyDeltaCredit: deposit.applyDeltaCredit });

  mod.startBsvMempoolWatcher();

  assert.equal(intervalCalls.length, 0, "paused watcher must not schedule mempoolTick");
});
