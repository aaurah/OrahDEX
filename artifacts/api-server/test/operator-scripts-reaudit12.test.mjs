import assert from "node:assert/strict";
import test from "node:test";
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

test("seed baseline argument validation rejects malformed input", () => {
  const ok = validateSeedArguments({
    chainId: 1,
    address: "0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
    userWallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    asset: "ETH",
    baseline: "1.5",
  });
  assert.equal(ok.seededKey, "sweep-seeded:1:0xcccccccccccccccccccccccccccccccccccccccc");
  for (const bad of [
    { chainId: 0 }, { address: "nope" }, { userWallet: "0x123" },
    { asset: "eth" }, { baseline: "-1" }, { baseline: "1.1234567890123456789" },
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

test("seed baseline dry-run validates assignment and writes nothing", async () => {
  const queries = [];
  const pool = {
    async connect() {
      return {
        async query(sql, params = []) {
          queries.push(sql);
          const q = sql.replace(/\s+/g, " ").trim().toLowerCase();
          if (q.includes("from evm_deposit_addresses")) {
            return { rows: [{ user_wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }], rowCount: 1 };
          }
          if (q.includes("from evm_deposits_verified")) return { rows: [], rowCount: 0 };
          throw new Error(`unexpected query ${q}`);
        },
        release() {},
      };
    },
  };
  const result = await seedEvmDepositBaseline({
    pool,
    confirmed: false,
    chainId: 1,
    address: "0xcccccccccccccccccccccccccccccccccccccccc",
    userWallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    asset: "ETH",
    baseline: "2",
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.seeded, false);
  assert.ok(!queries.some((q) => /insert/i.test(q)));

  const wrongOwner = {
    async connect() {
      return {
        async query() {
          return { rows: [{ user_wallet: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }], rowCount: 1 };
        },
        release() {},
      };
    },
  };
  await assert.rejects(
    seedEvmDepositBaseline({
      pool: wrongOwner, confirmed: false, chainId: 1,
      address: "0xcccccccccccccccccccccccccccccccccccccccc",
      userWallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      asset: "ETH", baseline: "2",
    }),
    /another wallet/,
  );
});
