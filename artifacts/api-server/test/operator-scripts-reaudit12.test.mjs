import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, createECDH, randomBytes, scryptSync } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  PLATFORM_SECRET_ALLOWLIST,
  classifyPlatformSecretRow,
  encryptPlatformSecretValue,
  sweepPlatformSecrets,
  tryDecryptPlatformSecretValue,
} from "../scripts/reencrypt-platform-secrets.mjs";
import {
  seedEvmDepositBaseline,
  validateSeedArguments,
} from "../scripts/seed-evm-deposit-baseline.mjs";

const CURRENT = "current-secret-material-at-least-32-bytes";
const NEXT = "staged-secret-material-at-least-32-bytes!";

test("platform secret sweep classifies rows without exposing values", () => {
  const currentEnvelope = encryptPlatformSecretValue("smtp_pass", "hunter2", CURRENT);
  const stagedEnvelope = encryptPlatformSecretValue("smtp_pass", "hunter2", NEXT);
  assert.equal(classifyPlatformSecretRow("smtp_pass", "", CURRENT, NEXT), "empty");
  assert.equal(classifyPlatformSecretRow("smtp_pass", "plain", CURRENT, NEXT), "legacy-plaintext");
  assert.equal(classifyPlatformSecretRow("smtp_pass", currentEnvelope, CURRENT, NEXT), "current-envelope");
  assert.equal(classifyPlatformSecretRow("smtp_pass", stagedEnvelope, CURRENT, NEXT), "staged-key-envelope");
  assert.equal(
    classifyPlatformSecretRow("smtp_pass", "ora2:0123456789abcdef:AAAA:AAAA:AAAA", CURRENT, NEXT),
    "undecryptable",
  );
  // Purpose binding: an envelope for one key must not decrypt as another.
  assert.equal(tryDecryptPlatformSecretValue("other_key", currentEnvelope, CURRENT), null);
  assert.equal(tryDecryptPlatformSecretValue("smtp_pass", currentEnvelope, CURRENT), "hunter2");
  assert.ok(PLATFORM_SECRET_ALLOWLIST.includes("api_config::webhookSecret"));
  assert.ok(!PLATFORM_SECRET_ALLOWLIST.includes("reown_project_id"));
});

function fakePool(rows) {
  const state = new Map(rows.map((r) => [r.key, r.value]));
  const writes = [];
  return {
    state,
    writes,
    async connect() {
      return {
        async query(sql, params = []) {
          const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
          if (q === "begin" || q === "begin read only" || q === "commit" || q === "rollback") {
            return { rows: [], rowCount: 0 };
          }
          if (q.startsWith("select to_regclass")) {
            return { rows: [{ reg: "platform_settings" }], rowCount: 1 };
          }
          if (q.startsWith("select key, value from platform_settings")) {
            return {
              rows: [...state.entries()].map(([key, value]) => ({ key, value })),
              rowCount: state.size,
            };
          }
          if (q.startsWith("update platform_settings")) {
            const [value, key, old] = params;
            if (state.get(key) !== old) return { rows: [], rowCount: 0 };
            state.set(key, value);
            writes.push(key);
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`unexpected query ${q}`);
        },
        release() {},
      };
    },
  };
}

test("sweep dry-run writes nothing; confirmed sweep refuses without DB identity", async () => {
  const pool = fakePool([
    { key: "smtp_pass", value: "plain-password" },
    { key: "transak_api_secret", value: encryptPlatformSecretValue("transak_api_secret", "s3cret", NEXT) },
    { key: "coingecko_api_key", value: encryptPlatformSecretValue("coingecko_api_key", "cg", CURRENT) },
  ]);
  const dry = await sweepPlatformSecrets({
    pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: false,
    allowlist: ["smtp_pass", "transak_api_secret", "coingecko_api_key", "absent_key"],
  });
  assert.equal(dry.dryRun, true);
  assert.equal(pool.writes.length, 0);
  assert.equal(pool.state.get("smtp_pass"), "plain-password");

  // Confirmed path needs DB identity; exercise migration logic through the
  // same code with a stubbed identity check by using dryRun=false only when
  // identity matches — here we assert it refuses without identity.
  await assert.rejects(
    sweepPlatformSecrets({
      pool, currentSecret: CURRENT, nextSecret: NEXT, confirmed: true,
      allowlist: ["smtp_pass"],
    }),
    /expected/i,
  );
  assert.equal(pool.writes.length, 0);
});

test("platform secret rotation rejects identical current and previous keys", async () => {
  await assert.rejects(
    sweepPlatformSecrets({
      pool: fakePool([]),
      currentSecret: CURRENT,
      nextSecret: CURRENT,
      confirmed: false,
      allowlist: [],
    }),
    /must be different/i,
  );
});

test("seed baseline argument validation rejects malformed input", () => {
  const ok = validateSeedArguments({
    chainId: 1,
    address: "0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
    userWallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    asset: "ETH",
    baseline: "1.5",
  });
  assert.equal(ok.seededKey, "sweep-seeded:1:0xcccccccccccccccccccccccccccccccccccccccc:ETH");
  assert.notEqual(ok.seededKey, validateSeedArguments({ ...ok, asset: "USDC" }).seededKey);
  for (const bad of [
    { chainId: 0 }, { address: "nope" }, { userWallet: "0x123" },
    { asset: "eth" }, { baseline: "-1" }, { baseline: "1000000000000000000" }, { baseline: "1.1234567890123456789" },
  ]) {
    assert.throws(() => validateSeedArguments({
      chainId: 1,
      address: "0xcccccccccccccccccccccccccccccccccccccccc",
      userWallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      asset: "ETH",
      baseline: "0",
      ...bad,
    }));
  }
});

// Random offline-only key fixture: never a live wallet or production secret.
const fixtureSecret = "offline-fixture-only";
function walletFixture() {
  const ecdh = createECDH("secp256k1");
  ecdh.generateKeys();
  const address = "0x" + Buffer.from(keccak_256(ecdh.getPublicKey().subarray(1)).slice(-20)).toString("hex");
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(fixtureSecret, salt, 32), iv);
  const encrypted = Buffer.concat([cipher.update(ecdh.getPrivateKey().toString("hex").padStart(64, "0"), "utf8"), cipher.final()]);
  return { address, encrypted_key: [salt, iv, cipher.getAuthTag(), encrypted].map(v => v.toString("hex")).join(":") };
}
const wallet = walletFixture();
const owner = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const identity = { databaseName: "fixture", schemaName: "public", serverAddress: "127.0.0.1", serverPort: 5432, databaseUser: "fixture" };
const args = { expectedIdentity: identity, minimumWalletRows: 1, evmSecret: fixtureSecret, chainId: 1, address: wallet.address, userWallet: owner, asset: "ETH", baseline: "2" };
const legacy = `sweep-seeded:1:${wallet.address}`;
const scoped = `${legacy}:ETH`;
function baselinePool({ records = [], assignments = [{ user_wallet: owner, encrypted_key: wallet.encrypted_key }], identityMatches = true } = {}) {
  const queries = [], writes = [];
  return { queries, writes, records, async connect() { return {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
      queries.push(q);
      if (/^(begin|commit|rollback|lock table|select set_config)/.test(q)) return { rows: [] };
      if (q.startsWith("select current_database()")) return { rows: [{
        database_name: identityMatches ? "fixture" : "wrong", schema_name: "public",
        server_address: "127.0.0.1", server_port: 5432, database_user: "fixture",
      }] };
      if (q.startsWith("select count(*)")) return { rows: [{ c: String(assignments.length) }] };
      if (q.includes("from evm_deposit_addresses")) return { rows: assignments };
      if (q.includes("from evm_deposits_verified")) return { rows: records.filter(r => params.slice(1).includes(r.tx_hash)) };
      if (q.startsWith("insert into evm_deposits_verified")) {
        const [tx_hash, chain_id, user_wallet, asset, amount, deposit_address] = params;
        const row = { tx_hash, chain_id, user_wallet, asset, amount, deposit_address };
        records.push(row); writes.push(row); return { rows: [{ tx_hash }] };
      }
      throw new Error("unexpected query");
    }, release() {},
  }; } };
}
const record = (tx_hash, asset = "ETH", amount = "2") => ({ tx_hash, user_wallet: owner, asset, amount, deposit_address: wallet.address });

test("dry-run checks identity in a read-only transaction, verifies real fixture key, writes nothing", async () => {
  const pool = baselinePool();
  assert.deepEqual(await seedEvmDepositBaseline({ pool, ...args }), { dryRun: true, seeded: false, alreadySeeded: false, walletRows: 1, minimumWalletRows: 1, walletRowFloorPassed: true });
  assert.equal(pool.queries[0], "begin isolation level repeatable read read only");
  assert.equal(pool.queries.at(-1), "commit");
  assert.equal(pool.writes.length, 0);
});
test("both modes reject missing and mismatched database identity before any wallet query", async () => {
  for (const confirmed of [false, true]) {
    const pool = baselinePool({ identityMatches: false });
    await assert.rejects(seedEvmDepositBaseline({ pool, ...args, confirmed, expectedIdentity: undefined }), /expected/i);
    assert.equal(pool.queries.length, 0);
    await assert.rejects(seedEvmDepositBaseline({ pool, ...args, confirmed }), /database identity/);
    assert.equal(pool.queries.some(q => q.includes("from evm_deposit_addresses")), false);
    assert.equal(pool.writes.length, 0);
  }
});
test("both modes reject wrong key, wrong secret, missing secret, wrong owner and duplicate assignments", async () => {
  const other = walletFixture();
  for (const confirmed of [false, true]) {
    for (const [assignments, evmSecret, pattern] of [
      [[{ user_wallet: owner, encrypted_key: other.encrypted_key }], fixtureSecret, /stored key/],
      [[{ user_wallet: owner, encrypted_key: wallet.encrypted_key }], "wrong-fixture-secret", /stored key/],
      [[{ user_wallet: owner, encrypted_key: wallet.encrypted_key }], "", /required/],
      [[{ user_wallet: "0x" + "b".repeat(40), encrypted_key: wallet.encrypted_key }], fixtureSecret, /another wallet/],
      [[{ user_wallet: owner, encrypted_key: wallet.encrypted_key }, { user_wallet: owner, encrypted_key: wallet.encrypted_key }], fixtureSecret, /duplicated/],
    ]) {
      const pool = baselinePool({ assignments });
      await assert.rejects(seedEvmDepositBaseline({ pool, ...args, confirmed, evmSecret }), pattern);
      assert.equal(pool.writes.length, 0);
    }
  }
});
test("confirmed seed scopes new keys by asset and is exactly idempotent", async () => {
  const pool = baselinePool();
  const result = await seedEvmDepositBaseline({ pool, ...args, confirmed: true });
  assert.equal(result.seeded, true);
  assert.equal(pool.writes[0].tx_hash, scoped);
  assert.equal((await seedEvmDepositBaseline({ pool, ...args, confirmed: true, baseline: "2.000000000000000000" })).alreadySeeded, true);
  assert.equal((await seedEvmDepositBaseline({ pool, ...args, confirmed: true, asset: "USDC" })).seeded, true);
  assert.equal(pool.writes[1].tx_hash, `${legacy}:USDC`);
  assert.equal(pool.writes.length, 2);
});
test("one-wei mismatch is refused even for decimals indistinguishable as Number", async () => {
  const pool = baselinePool({ records: [record(scoped, "ETH", "9007199254740992.000000000000000001")] });
  await assert.rejects(seedEvmDepositBaseline({ pool, ...args, baseline: "9007199254740992.000000000000000002", confirmed: true }), /different seeded baseline/);
  assert.equal(pool.writes.length, 0);
});
test("legacy same-asset baseline is retained; other asset uses scoped key", async () => {
  const pool = baselinePool({ records: [record(legacy)] });
  assert.equal((await seedEvmDepositBaseline({ pool, ...args, confirmed: true })).alreadySeeded, true);
  assert.equal((await seedEvmDepositBaseline({ pool, ...args, asset: "USDC", confirmed: true })).seeded, true);
  assert.equal(pool.writes.length, 1);
  assert.equal(pool.writes[0].tx_hash, `${legacy}:USDC`);
});
test("conflicting legacy and scoped same-asset rows fail closed", async () => {
  const pool = baselinePool({ records: [record(legacy), record(scoped)] });
  await assert.rejects(seedEvmDepositBaseline({ pool, ...args, confirmed: true }), /both legacy and asset-scoped/);
  assert.equal(pool.writes.length, 0);
});
test("scoped record with inconsistent asset or address refuses", async () => {
  for (const row of [record(scoped, "USDC"), { ...record(scoped), deposit_address: "0x" + "d".repeat(40) }]) {
    const pool = baselinePool({ records: [row] });
    await assert.rejects(seedEvmDepositBaseline({ pool, ...args, confirmed: true }), /inconsistent/);
    assert.equal(pool.writes.length, 0);
  }
});

test("EVM seed explicit zero floor reaches assignment refusal; missing floor fails closed", async () => {
  const empty = baselinePool({ assignments: [] });
  await assert.rejects(
    seedEvmDepositBaseline({ pool: empty, ...args, minimumWalletRows: 0 }),
    /assignment is missing/,
  );
  assert.equal(empty.writes.length, 0);
  const floored = baselinePool({ assignments: [] });
  await assert.rejects(
    seedEvmDepositBaseline({ pool: floored, ...args, minimumWalletRows: 1 }),
    /sanity floor/,
  );
  assert.equal(floored.writes.length, 0);
  for (const bad of [undefined, -1, 1.5, "0"]) {
    const pool = baselinePool();
    await assert.rejects(
      seedEvmDepositBaseline({ pool, ...args, minimumWalletRows: bad }),
      /minimum-wallet-rows/,
    );
    assert.equal(pool.queries.length, 0);
    assert.equal(pool.writes.length, 0);
  }
});
