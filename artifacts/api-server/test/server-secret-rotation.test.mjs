import assert from "node:assert/strict";
import test from "node:test";
import {
  createCipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { getPublicKey } from "@noble/secp256k1";
import { privateKeyToAccount } from "viem/accounts";
import {
  decryptServerSecret,
  encryptServerSecret,
  loadServerEncryptionKeys,
} from "../src/lib/serverSecretEncryption.ts";
import {
  SERVER_SECRET_ROTATION_ROLES,
  sweepServerSecretRole,
} from "../src/lib/serverSecretRotation.mjs";
import { runServerSecretRotationCli } from "../scripts/reencrypt-server-secret-role.mjs";

const PURPOSES = {
  "internal-evm-wallets": "internal-evm-wallet",
  "exchange-hot-wallet": "exchange-hot-wallet",
  "bsv-settlement-wallet": "bsv-settlement-wallet",
  "evm-htlc-secrets": "evm-htlc-secret",
};

const ROLE_ENV_KEYS = {
  "internal-evm-wallets": ["EVM_WALLET_ENCRYPTION_KEY", "EVM_WALLET_ENCRYPTION_KEY_NEXT"],
  "exchange-hot-wallet": ["EXCHANGE_HOT_WALLET_ENCRYPTION_KEY", "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY_NEXT"],
  "bsv-settlement-wallet": ["BSV_SETTLEMENT_ENCRYPTION_KEY", "BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT"],
  "evm-htlc-secrets": ["EVM_HTLC_SECRET_ENCRYPTION_KEY", "EVM_HTLC_SECRET_ENCRYPTION_KEY_NEXT"],
};

const SECRET_OLD = "old-secret-value-for-rotation-tests-012345";
const SECRET_NEW = "new-secret-value-for-rotation-tests-987654";

function roleEnv(role, additions = {}) {
  const [currentName, nextName] = ROLE_ENV_KEYS[role];
  return {
    [currentName]: SECRET_NEW,
    [nextName]: SECRET_OLD,
    EVM_WALLET_SECRET: "legacy-evm-wallet-secret-for-tests-01234",
    EVM_RELAYER_KEY: "legacy-htlc-relayer-secret-for-tests-01234",
    ...additions,
  };
}

function envelope(plaintext, purpose, secret) {
  const keys = loadServerEncryptionKeys("CURRENT", "NEXT", {
    CURRENT: secret,
  });
  return encryptServerSecret(plaintext, purpose, keys);
}

function legacyScryptEnvelope(plaintext, secret, salt) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(secret, salt, 32), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("hex")).join(":");
}

function legacyHtlcEnvelope(plaintext, sourceSecret) {
  const iv = randomBytes(12);
  const key = createHash("sha256").update(sourceSecret, "utf8").digest();
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("hex")).join(":");
}

function base58Encode(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = BigInt(`0x${bytes.toString("hex") || "0"}`);
  let result = "";
  while (number > 0n) {
    result = alphabet[Number(number % 58n)] + result;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    result = `1${result}`;
  }
  return result || "1";
}

function base58Check(payload) {
  const first = createHash("sha256").update(payload).digest();
  const checksum = createHash("sha256").update(first).digest().subarray(0, 4);
  return base58Encode(Buffer.concat([payload, checksum]));
}

function bsvWifAndAddress(privateKey = Buffer.alloc(32, 7)) {
  const publicKey = getPublicKey(privateKey, true);
  const sha = createHash("sha256").update(publicKey).digest();
  const hash160 = createHash("ripemd160").update(sha).digest();
  const address = base58Check(Buffer.concat([Buffer.from([0x00]), hash160]));
  const wif = base58Check(Buffer.concat([Buffer.from([0x80]), privateKey, Buffer.from([0x01])]));
  return { wif, address };
}

function makePool(state, { forceConflict = false } = {}) {
  let snapshot;
  const clone = (value) => structuredClone(value);
  const client = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();
      if (normalized.startsWith("begin")) {
        snapshot = clone(state);
        return { rows: [], rowCount: null };
      }
      if (normalized.startsWith("lock table")) {
        return { rows: [], rowCount: null };
      }
      if (normalized === "commit") {
        snapshot = undefined;
        return { rows: [], rowCount: null };
      }
      if (normalized === "rollback") {
        if (snapshot) {
          state.internalEvmWallets = snapshot.internalEvmWallets;
          state.platformSettings = snapshot.platformSettings;
          state.evmHtlcSessions = snapshot.evmHtlcSessions;
        }
        snapshot = undefined;
        return { rows: [], rowCount: null };
      }
      if (normalized.startsWith("select to_regclass")) {
        const absent = state.absentTables?.includes(params[0]);
        return { rows: [{ reg: absent ? null : params[0] }], rowCount: 1 };
      }
      if (normalized.startsWith("select evm_address, encrypted_key from internal_evm_wallets")) {
        return { rows: clone(state.internalEvmWallets), rowCount: state.internalEvmWallets.length };
      }
      if (normalized.startsWith("select id, secret, secret_hash from evm_htlc_sessions")) {
        return { rows: clone(state.evmHtlcSessions), rowCount: state.evmHtlcSessions.length };
      }
      if (normalized.startsWith("select key, value from platform_settings")) {
        const requested = params[0];
        return {
          rows: [...state.platformSettings.entries()]
            .filter(([key]) => requested.includes(key))
            .map(([key, value]) => ({ key, value })),
          rowCount: null,
        };
      }
      if (normalized.startsWith("update internal_evm_wallets set encrypted_key")) {
        if (forceConflict) return { rows: [], rowCount: 0 };
        const row = state.internalEvmWallets.find(
          (item) => item.evm_address === params[1] && item.encrypted_key === params[2],
        );
        if (!row) return { rows: [], rowCount: 0 };
        row.encrypted_key = params[0];
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("update evm_htlc_sessions set secret")) {
        if (forceConflict) return { rows: [], rowCount: 0 };
        const row = state.evmHtlcSessions.find(
          (item) => item.id === params[1] && item.secret === params[2] && item.secret_hash === params[3],
        );
        if (!row) return { rows: [], rowCount: 0 };
        row.secret = params[0];
        return { rows: [], rowCount: 1 };
      }
      if (normalized.startsWith("update platform_settings set value")) {
        if (forceConflict) return { rows: [], rowCount: 0 };
        const [nextValue, key, expected] = params;
        if (state.platformSettings.get(key) !== expected) return { rows: [], rowCount: 0 };
        state.platformSettings.set(key, nextValue);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected test query: ${sql}`);
    },
    release() {},
  };
  return {
    async connect() { return client; },
    async end() {},
  };
}

function identityOptions(matches = true, expectedTotal = 1) {
  return {
    expectedTotal,
    expectedIdentity: { test: true },
    requireExpectedIdentity(identity) { return identity; },
    async readDatabaseIdentity() { return { matches }; },
  };
}

test("rotation exposes only the four expected roles", () => {
  assert.deepEqual(SERVER_SECRET_ROTATION_ROLES.sort(), [
    "bsv-settlement-wallet",
    "evm-htlc-secrets",
    "exchange-hot-wallet",
    "internal-evm-wallets",
  ]);
});

test("internal EVM wallet dry-run identifies prior-key rows without mutation", async () => {
  const privateKey = `0x${"1".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const state = {
    internalEvmWallets: [{
      evm_address: address,
      encrypted_key: envelope(privateKey, PURPOSES["internal-evm-wallets"], SECRET_OLD),
    }],
    platformSettings: new Map(),
    evmHtlcSessions: [],
  };
  const before = structuredClone(state.internalEvmWallets);
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "internal-evm-wallets",
    env: roleEnv("internal-evm-wallets"),
  });
  assert.equal(report.dryRun, true);
  assert.equal(report.previous, 1);
  assert.equal(report.wouldMigrate, 1);
  assert.equal(report.migrated, 0);
  assert.deepEqual(state.internalEvmWallets, before);
});

test("confirmed internal EVM wallet sweep re-encrypts and verifies the address", async () => {
  const privateKey = `0x${"2".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const state = {
    internalEvmWallets: [{
      evm_address: address,
      encrypted_key: envelope(privateKey, PURPOSES["internal-evm-wallets"], SECRET_OLD),
    }],
    platformSettings: new Map(),
    evmHtlcSessions: [],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "internal-evm-wallets",
    env: roleEnv("internal-evm-wallets"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.committed, true);
  assert.equal(report.migrated, 1);
  assert.notEqual(state.internalEvmWallets[0].encrypted_key, envelope(privateKey, PURPOSES["internal-evm-wallets"], SECRET_OLD));
  assert.equal(
    decryptServerSecret(
      state.internalEvmWallets[0].encrypted_key,
      PURPOSES["internal-evm-wallets"],
      loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: SECRET_NEW }),
    ),
    privateKey,
  );
});

test("legacy internal EVM ciphertext is migrated only after address verification", async () => {
  const privateKey = `0x${"3".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const legacySecret = "legacy-evm-wallet-secret-for-tests-01234";
  const state = {
    internalEvmWallets: [{
      evm_address: address,
      encrypted_key: legacyScryptEnvelope(privateKey, legacySecret, "orahdex-evm-salt-v1"),
    }],
    platformSettings: new Map(),
    evmHtlcSessions: [],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "internal-evm-wallets",
    env: roleEnv("internal-evm-wallets", { EVM_WALLET_SECRET: legacySecret }),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.legacyCiphertext, 1);
  assert.equal(report.migrated, 1);
  assert.equal(report.identityMismatch, 0);
});

test("exchange hot wallet uses its address metadata and updates only ciphertext", async () => {
  const privateKey = `0x${"4".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map([
      ["exchange_hot_wallet_key", envelope(privateKey, PURPOSES["exchange-hot-wallet"], SECRET_OLD)],
      ["exchange_hot_wallet_address", address],
    ]),
    evmHtlcSessions: [],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "exchange-hot-wallet",
    env: roleEnv("exchange-hot-wallet"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.migrated, 1);
  assert.equal(state.platformSettings.get("exchange_hot_wallet_address"), address);
  assert.equal(
    decryptServerSecret(
      state.platformSettings.get("exchange_hot_wallet_key"),
      PURPOSES["exchange-hot-wallet"],
      loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: SECRET_NEW }),
    ),
    privateKey,
  );
});

test("legacy exchange hot-wallet ciphertext uses the separate hot-wallet purpose", async () => {
  const privateKey = `0x${"7".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const legacySecret = "legacy-evm-wallet-secret-for-tests-01234";
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map([
      [
        "exchange_hot_wallet_key",
        legacyScryptEnvelope(privateKey, legacySecret, "orahdex-hot-wallet-salt-v1"),
      ],
      ["exchange_hot_wallet_address", address],
    ]),
    evmHtlcSessions: [],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "exchange-hot-wallet",
    env: roleEnv("exchange-hot-wallet", { EVM_WALLET_SECRET: legacySecret }),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.legacyCiphertext, 1);
  assert.equal(report.migrated, 1);
});

test("BSV settlement legacy plaintext is enveloped under the new key", async () => {
  const { wif, address } = bsvWifAndAddress();
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map([
      ["bsv_settlement_wif", wif],
      ["bsv_settlement_address", address],
    ]),
    evmHtlcSessions: [],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "bsv-settlement-wallet",
    env: roleEnv("bsv-settlement-wallet"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.legacyPlaintext, 1);
  assert.equal(report.migrated, 1);
  assert.notEqual(state.platformSettings.get("bsv_settlement_wif"), wif);
  assert.equal(
    decryptServerSecret(
      state.platformSettings.get("bsv_settlement_wif"),
      PURPOSES["bsv-settlement-wallet"],
      loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: SECRET_NEW }),
    ),
    wif,
  );
});

test("BSV address mismatch aborts and rolls back the complete role", async () => {
  const { wif } = bsvWifAndAddress();
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map([
      ["bsv_settlement_wif", wif],
      ["bsv_settlement_address", "1IncorrectAddressMetadata"],
    ]),
    evmHtlcSessions: [],
  };
  const before = new Map(state.platformSettings);
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "bsv-settlement-wallet",
    env: roleEnv("bsv-settlement-wallet"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.identityMismatch, 1);
  assert.equal(report.committed, false);
  assert.equal(report.migrated, 0);
  assert.deepEqual(state.platformSettings, before);
});

test("HTLC re-encryption verifies the session secret hash and preserves metadata", async () => {
  const secret = "a".repeat(64);
  const secretHash = createHash("sha256").update(Buffer.from(secret, "hex")).digest("hex");
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map(),
    evmHtlcSessions: [{
      id: "session-test-only",
      secret: envelope(secret, PURPOSES["evm-htlc-secrets"], SECRET_OLD),
      secret_hash: `0x${secretHash}`,
      status: "PENDING_LOCKS",
    }],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "evm-htlc-secrets",
    env: roleEnv("evm-htlc-secrets"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.migrated, 1);
  assert.equal(state.evmHtlcSessions[0].status, "PENDING_LOCKS");
  assert.equal(
    decryptServerSecret(
      state.evmHtlcSessions[0].secret,
      PURPOSES["evm-htlc-secrets"],
      loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: SECRET_NEW }),
    ),
    secret,
  );
});

test("legacy HTLC ciphertext requires the matching SHA-256 secret hash", async () => {
  const secret = "b".repeat(64);
  const legacyKey = "legacy-htlc-relayer-secret-for-tests-01234";
  const secretHash = createHash("sha256").update(Buffer.from(secret, "hex")).digest("hex");
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map(),
    evmHtlcSessions: [{
      id: "session-legacy-test",
      secret: legacyHtlcEnvelope(secret, legacyKey),
      secret_hash: `0x${secretHash}`,
    }],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "evm-htlc-secrets",
    env: roleEnv("evm-htlc-secrets", { EVM_RELAYER_KEY: legacyKey }),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.legacyCiphertext, 1);
  assert.equal(report.migrated, 1);
});

test("an HTLC secret hash mismatch aborts the full role without changing ciphertext", async () => {
  const secret = "c".repeat(64);
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map(),
    evmHtlcSessions: [{
      id: "session-mismatch-test",
      secret: envelope(secret, PURPOSES["evm-htlc-secrets"], SECRET_OLD),
      secret_hash: `0x${"0".repeat(64)}`,
    }],
  };
  const before = structuredClone(state.evmHtlcSessions);
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "evm-htlc-secrets",
    env: roleEnv("evm-htlc-secrets"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.identityMismatch, 1);
  assert.equal(report.committed, false);
  assert.equal(report.migrated, 0);
  assert.deepEqual(state.evmHtlcSessions, before);
});

test("database identity mismatch prevents any writes", async () => {
  const privateKey = `0x${"5".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const state = {
    internalEvmWallets: [{
      evm_address: address,
      encrypted_key: envelope(privateKey, PURPOSES["internal-evm-wallets"], SECRET_OLD),
    }],
    platformSettings: new Map(),
    evmHtlcSessions: [],
  };
  const before = structuredClone(state.internalEvmWallets);
  await assert.rejects(
    sweepServerSecretRole({
      pool: makePool(state),
      role: "internal-evm-wallets",
      env: roleEnv("internal-evm-wallets"),
      confirmed: true,
      ...identityOptions(false),
    }),
    /database identity does not match/i,
  );
  assert.deepEqual(state.internalEvmWallets, before);
});

test("a compare-and-swap conflict rolls back all role updates", async () => {
  const privateKey = `0x${"6".padStart(64, "0")}`;
  const address = privateKeyToAccount(privateKey).address;
  const state = {
    internalEvmWallets: [{
      evm_address: address,
      encrypted_key: envelope(privateKey, PURPOSES["internal-evm-wallets"], SECRET_OLD),
    }],
    platformSettings: new Map(),
    evmHtlcSessions: [],
  };
  const before = structuredClone(state.internalEvmWallets);
  const report = await sweepServerSecretRole({
    pool: makePool(state, { forceConflict: true }),
    role: "internal-evm-wallets",
    env: roleEnv("internal-evm-wallets"),
    confirmed: true,
    ...identityOptions(),
  });
  assert.equal(report.conflicts, 1);
  assert.equal(report.committed, false);
  assert.equal(report.migrated, 0);
  assert.deepEqual(state.internalEvmWallets, before);
});

test("rotation requires distinct current and previous keys", async () => {
  const role = "internal-evm-wallets";
  const [currentName, nextName] = ROLE_ENV_KEYS[role];
  await assert.rejects(
    sweepServerSecretRole({
      pool: makePool({ internalEvmWallets: [], platformSettings: new Map(), evmHtlcSessions: [] }),
      role,
      env: { [currentName]: SECRET_NEW, [nextName]: SECRET_NEW },
    }),
    /must be different/i,
  );
});

test("CLI defaults to dry-run and logs counts without secret material", async () => {
  const { wif, address } = bsvWifAndAddress();
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map([
      ["bsv_settlement_wif", wif],
      ["bsv_settlement_address", address],
    ]),
    evmHtlcSessions: [],
  };
  const output = [];
  const originalLog = console.log;
  console.log = (...parts) => output.push(parts.join(" "));
  try {
    await runServerSecretRotationCli({
      argv: ["--role", "bsv-settlement-wallet"],
      env: {
        ...roleEnv("bsv-settlement-wallet"),
        DATABASE_URL: "postgres://test.invalid/db",
      },
      createPool: () => makePool(state),
    });
  } finally {
    console.log = originalLog;
  }
  assert.match(output.join("\n"), /dryRun=true/);
  assert.match(output.join("\n"), /wouldMigrate=1/);
  assert.doesNotMatch(output.join("\n"), new RegExp(wif));
  assert.doesNotMatch(output.join("\n"), new RegExp(address));
  assert.doesNotMatch(output.join("\n"), new RegExp(SECRET_NEW));
  assert.doesNotMatch(output.join("\n"), new RegExp(SECRET_OLD));
  assert.equal(state.platformSettings.get("bsv_settlement_wif"), wif);
});

test("confirmed sweep refuses without exact expected total and rolls back on mismatch", async () => {
  const { wif, address } = bsvWifAndAddress();
  const makeState = () => ({
    internalEvmWallets: [],
    platformSettings: new Map([
      ["bsv_settlement_wif", wif],
      ["bsv_settlement_address", address],
    ]),
    evmHtlcSessions: [],
  });
  await assert.rejects(
    sweepServerSecretRole({
      pool: makePool(makeState()),
      role: "bsv-settlement-wallet",
      env: roleEnv("bsv-settlement-wallet"),
      confirmed: true,
      expectedIdentity: { test: true },
      requireExpectedIdentity: (identity) => identity,
      readDatabaseIdentity: async () => ({ matches: true }),
    }),
    /expected-total/i,
  );
  const state = makeState();
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "bsv-settlement-wallet",
    env: roleEnv("bsv-settlement-wallet"),
    confirmed: true,
    ...identityOptions(true, 2),
  });
  assert.equal(report.expectedTotalMismatch, 1);
  assert.equal(report.committed, false);
  assert.equal(state.platformSettings.get("bsv_settlement_wif"), wif);
});

test("absent runtime table reports tableAbsent instead of crashing", async () => {
  const state = {
    internalEvmWallets: [],
    platformSettings: new Map(),
    evmHtlcSessions: [],
    absentTables: ["internal_evm_wallets"],
  };
  const report = await sweepServerSecretRole({
    pool: makePool(state),
    role: "internal-evm-wallets",
    env: roleEnv("internal-evm-wallets"),
  });
  assert.equal(report.tableAbsent, true);
  assert.equal(report.total, 0);
  assert.equal(report.absent, 1);
});
