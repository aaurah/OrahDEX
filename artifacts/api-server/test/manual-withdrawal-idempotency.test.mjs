import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const nodeRequire = createRequire(import.meta.url);

async function loadTypeScript(relativePath, dependencies) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    BigInt,
    Buffer,
    console: { log() {}, warn() {}, error() {} },
    process: { argv: [], env: {} },
    require(name) {
      return name in dependencies ? dependencies[name] : nodeRequire(name);
    },
  });
  return exports;
}

function createDatabase(money) {
  const state = {
    available: "0.02",
    withdrawals: [],
    connectCount: 0,
    rollbackCount: 0,
  };
  const client = {
    async query(sql, params = []) {
      const query = sql.replace(/\s+/g, " ").trim();
      if (["BEGIN", "COMMIT"].includes(query)) return { rows: [], rowCount: 0 };
      if (query === "ROLLBACK") {
        state.rollbackCount++;
        return { rows: [], rowCount: 0 };
      }
      if (query.startsWith("SELECT available FROM user_balances")) {
        return { rows: [{ available: state.available }], rowCount: 1 };
      }
      if (query.startsWith("SELECT id, status, txid FROM withdrawal_requests")) {
        const [id, wallet, asset, amount, network, recipient] = params;
        const existing = state.withdrawals.find((row) =>
          row.id === id ||
          (row.wallet_address === wallet &&
            row.asset === asset &&
            money.parseUnits(row.amount, 18) === money.parseUnits(amount, 18) &&
            row.network === network &&
            row.recipient === recipient),
        );
        return { rows: existing ? [{ ...existing }] : [], rowCount: existing ? 1 : 0 };
      }
      if (query.startsWith("UPDATE user_balances SET available = available -")) {
        const amount = money.parseUnits(params[0], 18);
        state.available = money.formatUnits(money.parseUnits(state.available, 18) - amount, 18);
        return { rows: [], rowCount: 1 };
      }
      if (query.startsWith("INSERT INTO withdrawal_requests")) {
        const [id, wallet_address, asset, amount, network, network_label, recipient, note] = params;
        state.withdrawals.push({
          id, wallet_address, asset, amount, network, network_label, recipient,
          status: "processing", note, txid: null,
        });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected transaction query: ${query}`);
    },
    release() {},
  };

  const database = {
    async connect() {
      state.connectCount++;
      return client;
    },
    async query(sql, params = []) {
      const query = sql.replace(/\s+/g, " ").trim();
      if (query.startsWith("UPDATE withdrawal_requests SET status='completed'")) {
        const [txid, id] = params;
        const row = state.withdrawals.find((item) => item.id === id);
        if (row && row.status === "processing") {
          row.status = "completed";
          row.txid = txid;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      throw new Error(`Unexpected database query: ${query}`);
    },
    async end() {},
  };

  return { database, state };
}

test("manual restoration double-run debits and broadcasts only once", async () => {
  const money = await loadTypeScript("../src/lib/money.ts", {});
  const script = await loadTypeScript("../scripts/manual-withdrawal.ts", {
    "@workspace/db": { pool: { async end() {} } },
    "../src/lib/withdrawalProcessor.js": {
      async processWithdrawal() { throw new Error("injected processor must be supplied"); },
    },
    "../src/lib/money.js": money,
  });
  const { database, state } = createDatabase(money);
  let broadcasts = 0;
  const withdrawalProcessor = async () => {
    broadcasts++;
    return { status: "completed", txid: "base-tx-1", explorer: "https://example.invalid/tx/base-tx-1" };
  };

  const first = await script.runManualRestoration({
    database,
    withdrawalProcessor,
    parseAmount: money.parseUnits,
    confirmed: true,
  });
  await assert.rejects(
    script.runManualRestoration({
      database,
      withdrawalProcessor,
      parseAmount: money.parseUnits,
      confirmed: true,
    }),
    /This manual restoration already exists/,
  );

  assert.equal(first.status, "completed");
  assert.equal(state.withdrawals.length, 1);
  assert.equal(state.withdrawals[0].status, "completed");
  assert.equal(state.withdrawals[0].txid, "base-tx-1");
  assert.equal(state.withdrawals[0].note, "Manual restoration of un-credited Base ETH deposit");
  assert.equal(state.withdrawals[0].id, "manual-base-eth-restoration-2026-12-18-v1");
  assert.equal(state.available, "0.0107");
  assert.equal(broadcasts, 1);
  assert.equal(state.rollbackCount, 1);
});

test("manual restoration confirmation is required before opening a transaction", async () => {
  const money = await loadTypeScript("../src/lib/money.ts", {});
  const script = await loadTypeScript("../scripts/manual-withdrawal.ts", {
    "@workspace/db": { pool: { async end() {} } },
    "../src/lib/withdrawalProcessor.js": { async processWithdrawal() {} },
    "../src/lib/money.js": money,
  });
  let connected = false;

  await assert.rejects(
    script.runManualRestoration({
      database: { async connect() { connected = true; } },
      parseAmount: money.parseUnits,
      confirmed: false,
    }),
    /--confirm-manual-base-eth-restoration/,
  );

  assert.equal(connected, false);
});
