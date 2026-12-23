import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  bsvAddressFromPrivateKey,
  encryptBsvWalletKey,
} from "../src/lib/bsvWalletCrypto.mjs";
import {
  formatScaledDecimal,
  parseScaledDecimal,
  planQuarantine,
  quarantineDuplicateRows,
  quarantineExitCode,
  summarizeQuarantinePlan,
  verifyEvmDepositKey,
} from "../scripts/quarantine-duplicate-rows.mjs";
import {
  isValidBsvAddress,
  seedBsvDepositBaseline,
  seedExitCode,
  validateSeedArguments,
} from "../scripts/seed-bsv-deposit-baseline.mjs";
import { parseMinimumWalletRowsArgument } from "../scripts/bsv-database-identity.mjs";

const BSV_SECRET = "tranche3c-bsv-secret-material";
const EVM_SECRET = "tranche3c-evm-secret-material";
const KEY_ONE = "01".padStart(64, "0");
const KEY_TWO = "02".padStart(64, "0");
const KEY_THREE = "03".padStart(64, "0");
const BSV_ONE = bsvAddressFromPrivateKey(KEY_ONE);
const BSV_TWO = bsvAddressFromPrivateKey(KEY_TWO);
const OWNER_ONE = "0xaa00000000000000000000000000000000000001";
const OWNER_TWO = "0xbb00000000000000000000000000000000000002";
const OWNER_THREE = "0xcc00000000000000000000000000000000000003";
const OWNER_FOUR = "0xdd00000000000000000000000000000000000004";
const IDENTITY = {
  databaseName: "production-wallets",
  schemaName: "public",
  serverAddress: "10.0.0.1",
  serverPort: 5432,
  databaseUser: "operator",
};

function evmAddressFromKey(privateKeyHex) {
  const publicKey = secp.getPublicKey(Buffer.from(privateKeyHex, "hex"), false);
  return `0x${Buffer.from(keccak_256(publicKey.slice(1)).slice(-20)).toString("hex")}`;
}

function encryptEvmKeyV2(privateKeyHex, secret) {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(secret, salt, 32), iv);
  const enc = Buffer.concat([cipher.update(`0x${privateKeyHex}`, "utf8"), cipher.final()]);
  return [salt.toString("hex"), iv.toString("hex"), cipher.getAuthTag().toString("hex"),
    enc.toString("hex")].join(":");
}

function encryptEvmKeyV1(privateKeyHex, secret) {
  const iv = randomBytes(16);
  const key = scryptSync(secret, "orahdex-deposit-addr-salt-v1", 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(`0x${privateKeyHex}`, "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), enc.toString("hex")].join(":");
}

const DEPOSIT_ADDRESS = evmAddressFromKey(KEY_THREE);

function baseState() {
  return {
    bsvWallets: [
      { evm_address: OWNER_ONE, bsv_address: BSV_ONE, encrypted_key: encryptBsvWalletKey(KEY_ONE, BSV_SECRET) },
      // Duplicate BSV address, phantom marker: quarantinable, survivor verified.
      { evm_address: OWNER_TWO, bsv_address: BSV_ONE, encrypted_key: "phantom-native" },
      { evm_address: OWNER_THREE, bsv_address: BSV_TWO, encrypted_key: encryptBsvWalletKey(KEY_TWO, BSV_SECRET) },
    ],
    evmDeposits: [
      { user_wallet: OWNER_THREE, deposit_address: DEPOSIT_ADDRESS, encrypted_key: encryptEvmKeyV2(KEY_THREE, EVM_SECRET) },
      // Case-variant duplicate deposit address with an unverifiable key.
      { user_wallet: OWNER_FOUR, deposit_address: DEPOSIT_ADDRESS.toUpperCase().replace("0X", "0x"), encrypted_key: "garbage" },
    ],
    balances: [
      { id: "1", wallet_address: OWNER_ONE, asset_symbol: "USDT", available: "1.5", locked: "0.25", seeded: "1" },
      { id: "2", wallet_address: "0xAa00000000000000000000000000000000000001", asset_symbol: "USDT", available: "2.25", locked: "0", seeded: "0.5" },
      { id: "3", wallet_address: OWNER_TWO, asset_symbol: "BSV", available: "0.1", locked: "0", seeded: "0" },
    ],
    credited: [],
    pending: [],
    evmVerified: [],
    quarantine: [],
  };
}

/** In-memory SQL double: pattern-matches the operator scripts' queries and
 *  snapshots state on BEGIN so ROLLBACK restores it, like Postgres. */
function fakePool(state, { identity = {}, balanceHasSeeded = true, optionalPresent = true } = {}) {
  const queries = [];
  const writes = [];
  let snapshot = null;
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const rows = (list) => ({ rows: clone(list), rowCount: list.length });

  function matchRow(table, params) {
    if (table === "internal_bsv_wallets") {
      return state.bsvWallets.findIndex(
        (r) => r.evm_address === params[0] && r.bsv_address === params[1],
      );
    }
    if (table === "evm_deposit_addresses") {
      return state.evmDeposits.findIndex(
        (r) => r.user_wallet === params[0] && r.deposit_address === params[1],
      );
    }
    return state.balances.findIndex(
      (r) => r.id === params[0] && r.wallet_address === params[1] && r.asset_symbol === params[2],
    );
  }
  function tableRows(table) {
    if (table === "internal_bsv_wallets") return state.bsvWallets;
    if (table === "evm_deposit_addresses") return state.evmDeposits;
    return state.balances;
  }

  return {
    queries,
    writes,
    async connect() {
      return {
        async query(sql, params = []) {
          const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
          queries.push(q);
          if (q.startsWith("begin")) { snapshot = clone(state); return rows([]); }
          if (q === "commit") { snapshot = null; return rows([]); }
          if (q === "rollback") {
            if (snapshot) Object.assign(state, snapshot);
            snapshot = null;
            return rows([]);
          }
          if (q.startsWith("lock table") || q.includes("set_config")) return rows([]);
          if (q.includes("current_database()")) {
            return rows([{
              database_name: IDENTITY.databaseName,
              schema_name: IDENTITY.schemaName,
              server_address: IDENTITY.serverAddress,
              server_port: IDENTITY.serverPort,
              database_user: IDENTITY.databaseUser,
              snapshot_at: "2026-12-20T00:00:00Z",
              ...identity,
            }]);
          }
          if (q.includes("information_schema.columns")) {
            return rows(balanceHasSeeded ? [{ column_name: "seeded" }] : []);
          }
          if (q.includes("to_regclass")) {
            const present = optionalPresent ? "present" : null;
            if (q.includes("evm_verified")) {
              return rows([{ evm_deposit_addresses: present, credited: present, pending: present, evm_verified: present }]);
            }
            return rows([{ pending: present }]);
          }
          if (q.startsWith("create table if not exists operator_quarantined_rows")) {
            writes.push(q);
            return rows([]);
          }
          if (q.startsWith("insert into operator_quarantined_rows")) {
            writes.push(q);
            const table = q.match(/from (\w+) t where/)[1];
            const [sourceTable, sourceKey, reason, ...matchParams] = params;
            const index = matchRow(table, matchParams);
            if (index < 0) return rows([]);
            if (state.quarantine.some(
              (r) => r.source_table === sourceTable && r.source_key === sourceKey,
            )) throw new Error("duplicate quarantine key");
            state.quarantine.push({
              source_table: sourceTable, source_key: sourceKey, reason,
              row_snapshot: clone(tableRows(table)[index]),
            });
            return rows([{ id: state.quarantine.length }]);
          }
          if (q.startsWith("delete from ")) {
            writes.push(q);
            const table = q.match(/delete from (\w+)/)[1];
            const index = matchRow(table, params);
            if (index < 0) return { rows: [], rowCount: 0 };
            tableRows(table).splice(index, 1);
            return { rows: [], rowCount: 1 };
          }
          if (q.startsWith("update user_balances")) {
            writes.push(q);
            const row = state.balances.find((r) => r.id === params[0]);
            if (!row) return { rows: [], rowCount: 0 };
            row.wallet_address = params[1];
            row.available = params[2];
            row.locked = params[3];
            if (params.length > 4) row.seeded = params[4];
            return { rows: [], rowCount: 1 };
          }
          if (q.includes("as bsv_groups")) {
            const groups = (list, keyOf) => {
              const seen = new Map();
              for (const row of list) {
                const key = keyOf(row);
                if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
              }
              return [...seen.values()].filter((n) => n > 1).length;
            };
            return rows([{
              bsv_groups: groups(state.bsvWallets, (r) => r.bsv_address),
              evm_groups: groups(state.evmDeposits, (r) => r.deposit_address?.toLowerCase()),
              balance_groups: groups(state.balances, (r) => `${r.wallet_address.toLowerCase()}\0${r.asset_symbol}`),
            }]);
          }
          if (q.includes("count(*)::text as c from internal_bsv_wallets")) {
            return rows([{ c: String(state.bsvWallets.length) }]);
          }
          if (q.includes("from internal_bsv_wallets where bsv_address")) {
            return rows(state.bsvWallets.filter((r) => r.bsv_address === params[0]));
          }
          if (q.includes("from internal_bsv_wallets where lower(evm_address)")) {
            return rows(state.bsvWallets.filter((r) => r.evm_address.toLowerCase() === params[0]));
          }
          if (q.includes("from internal_bsv_wallets")) return rows(state.bsvWallets);
          if (q.includes("from evm_deposit_addresses")) return rows(state.evmDeposits);
          if (q.includes("from user_balances")) return rows(state.balances);
          if (q.includes("from bsv_deposits_credited where")) {
            return rows(state.credited.filter((r) => r.bsv_address === params[0]));
          }
          if (q.includes("from bsv_deposits_credited")) return rows(state.credited);
          if (q.includes("from bsv_pending_deposits where")) {
            return rows(state.pending.filter((r) => r.bsv_address === params[0]));
          }
          if (q.includes("from bsv_pending_deposits")) return rows(state.pending);
          if (q.includes("from evm_deposits_verified")) return rows(state.evmVerified);
          if (q.startsWith("insert into bsv_deposits_credited")) {
            writes.push(q);
            if (state.credited.some((r) => r.bsv_address === params[0])) return rows([]);
            state.credited.push({
              bsv_address: params[0], user_wallet: params[1], total_satoshis: params[2],
            });
            return rows([{ bsv_address: params[0] }]);
          }
          throw new Error(`unexpected query: ${q}`);
        },
        release() {},
      };
    },
  };
}

const quarantineArgs = (pool, confirmed, overrides = {}) => ({
  pool,
  confirmed,
  expectedIdentity: IDENTITY,
  minimumWalletRows: 2,
  // R17-7: confirmed runs require the exact dry-run group count
  // (baseState has 3 duplicate groups).
  expectedGroups: confirmed ? 3 : null,
  bsvSecret: BSV_SECRET,
  evmSecret: EVM_SECRET,
  ...overrides,
});

test("decimal parse/format is exact and rejects malformed amounts", () => {
  assert.equal(parseScaledDecimal("1.5"), 1500000000000000000n);
  assert.equal(parseScaledDecimal("-0.000000000000000001"), -1n);
  assert.equal(parseScaledDecimal("1.1234567890123456789"), null);
  assert.equal(parseScaledDecimal("abc"), null);
  assert.equal(formatScaledDecimal(3750000000000000000n), "3.75");
  assert.equal(formatScaledDecimal(0n), "0");
});

test("EVM deposit key verification accepts v1 and v2, rejects wrong secret/address", () => {
  assert.equal(verifyEvmDepositKey(encryptEvmKeyV2(KEY_THREE, EVM_SECRET), DEPOSIT_ADDRESS, EVM_SECRET), true);
  assert.equal(verifyEvmDepositKey(encryptEvmKeyV1(KEY_THREE, EVM_SECRET), DEPOSIT_ADDRESS, EVM_SECRET), true);
  assert.equal(verifyEvmDepositKey(encryptEvmKeyV2(KEY_THREE, EVM_SECRET), DEPOSIT_ADDRESS, "wrong"), false);
  assert.equal(verifyEvmDepositKey(encryptEvmKeyV2(KEY_THREE, EVM_SECRET), OWNER_ONE, EVM_SECRET), false);
  assert.equal(verifyEvmDepositKey("phantom-native", DEPOSIT_ADDRESS, EVM_SECRET), false);
  assert.equal(verifyEvmDepositKey("", DEPOSIT_ADDRESS, EVM_SECRET), false);
});

test("planner marks provable groups actionable and summary leaks nothing", () => {
  const state = baseState();
  const plan = planQuarantine({
    bsvWallets: state.bsvWallets,
    evmDepositAddresses: state.evmDeposits,
    balanceRows: state.balances,
    bsvSecret: BSV_SECRET,
    evmSecret: EVM_SECRET,
    balanceHasSeeded: true,
  });
  const summary = summarizeQuarantinePlan(plan);
  assert.equal(summary.totalGroups, 3);
  assert.equal(summary.actionableGroups, 3);
  assert.equal(summary.blockedGroups, 0);
  assert.equal(summary.rowsToQuarantine, 3);
  const text = JSON.stringify(summary);
  for (const forbidden of [BSV_SECRET, EVM_SECRET, BSV_ONE, DEPOSIT_ADDRESS, OWNER_ONE, "encrypted_key", "phantom"]) {
    assert.ok(!text.includes(forbidden), forbidden);
  }
  const balanceGroup = plan.groups.find((g) => g.category === "caseVariantBalance");
  assert.deepEqual(balanceGroup.merge, {
    canonicalWallet: OWNER_ONE, available: "3.75", locked: "0.25", seeded: "1.5",
  });
});

test("planner blocks ambiguous groups with reason codes", () => {
  const state = baseState();
  // Both BSV rows verify for the same address under different owners.
  state.bsvWallets[1] = {
    evm_address: OWNER_TWO, bsv_address: BSV_ONE,
    encrypted_key: encryptBsvWalletKey(KEY_ONE, BSV_SECRET),
  };
  state.balances.push(
    { id: "4", wallet_address: "BOT_LIQUIDITY_ENGINE", asset_symbol: "USDT", available: "5", locked: "0", seeded: "5" },
    { id: "5", wallet_address: "bot_liquidity_engine", asset_symbol: "USDT", available: "5", locked: "0", seeded: "5" },
    { id: "6", wallet_address: OWNER_FOUR, asset_symbol: "ETH", available: "-1", locked: "0", seeded: "0" },
    { id: "7", wallet_address: "0xDd00000000000000000000000000000000000004", asset_symbol: "ETH", available: "2", locked: "0", seeded: "0" },
  );
  const plan = planQuarantine({
    bsvWallets: state.bsvWallets,
    evmDepositAddresses: state.evmDeposits,
    balanceRows: state.balances,
    creditedBaselines: [{ bsv_address: BSV_ONE, user_wallet: OWNER_FOUR }],
    bsvSecret: BSV_SECRET,
    evmSecret: "",
    balanceHasSeeded: true,
  });
  const summary = summarizeQuarantinePlan(plan);
  assert.equal(summary.reasons["multiple-verified-survivors"], 1);
  assert.equal(summary.reasons["evm-secret-required"], 1);
  assert.equal(summary.reasons["reserved-identity"], 1);
  assert.equal(summary.reasons["negative-amount"], 1);
  assert.equal(summary.actionableGroups, 1); // only the clean USDT merge
});

test("quarantine dry-run is read-only, writes nothing, exit 2", async () => {
  const state = baseState();
  const pool = fakePool(state);
  const report = await quarantineDuplicateRows(quarantineArgs(pool, false));
  assert.equal(report.status, "duplicates_found");
  assert.equal(report.dryRun, true);
  assert.equal(quarantineExitCode(report), 2);
  assert.equal(pool.writes.length, 0);
  assert.ok(pool.queries.some((q) => q.includes("read only")));
  assert.equal(state.bsvWallets.length, 3);
  assert.ok(!JSON.stringify(report).includes(BSV_SECRET));
});

test("confirmed quarantine archives verbatim, merges balances, idempotent re-run", async () => {
  const state = baseState();
  const pool = fakePool(state);
  const report = await quarantineDuplicateRows(quarantineArgs(pool, true));
  assert.equal(report.status, "quarantined");
  assert.equal(report.quarantinedRows, 3);
  assert.equal(quarantineExitCode(report), 0);
  assert.equal(state.bsvWallets.length, 2);
  assert.equal(state.evmDeposits.length, 1);
  assert.equal(state.balances.length, 2);
  const merged = state.balances.find((r) => r.asset_symbol === "USDT");
  assert.equal(merged.wallet_address, OWNER_ONE);
  assert.equal(merged.available, "3.75");
  assert.equal(merged.locked, "0.25");
  assert.equal(merged.seeded, "1.5");
  // Archived rows preserved verbatim, including encrypted_key as stored.
  assert.equal(state.quarantine.length, 3);
  const archivedBsv = state.quarantine.find((r) => r.source_table === "internal_bsv_wallets");
  assert.equal(archivedBsv.row_snapshot.encrypted_key, "phantom-native");
  assert.equal(archivedBsv.reason, "duplicate-bsv-address");

  const again = await quarantineDuplicateRows(
    quarantineArgs(pool, true, { expectedGroups: 0 }),
  );
  assert.equal(again.status, "clean");
  assert.equal(again.quarantinedRows, 0);
  assert.equal(state.quarantine.length, 3);
  const dryAgain = await quarantineDuplicateRows(quarantineArgs(pool, false));
  assert.equal(dryAgain.status, "clean");
  assert.equal(quarantineExitCode(dryAgain), 0);
});

test("confirmed quarantine with any blocked group writes nothing at all", async () => {
  const state = baseState();
  state.bsvWallets[1] = {
    evm_address: OWNER_TWO, bsv_address: BSV_ONE,
    encrypted_key: encryptBsvWalletKey(KEY_ONE, BSV_SECRET),
  };
  const before = JSON.parse(JSON.stringify(state));
  const pool = fakePool(state);
  const report = await quarantineDuplicateRows(quarantineArgs(pool, true));
  assert.equal(report.status, "blocked");
  assert.equal(quarantineExitCode(report), 2);
  assert.equal(pool.writes.length, 0);
  assert.deepEqual(state, before);
});

test("quarantine identity mismatch and floor failure exit 3, no writes", async () => {
  const state = baseState();
  const wrongDb = fakePool(state, { identity: { database_name: "dev-db" } });
  const mismatch = await quarantineDuplicateRows(quarantineArgs(wrongDb, true));
  assert.equal(mismatch.status, "database_identity_mismatch");
  assert.equal(quarantineExitCode(mismatch), 3);
  assert.equal(wrongDb.writes.length, 0);

  const pool = fakePool(state);
  const floorFail = await quarantineDuplicateRows({
    ...quarantineArgs(pool, false), minimumWalletRows: 99,
  });
  assert.equal(floorFail.status, "wallet_row_sanity_floor_failed");
  assert.equal(quarantineExitCode(floorFail), 3);
  assert.equal(pool.writes.length, 0);
  await assert.rejects(
    quarantineDuplicateRows({ ...quarantineArgs(pool, false), minimumWalletRows: 0 }),
    /minimum-wallet-rows/,
  );
});

const seedArgs = (pool, confirmed, overrides = {}) => ({
  pool,
  confirmed,
  expectedIdentity: IDENTITY,
  minimumWalletRows: 2,
  currentSecret: BSV_SECRET,
  bsvAddress: BSV_TWO,
  userWallet: OWNER_THREE,
  baselineSatoshis: "123456",
  ...overrides,
});

test("BSV seed argument validation", () => {
  assert.equal(isValidBsvAddress(BSV_ONE), true);
  assert.equal(isValidBsvAddress(`${BSV_ONE.slice(0, -1)}1`), false);
  assert.equal(isValidBsvAddress("not-an-address"), false);
  const ok = validateSeedArguments({
    bsvAddress: BSV_TWO, userWallet: OWNER_THREE.toUpperCase().replace("0X", "0x"),
    baselineSatoshis: "0",
  });
  assert.equal(ok.userWallet, OWNER_THREE);
  for (const bad of [
    { bsvAddress: "1InvalidChecksumAddress111111" },
    { userWallet: "0x123" },
    { baselineSatoshis: "-1" },
    { baselineSatoshis: "1.5" },
    { baselineSatoshis: "2100000000000001" },
    { baselineSatoshis: "" },
  ]) {
    assert.throws(() => validateSeedArguments({
      bsvAddress: BSV_TWO, userWallet: OWNER_THREE, baselineSatoshis: "1", ...bad,
    }));
  }
});

test("BSV seed dry-run writes nothing; confirmed seeds; re-run idempotent", async () => {
  const state = baseState();
  state.bsvWallets = state.bsvWallets.filter((r) => r.encrypted_key !== "phantom-native");
  const pool = fakePool(state);
  const dry = await seedBsvDepositBaseline(seedArgs(pool, false));
  assert.equal(dry.status, "would_seed");
  assert.equal(seedExitCode(dry), 0);
  assert.equal(pool.writes.length, 0);
  assert.ok(pool.queries.some((q) => q.includes("read only")));
  assert.equal(state.credited.length, 0);

  const seeded = await seedBsvDepositBaseline(seedArgs(pool, true));
  assert.equal(seeded.status, "seeded");
  assert.deepEqual(state.credited, [{
    bsv_address: BSV_TWO, user_wallet: OWNER_THREE, total_satoshis: "123456",
  }]);
  assert.ok(!JSON.stringify(seeded).includes(BSV_SECRET));

  const again = await seedBsvDepositBaseline(seedArgs(pool, true));
  assert.equal(again.status, "already_seeded");
  assert.equal(again.alreadySeeded, true);
  assert.equal(state.credited.length, 1);
});

test("BSV seed refuses conflicting baseline, pending, duplicates, unverified", async () => {
  const clean = () => {
    const state = baseState();
    state.bsvWallets = state.bsvWallets.filter((r) => r.encrypted_key !== "phantom-native");
    return state;
  };
  let state = clean();
  state.credited.push({ bsv_address: BSV_TWO, user_wallet: OWNER_THREE, total_satoshis: "999" });
  let report = await seedBsvDepositBaseline(seedArgs(fakePool(state), true));
  assert.equal(report.status, "refused");
  assert.equal(report.reason, "different-baseline-exists");
  assert.equal(seedExitCode(report), 2);
  assert.equal(state.credited[0].total_satoshis, "999"); // never overwritten

  state = clean();
  state.pending.push({ bsv_address: BSV_TWO, user_wallet: OWNER_THREE, status: "mempool" });
  report = await seedBsvDepositBaseline(seedArgs(fakePool(state), true));
  assert.equal(report.reason, "pending-deposits-present");
  assert.equal(state.credited.length, 0);

  state = clean();
  state.bsvWallets.push({ evm_address: OWNER_FOUR, bsv_address: BSV_TWO, encrypted_key: "phantom-native" });
  report = await seedBsvDepositBaseline(seedArgs(fakePool(state), true));
  assert.equal(report.reason, "wallet-row-not-unique");

  state = clean();
  report = await seedBsvDepositBaseline(seedArgs(fakePool(state), true, { userWallet: OWNER_ONE }));
  assert.equal(report.reason, "wallet-owner-mismatch");

  state = clean();
  report = await seedBsvDepositBaseline(seedArgs(fakePool(state), true, { currentSecret: "wrong-secret" }));
  assert.equal(report.reason, "wallet-key-unverified");
  assert.equal(state.credited.length, 0);
});

test("BSV seed identity mismatch and floor failure exit 3", async () => {
  const state = baseState();
  const mismatch = await seedBsvDepositBaseline(
    seedArgs(fakePool(state, { identity: { database_user: "someone-else" } }), true),
  );
  assert.equal(mismatch.status, "database_identity_mismatch");
  assert.equal(seedExitCode(mismatch), 3);
  const floorFail = await seedBsvDepositBaseline(
    seedArgs(fakePool(state), false, { minimumWalletRows: 99 }),
  );
  assert.equal(floorFail.status, "wallet_row_sanity_floor_failed");
  assert.equal(seedExitCode(floorFail), 3);
  assert.equal(state.credited.length, 0);
});

test("BSV seed explicit zero floor reaches per-address refusal on empty table", async () => {
  const state = baseState();
  state.bsvWallets = [];
  const pool = fakePool(state);
  const report = await seedBsvDepositBaseline(
    seedArgs(pool, false, { minimumWalletRows: 0 }),
  );
  assert.equal(report.status, "refused");
  assert.equal(report.reason, "wallet-row-not-unique");
  assert.equal(report.walletRowFloorPassed, true);
  assert.equal(report.walletRows, 0);
  assert.equal(seedExitCode(report), 2);
  assert.equal(pool.writes.length, 0);
  assert.equal(state.credited.length, 0);
  for (const bad of [undefined, -1, 1.5, "0"]) {
    await assert.rejects(
      seedBsvDepositBaseline(seedArgs(fakePool(state), false, { minimumWalletRows: bad })),
      /minimum-wallet-rows/,
    );
  }
});

test("minimum-wallet-rows CLI parsing requires explicit canonical value", () => {
  assert.equal(parseMinimumWalletRowsArgument(["--minimum-wallet-rows", "0"]), 0);
  assert.equal(parseMinimumWalletRowsArgument(["--minimum-wallet-rows=3"]), 3);
  for (const argv of [[], ["--minimum-wallet-rows"], ["--minimum-wallet-rows", ""],
    ["--minimum-wallet-rows", "00"], ["--minimum-wallet-rows", "-1"],
    ["--minimum-wallet-rows", "1.5"], ["--minimum-wallet-rows= 0"]]) {
    assert.throws(() => parseMinimumWalletRowsArgument(argv), /minimum-wallet-rows/);
  }
});

test("quarantine dry-run works when EVM deposit tables are missing", async () => {
  const state = baseState();
  state.bsvWallets = [state.bsvWallets[0], state.bsvWallets[2]];
  state.balances = [state.balances[2]];
  const pool = fakePool(state, { optionalPresent: false });
  const dry = await quarantineDuplicateRows(quarantineArgs(pool, false));
  assert.equal(dry.status, "clean");
  assert.equal(dry.optionalTablesPresent.evm_deposit_addresses, false);
  assert.equal(dry.optionalTablesPresent.evm_deposits_verified, false);
  assert.equal(dry.tableRows.evmDepositAddresses, 0);
  assert.ok(!pool.queries.some((q) => q.includes("from evm_deposit_addresses")));
  // R17-6: absent tables are reported per table and a confirmed run
  // refuses without explicit acknowledgement.
  assert.equal(dry.tableAbsent.evm_deposit_addresses, true);
  assert.equal(dry.tableAbsent.bsv_deposits_credited, true);
  const unacknowledged = await quarantineDuplicateRows(
    quarantineArgs(pool, true, { expectedGroups: 0 }),
  );
  assert.equal(unacknowledged.status, "absent_tables_not_acknowledged");
  assert.equal(quarantineExitCode(unacknowledged), 2);
  const confirmed = await quarantineDuplicateRows(quarantineArgs(pool, true, {
    expectedGroups: 0,
    acknowledgeAbsentTables: true,
  }));
  assert.equal(confirmed.status, "clean");
  assert.ok(!pool.queries.some((q) => q.startsWith("lock table") && q.includes("evm_deposit_addresses")));
});
