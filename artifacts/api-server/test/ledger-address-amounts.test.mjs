import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function loadTsModule(relativePath, dependencies) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports,
    process: { env: {} },
    BigInt,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

const money = await loadTsModule("../src/lib/money.ts", {});
const canonicalCredit = await loadTsModule("../src/lib/canonicalCredit.ts", {});
const reservedIdentity = await import("../src/lib/reservedLedgerIdentity.mjs");
const unverifiedMoneyPaths = await import("../src/lib/unverifiedMoneyPaths.mjs");

const CHECKSUM_ADDRESS = "0x52908400098527886E0F7030069857D2E4169EE7";
const LOWERCASE_ADDRESS = CHECKSUM_ADDRESS.toLowerCase();
const keyFor = (walletAddress, asset) => `${walletAddress}|${asset}`;

function createPool({ balances = [], positions = [], failPositionInsert = false, failBalanceCreditAsset = null } = {}) {
  const state = {
    balances: new Map(balances.map((row) => [keyFor(row.walletAddress, row.asset), {
      wallet_address: row.walletAddress,
      asset_symbol: row.asset,
      available: row.available,
      locked: row.locked ?? "0",
    }])),
    positions: new Map(positions.map((row) => [row.id, { ...row }])),
    nextPositionId: Math.max(0, ...positions.map((row) => row.id)) + 1,
  };
  const calls = [];
  let connectCount = 0;
  let snapshot = null;

  const cloneState = () => ({
    balances: new Map([...state.balances].map(([key, row]) => [key, { ...row }])),
    positions: new Map([...state.positions].map(([id, row]) => [id, { ...row }])),
    nextPositionId: state.nextPositionId,
  });

  const restoreState = (saved) => {
    state.balances = saved.balances;
    state.positions = saved.positions;
    state.nextPositionId = saved.nextPositionId;
  };

  const execute = async (sql, params = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    calls.push({ sql: normalized, params });

    if (normalized === "BEGIN") {
      snapshot = cloneState();
      return { rows: [] };
    }
    if (normalized === "COMMIT") {
      snapshot = null;
      return { rows: [] };
    }
    if (normalized === "ROLLBACK") {
      if (snapshot) restoreState(snapshot);
      snapshot = null;
      return { rows: [] };
    }

    if (normalized.startsWith("SELECT wallet_address FROM user_balances")) {
      const [walletAddress, asset] = params;
      const rows = [...state.balances.values()]
        .filter((row) => row.asset_symbol === asset
          && row.wallet_address.toLowerCase() === walletAddress.toLowerCase())
        .map((row) => ({ wallet_address: row.wallet_address }));
      return { rows };
    }

    if (normalized.startsWith("INSERT INTO user_balances")) {
      const [walletAddress, asset, amount] = params;
      const key = keyFor(walletAddress, asset);
      const row = state.balances.get(key);
      if (amount == null) {
        if (!row) {
          state.balances.set(key, {
            wallet_address: walletAddress,
            asset_symbol: asset,
            available: "0",
            locked: "0",
          });
        }
        return { rows: [] };
      }
      if (asset === failBalanceCreditAsset) throw new Error(`Injected credit failure for ${asset}`);
      if (row) {
        row.available = money.formatUnits(
          money.parseUnits(row.available, 18) + money.parseUnits(amount, 18),
          18,
        );
      } else {
        state.balances.set(key, {
          wallet_address: walletAddress,
          asset_symbol: asset,
          available: amount,
          locked: "0",
        });
      }
      return { rows: [] };
    }

    if (normalized.startsWith("SELECT asset_symbol FROM user_balances")) {
      const [walletAddress, assetA, assetB] = params;
      return {
        rows: [assetA, assetB]
          .map((asset) => state.balances.get(keyFor(walletAddress, asset)))
          .filter(Boolean)
          .map((row) => ({ asset_symbol: row.asset_symbol })),
      };
    }

    if (normalized.startsWith("SELECT available, wallet_address FROM user_balances")) {
      const [walletAddress, asset] = params;
      const row = [...state.balances.values()].find((balance) =>
        balance.asset_symbol === asset
        && balance.wallet_address.toLowerCase() === walletAddress.toLowerCase());
      return {
        rows: row
          ? [{ available: row.available, wallet_address: row.wallet_address }]
          : [],
      };
    }

    if (normalized.startsWith("SELECT available FROM user_balances")) {
      const [walletAddress, asset] = params;
      const row = state.balances.get(keyFor(walletAddress, asset));
      return { rows: row ? [{ available: row.available }] : [] };
    }

    if (normalized.startsWith("UPDATE user_balances")) {
      if (normalized.includes("SET available = available + $3")) {
        const [walletAddress, asset, amount] = params;
        if (asset === failBalanceCreditAsset) {
          throw new Error(`Injected credit failure for ${asset}`);
        }
        const row = state.balances.get(keyFor(walletAddress, asset));
        if (!row) throw new Error(`Missing test balance for ${asset}`);
        row.available = money.formatUnits(
          money.parseUnits(row.available, 18) + money.parseUnits(amount, 18),
          18,
        );
        return { rows: [] };
      }
      const [amount, walletAddress, asset] = params;
      const row = state.balances.get(keyFor(walletAddress, asset));
      if (!row) throw new Error(`Missing test balance for ${asset}`);
      const remaining = money.parseUnits(row.available, 18) - money.parseUnits(amount, 18);
      if (remaining < 0n) throw new Error(`Negative test balance for ${asset}`);
      row.available = money.formatUnits(remaining, 18);
      return { rows: [] };
    }

    if (normalized.startsWith("INSERT INTO liquidity_positions")) {
      if (failPositionInsert) throw new Error("Injected position insert failure");
      const [walletAddress, poolId, assetA, assetB, amountA, amountB, lpTokens] = params;
      const id = state.nextPositionId++;
      state.positions.set(id, {
        id,
        wallet_address: walletAddress,
        pool_id: poolId,
        asset_a: assetA,
        asset_b: assetB,
        amount_a: amountA,
        amount_b: amountB,
        lp_tokens: lpTokens,
        status: "active",
      });
      return { rows: [{ id }] };
    }

    if (normalized.startsWith("SELECT * FROM liquidity_positions")) {
      const [positionId, walletAddress] = params;
      const position = state.positions.get(positionId);
      return {
        rows: position?.wallet_address === walletAddress && position.status === "active"
          ? [{ ...position }]
          : [],
      };
    }

    if (normalized.startsWith("UPDATE liquidity_positions SET status")) {
      const [positionId] = params;
      const position = state.positions.get(positionId);
      if (position) position.status = "removed";
      return { rows: [] };
    }

    throw new Error(`Unexpected SQL in ledger test: ${normalized}`);
  };

  return {
    state,
    calls,
    get connectCount() { return connectCount; },
    pool: {
      query: execute,
      async connect() {
        connectCount += 1;
        return { query: execute, release() {} };
      },
    },
  };
}

async function loadLedger(pool) {
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  return loadTsModule("../src/lib/ledger.ts", {
    "@workspace/db": { pool },
    "./logger.js": { logger },
    "./money.js": money,
    "./canonicalCredit.js": canonicalCredit,
    "./reservedLedgerIdentity.mjs": reservedIdentity,
    "./unverifiedMoneyPaths.mjs": unverifiedMoneyPaths,
  });
}

test("EVM address variants and exact ledger decimal boundaries normalize consistently", async () => {
  const fixture = createPool();
  const ledger = await loadLedger(fixture.pool);

  assert.equal(ledger.normalizeLedgerAddress(CHECKSUM_ADDRESS), LOWERCASE_ADDRESS);
  assert.equal(ledger.normalizeLedgerAddress(LOWERCASE_ADDRESS), LOWERCASE_ADDRESS);
  assert.equal(ledger.normalizeLedgerAddress("Bc1ExampleCaseSensitive"), "Bc1ExampleCaseSensitive");
  assert.equal(ledger.normalizeLedgerAmount("0.000000000000000001"), "0.000000000000000001");
  assert.equal(
    ledger.normalizeLedgerAmount("999999999999999999.999999999999999999"),
    "999999999999999999.999999999999999999",
  );
  assert.throws(() => ledger.normalizeLedgerAmount("1.0000000000000000001"), /18 decimal places/);
  assert.throws(() => ledger.normalizeLedgerAmount("1000000000000000000"), /numeric limit/);
  assert.throws(() => ledger.normalizeLedgerAmount("-1"), /positive decimal/);
  assert.throws(() => ledger.normalizeLedgerAmount("0"), /greater than zero/);
  assert.throws(() => ledger.normalizeLedgerAmount(1), /decimal string/);
  assert.equal(ledger.normalizeLiquidityAmount("1000000000000", "amount"), "1000000000000");
  assert.throws(
    () => ledger.normalizeLiquidityAmount("1000000000000.000000000000000001", "amount"),
    /maximum liquidity amount/,
  );
  assert.equal(fixture.connectCount, 0);
});

test("direct credits and debits from checksum and lowercase EVM addresses share one ledger row", async () => {
  const fixture = createPool();
  const ledger = await loadLedger(fixture.pool);

  await ledger.creditAvailable(CHECKSUM_ADDRESS, "USDC", "1.234567890123456789");
  await ledger.creditAvailable(LOWERCASE_ADDRESS, "USDC", "0.000000000000000001");
  await ledger.debitAvailable(CHECKSUM_ADDRESS, "USDC", "0.234567890123456789");

  assert.equal(fixture.state.balances.size, 1);
  assert.equal(
    fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "USDC")).available,
    "1.000000000000000001",
  );
  assert.ok(fixture.calls
    .filter(({ sql }) => !["BEGIN", "COMMIT", "ROLLBACK"].includes(sql))
    .every(({ params }) => params.includes(LOWERCASE_ADDRESS)));
});

test("liquidity deposits are hard-disabled before any debit (re-audit 15 A1)", async () => {
  const fixture = createPool({
    balances: [
      { walletAddress: LOWERCASE_ADDRESS, asset: "BSV", available: "10" },
      { walletAddress: LOWERCASE_ADDRESS, asset: "USDC", available: "10" },
    ],
  });
  const ledger = await loadLedger(fixture.pool);

  await assert.rejects(ledger.addLiquidity({
    walletAddress: CHECKSUM_ADDRESS,
    poolId: "BSV-USDC",
    assetA: "BSV",
    assetB: "USDC",
    amountA: "1.234567890123456789",
    amountB: "4.938271560493827156",
  }), /LIQUIDITY_ADD_DISABLED/);

  assert.equal(fixture.connectCount, 0, "refusal must precede any transaction");
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "BSV")).available, "10");
  assert.equal(fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "USDC")).available, "10");
  assert.equal(fixture.state.positions.size, 0);
});

test("liquidity adds (valid or invalid amounts) fail before opening a transaction", async () => {
  const fixture = createPool();
  const ledger = await loadLedger(fixture.pool);
  const invalidAmounts = [
    "-1",
    "0",
    "1e-8",
    "1.0000000000000000001",
    "1000000000000.000000000000000001",
  ];

  for (const amountA of invalidAmounts) {
    await assert.rejects(ledger.addLiquidity({
      walletAddress: CHECKSUM_ADDRESS,
      poolId: "BSV-USDC",
      assetA: "BSV",
      assetB: "USDC",
      amountA,
      amountB: "1",
    }), /LIQUIDITY_ADD_DISABLED/);
  }
  assert.equal(fixture.connectCount, 0);
  assert.equal(fixture.calls.length, 0);
});

test("hard-disabled liquidity add never reaches position creation or debits", async () => {
  const fixture = createPool({
    balances: [
      { walletAddress: LOWERCASE_ADDRESS, asset: "BSV", available: "5" },
      { walletAddress: LOWERCASE_ADDRESS, asset: "USDC", available: "7" },
    ],
    failPositionInsert: true,
  });
  const ledger = await loadLedger(fixture.pool);

  await assert.rejects(ledger.addLiquidity({
    walletAddress: CHECKSUM_ADDRESS,
    poolId: "BSV-USDC",
    assetA: "BSV",
    assetB: "USDC",
    amountA: "1.25",
    amountB: "2.5",
  }), /LIQUIDITY_ADD_DISABLED/);

  assert.equal(fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "BSV")).available, "5");
  assert.equal(fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "USDC")).available, "7");
  assert.equal(fixture.state.positions.size, 0);
  assert.equal(fixture.calls.length, 0, "no transaction may open while hard-disabled");
});

test("failed second liquidity withdrawal credit restores the position and first balance", async () => {
  const fixture = createPool({
    balances: [
      { walletAddress: LOWERCASE_ADDRESS, asset: "BSV", available: "2" },
      { walletAddress: LOWERCASE_ADDRESS, asset: "USDC", available: "3" },
    ],
    positions: [{
      id: 41,
      wallet_address: LOWERCASE_ADDRESS,
      pool_id: "BSV-USDC",
      asset_a: "BSV",
      asset_b: "USDC",
      amount_a: "1.000000000000000001",
      amount_b: "2.000000000000000002",
      lp_tokens: "1.414213562373095049",
      status: "active",
    }],
    failBalanceCreditAsset: "USDC",
  });
  const ledger = await loadLedger(fixture.pool);

  process.env.LEGACY_REFUND_RECONCILIATION_EVIDENCED = "true";
  try {
    await assert.rejects(ledger.removeLiquidity({
      walletAddress: CHECKSUM_ADDRESS,
      positionId: 41,
    }), /Injected credit failure for USDC/);
  } finally { delete process.env.LEGACY_REFUND_RECONCILIATION_EVIDENCED; }

  assert.equal(fixture.state.positions.get(41).status, "active");
  assert.equal(fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "BSV")).available, "2");
  assert.equal(fixture.state.balances.get(keyFor(LOWERCASE_ADDRESS, "USDC")).available, "3");
  assert.ok(fixture.calls.some(({ sql }) => sql === "ROLLBACK"));
});
