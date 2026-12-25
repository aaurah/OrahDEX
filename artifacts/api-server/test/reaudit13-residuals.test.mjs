import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as reservedLedgerIdentity from "../src/lib/reservedLedgerIdentity.mjs";

const compile = (source) => ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText;

async function loadLib(relPath, stubs = {}) {
  const source = await readFile(new URL(relPath, import.meta.url), "utf8");
  const exports = {};
  vm.runInNewContext(compile(source), {
    exports, BigInt, Buffer, console,
    process: { env: {} },
    setInterval, clearInterval,
    require(name) {
      if (name in stubs) return stubs[name];
      throw new Error(`unexpected require ${name}`);
    },
  });
  return exports;
}

/** In-memory user_balances double honouring the helper's query shapes. */
function balanceDouble(initialRows) {
  const rows = initialRows.map((r) => ({ ...r }));
  return {
    rows,
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
      if (q.startsWith("select wallet_address from user_balances")) {
        const [wallet, asset] = params;
        return { rows: rows.filter((r) =>
          r.wallet_address.toLowerCase() === String(wallet).toLowerCase()
          && r.asset_symbol === asset) };
      }
      if (q.startsWith("update user_balances")) {
        const [wallet, asset, amount] = params;
        const row = rows.find((r) => r.wallet_address === wallet && r.asset_symbol === asset);
        if (row) row.available = String(Number(row.available) + Number(amount));
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (q.startsWith("insert into user_balances")) {
        const [wallet, asset, amount] = params;
        const existing = rows.find((r) => r.wallet_address === wallet && r.asset_symbol === asset);
        if (existing) existing.available = String(Number(existing.available) + Number(amount));
        else rows.push({ wallet_address: wallet, asset_symbol: asset, available: String(amount) });
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected query ${q}`);
    },
  };
}

const CHECKSUMMED = "0xAbC0000000000000000000000000000000000001";

test("credit lands on existing checksummed row, no lowercase twin (N3)", async () => {
  const { creditBalanceCanonical } = await loadLib("../src/lib/canonicalCredit.ts");
  const db = balanceDouble([
    { wallet_address: CHECKSUMMED, asset_symbol: "USDT", available: "10" },
  ]);
  await creditBalanceCanonical(db, CHECKSUMMED.toLowerCase(), "USDT", "5");
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].wallet_address, CHECKSUMMED);
  assert.equal(db.rows[0].available, "15");
});

test("credit inserts canonical row when none exists (N3)", async () => {
  const { creditBalanceCanonical } = await loadLib("../src/lib/canonicalCredit.ts");
  const db = balanceDouble([]);
  await creditBalanceCanonical(db, CHECKSUMMED, "USDT", "5");
  assert.deepEqual(db.rows, [
    { wallet_address: CHECKSUMMED.toLowerCase(), asset_symbol: "USDT", available: "5" },
  ]);
});

test("credit fails closed on existing case-variant duplicates (N3)", async () => {
  const { creditBalanceCanonical } = await loadLib("../src/lib/canonicalCredit.ts");
  const db = balanceDouble([
    { wallet_address: CHECKSUMMED, asset_symbol: "USDT", available: "10" },
    { wallet_address: CHECKSUMMED.toLowerCase(), asset_symbol: "USDT", available: "1" },
  ]);
  await assert.rejects(
    creditBalanceCanonical(db, CHECKSUMMED, "USDT", "5"),
    /DUPLICATE_BALANCE_ROWS/,
  );
  assert.equal(db.rows[0].available, "10");
  assert.equal(db.rows[1].available, "1");
});

test("canonical credit rejects zero, negative, and exponent amounts before SQL", async () => {
  const { creditBalanceCanonical } = await loadLib("../src/lib/canonicalCredit.ts");
  let queried = false;
  const client = { query: async () => { queried = true; return { rows: [] }; } };
  for (const amount of ["0", "0.000", "-1", "1e3", "NaN"]) {
    await assert.rejects(
      creditBalanceCanonical(client, CHECKSUMMED, "USDT", amount),
      /INVALID_CANONICAL_CREDIT_AMOUNT/,
    );
  }
  assert.equal(queried, false);
});

test("owner mint flag waives reserved ban only for exact canonical ids (N7)", () => {
  const { assertLedgerIdentityAllowed } = reservedLedgerIdentity;
  const opts = { allowReservedSystemIdentity: true };
  assert.doesNotThrow(() => assertLedgerIdentityAllowed("BOT_LIQUIDITY_ENGINE", opts));
  assert.doesNotThrow(() => assertLedgerIdentityAllowed(CHECKSUMMED, opts));
  assert.throws(() => assertLedgerIdentityAllowed("bot_liquidity_engine", opts), /exact canonical/);
  assert.throws(() => assertLedgerIdentityAllowed("arbitrary-string", opts), /UNSUPPORTED_WALLET_FORMAT/);
  assert.throws(() => assertLedgerIdentityAllowed("BOT_LIQUIDITY_ENGINE"), /RESERVED/);
});

test("social mutations are gated and swap handler is not shadowed (N1/N2)", async () => {
  const [creatorCoins, socialNft, swap] = await Promise.all([
    readFile(new URL("../src/routes/creatorCoins.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/routes/socialNft.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/routes/swap.ts", import.meta.url), "utf8"),
  ]);
  for (const action of ["follow", "post", "like", "comment", "follow-official"]) {
    assert.match(creatorCoins + socialNft,
      new RegExp(`requireSocialMutationAuth\\(req, res, [^,]+, "${action}"`), action);
  }
  assert.equal((swap.match(/router\.post\("\/swap",/g) ?? []).length, 1);
  assert.equal((swap.match(/router\.post\("\/swap\/quote"/g) ?? []).length, 1);
  assert.doesNotMatch(swap, /settleSwap|synthetic_amm/);
});

test("EVM floor is per-address and funding uses one window per run (N4/N6)", async () => {
  const [evm, funding] = await Promise.all([
    readFile(new URL("../src/lib/evmDepositWatcher.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/fundingRateEngine.ts", import.meta.url), "utf8"),
  ]);
  assert.match(evm, /lower\(deposit_address\) = lower\(\$4\)/);
  assert.match(evm, /legacyUnattributedWei/);
  assert.match(funding, /const settlementNowMs = Date\.now\(\)/);
  assert.doesNotMatch(funding, /fundingSettlementKey\(symbol, pos\.id, Date\.now\(\)\)/);
  assert.match(funding, /SELECT status FROM futures_positions WHERE id = \$1 FOR UPDATE/);
});
