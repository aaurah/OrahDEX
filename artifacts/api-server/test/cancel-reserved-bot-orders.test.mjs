import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_STATUSES,
  RESERVED_IDENTITIES,
  cancelExitCode,
  cancelReservedBotOrders,
} from "../scripts/cancel-reserved-bot-orders.mjs";

const IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "operator",
};

function fakePool(state, { identity = {} } = {}) {
  const queries = [];
  let snapshot = null;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const active = () => state.orders.filter(
    (o) => RESERVED_IDENTITIES.includes(o.wallet_address.toUpperCase())
      && ACTIVE_STATUSES.includes(o.status),
  );
  const client = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
      queries.push(q);
      if (q.startsWith("begin")) { snapshot = clone(state); return { rows: [], rowCount: 0 }; }
      if (q === "commit") { snapshot = null; return { rows: [], rowCount: 0 }; }
      if (q === "rollback") {
        if (snapshot) { state.orders = snapshot.orders; state.audit = snapshot.audit; }
        snapshot = null;
        return { rows: [], rowCount: 0 };
      }
      if (q.includes("set_config")) return { rows: [], rowCount: 0 };
      if (q.includes("current_database()")) {
        return {
          rows: [{
            database_name: identity.databaseName ?? IDENTITY.databaseName,
            schema_name: IDENTITY.schemaName,
            server_address: IDENTITY.serverAddress,
            server_port: IDENTITY.serverPort,
            database_user: IDENTITY.databaseUser,
            snapshot_at: "2026-12-20T00:00:00Z",
          }],
          rowCount: 1,
        };
      }
      if (q.startsWith("lock table")) return { rows: [], rowCount: 0 };
      if (q.includes("group by 1, 2")) {
        const groups = new Map();
        for (const o of active()) {
          const key = `${o.wallet_address.toUpperCase()}|${o.status}`;
          groups.set(key, (groups.get(key) ?? 0) + 1);
        }
        const rows = [...groups].map(([key, orders]) => {
          const [identityName, status] = key.split("|");
          return { identity: identityName, status, orders };
        });
        return { rows, rowCount: rows.length };
      }
      if (q.includes("with_fills")) {
        const rows = [{
          with_fills: active().filter((o) => Number(o.filled_quantity ?? 0) !== 0).length,
          with_match: active().filter((o) => o.matched_order_id).length,
          with_txid: active().filter((o) => o.txid).length,
        }];
        return { rows, rowCount: 1 };
      }
      if (q.includes("recovery_quarantined")) {
        const rows = [{
          orders: state.orders.filter(
            (o) => RESERVED_IDENTITIES.includes(o.wallet_address.toUpperCase())
              && o.status === "recovery_quarantined",
          ).length,
        }];
        return { rows, rowCount: 1 };
      }
      if (q.includes("from internal_bsv_wallets")) {
        return { rows: [{ rows: state.walletRows }], rowCount: 1 };
      }
      if (q.startsWith("create table")) return { rows: [], rowCount: 0 };
      if (q.startsWith("insert into operator_bot_order_cancellations")) {
        let inserted = 0;
        for (const o of active()) {
          if (!state.audit.some((a) => a.order_id === o.id)) {
            state.audit.push({ order_id: o.id, identity: o.wallet_address.toUpperCase(), previous_status: o.status });
            inserted++;
          }
        }
        return { rows: [], rowCount: inserted };
      }
      if (q.startsWith("update orders")) {
        const targets = active();
        for (const o of targets) o.status = "cancelled";
        return { rows: [], rowCount: targets.length };
      }
      if (q.includes("count(*)::int as orders from orders")) {
        return { rows: [{ orders: active().length }], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${q}`);
    },
    release() {},
  };
  return { pool: { connect: async () => client }, queries };
}

function baseState() {
  return {
    walletRows: 5,
    audit: [],
    orders: [
      { id: "b1", wallet_address: "BOT_LIQUIDITY_ENGINE", status: "open", filled_quantity: "0", matched_order_id: null, txid: null },
      { id: "b2", wallet_address: "bot_arb_engine", status: "partial", filled_quantity: "0", matched_order_id: null, txid: null },
      { id: "b3", wallet_address: "BOT_LIQUIDITY_ENGINE", status: "recovery_quarantined", filled_quantity: "0", matched_order_id: null, txid: null },
      { id: "u1", wallet_address: "0xaa00000000000000000000000000000000000001", status: "open", filled_quantity: "0", matched_order_id: null, txid: null },
      { id: "b4", wallet_address: "EXCHANGE_TREASURY", status: "filled", filled_quantity: "1", matched_order_id: "u1", txid: "abc" },
    ],
  };
}

const run = (state, opts = {}) => cancelReservedBotOrders({
  pool: fakePool(state, opts.poolOpts).pool,
  expectedIdentity: IDENTITY,
  minimumWalletRows: 5,
  ...opts.args,
});

test("dry-run reports active reserved orders and writes nothing", async () => {
  const state = baseState();
  const report = await run(state);
  assert.equal(report.status, "active_found");
  assert.equal(report.activeOrders, 2);
  assert.equal(report.recoveryQuarantinedOrders, 1);
  assert.equal(report.cancelledOrders, 0);
  assert.equal(cancelExitCode(report), 2);
  assert.ok(state.orders.every((o) => o.status !== "cancelled"));
  assert.equal(state.audit.length, 0);
});

test("confirmed run with exact expected count cancels only reserved active orders", async () => {
  const state = baseState();
  const report = await run(state, { args: { confirmed: true, expectedActiveOrders: 2 } });
  assert.equal(report.status, "cancelled");
  assert.equal(report.cancelledOrders, 2);
  assert.equal(cancelExitCode(report), 0);
  const byId = Object.fromEntries(state.orders.map((o) => [o.id, o.status]));
  assert.deepEqual(byId, {
    b1: "cancelled", b2: "cancelled", b3: "recovery_quarantined", u1: "open", b4: "filled",
  });
  assert.equal(state.audit.length, 2);
  const again = await run(state, { args: { confirmed: true, expectedActiveOrders: 0 } });
  assert.equal(again.status, "clean");
});

test("confirmed run refuses on expected-count mismatch", async () => {
  const state = baseState();
  const report = await run(state, { args: { confirmed: true, expectedActiveOrders: 79740 } });
  assert.equal(report.status, "expected_count_mismatch");
  assert.ok(state.orders.every((o) => o.status !== "cancelled"));
});

test("blocked orders with fills/match/txid refuse confirmed run", async () => {
  const state = baseState();
  state.orders[0].filled_quantity = "0.5";
  state.orders[1].txid = "deadbeef";
  const dry = await run(state);
  assert.equal(dry.status, "blocked");
  assert.deepEqual(dry.blocked, { withFills: 1, withMatch: 0, withTxid: 1 });
  const report = await run(state, { args: { confirmed: true, expectedActiveOrders: 2 } });
  assert.equal(report.status, "blocked");
  assert.ok(state.orders.every((o) => o.status !== "cancelled"));
  assert.equal(state.audit.length, 0);
});

test("identity mismatch and wallet floor fail closed with exit 3", async () => {
  const state = baseState();
  const mismatch = await run(state, { poolOpts: { identity: { databaseName: "dev" } } });
  assert.equal(mismatch.status, "database_identity_mismatch");
  assert.equal(cancelExitCode(mismatch), 3);
  state.walletRows = 1;
  const floor = await run(state);
  assert.equal(floor.status, "wallet_row_sanity_floor_failed");
  assert.equal(cancelExitCode(floor), 3);
});

test("confirmed run without expected count throws", async () => {
  await assert.rejects(
    run(baseState(), { args: { confirmed: true } }),
    /expected-active-orders/,
  );
});
