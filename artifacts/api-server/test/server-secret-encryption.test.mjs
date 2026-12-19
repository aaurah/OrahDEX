import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import * as nodeCrypto from "node:crypto";
import { createCipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
import {
  decryptServerSecret,
  encryptServerSecret,
  loadCurrentServerEncryptionKey,
  loadServerEncryptionKeys,
} from "../src/lib/serverSecretEncryption.ts";
import { encryptBsvWalletKey, decryptBsvWalletKey } from "../src/lib/bsvWalletCrypto.mjs";

test("server secret envelopes use purpose-bound authenticated encryption and key IDs", () => {
  const current = "current-encryption-key-0123456789abcdef";
  const next = "staged-encryption-key-0123456789abcdef";
  const keys = loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: current, NEXT: next });
  const plaintext = "example-secret-that-must-not-be-visible";
  const envelope = encryptServerSecret(plaintext, "test-role", keys);

  assert.match(envelope, /^ora2:[0-9a-f]{16}:/);
  assert.equal(envelope.includes(plaintext), false);
  assert.equal(decryptServerSecret(envelope, "test-role", keys), plaintext);
  assert.throws(() => decryptServerSecret(envelope, "different-role", keys));
  assert.throws(() => decryptServerSecret(envelope, "test-role", [
    ...loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: next }),
  ]));
  const tampered = envelope.split(":");
  tampered[3] = `${tampered[3][0] === "A" ? "B" : "A"}${tampered[3].slice(1)}`;
  assert.throws(() => decryptServerSecret(tampered.join(":"), "test-role", keys));
});

test("new writes require the current key rather than a staged key alone", () => {
  const stagedOnly = loadCurrentServerEncryptionKey("CURRENT", "NEXT", {
    NEXT: "staged-encryption-key-0123456789abcdef",
  });
  assert.deepEqual(stagedOnly, []);
  assert.throws(() => encryptServerSecret("secret", "test-role", stagedOnly));
});

test("internal BSV wallet format carries a key version while old ciphertext remains readable", () => {
  const secret = "bsv-wallet-secret-for-test-only-012345";
  const plaintext = "11".repeat(32);
  const encrypted = encryptBsvWalletKey(plaintext, secret);
  assert.match(encrypted, /^bsv2:[0-9a-f]{16}:/);
  assert.equal(decryptBsvWalletKey(encrypted, secret), plaintext);
  assert.throws(() => decryptBsvWalletKey(encrypted, "wrong-bsv-wallet-key-for-test-only"));

  const legacy = createLegacyBsvCiphertext(plaintext, secret);
  assert.equal(decryptBsvWalletKey(legacy, secret), plaintext);
});

function createLegacyBsvCiphertext(plaintext, secret) {
  const key = scryptSync(secret, "orahdex-bsv-salt-v1", 32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}

const WALLET_SETTINGS = {
  evm: {
    key: "exchange_hot_wallet_key",
    address: "exchange_hot_wallet_address",
    file: "../src/lib/exchangeHotWallet.ts",
    method: "getOrCreateEvmHotWallet",
  },
  bsv: {
    key: "bsv_settlement_wif",
    address: "bsv_settlement_address",
    file: "../src/lib/bsvWallet.ts",
    method: "getOrCreateWallet",
  },
};

function makeDeferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function makeWalletHarness({ readBarrierCount = 0 } = {}) {
  const settings = new Map();
  const stats = { reads: 0, insertAttempts: [], inserted: [], updates: 0 };
  const state = {
    failReads: 0,
    failEncryption: 0,
    failDecryption: 0,
    failInsertKeys: new Set(),
  };
  const barrier = readBarrierCount ? makeDeferred() : null;
  let barrierArrivals = 0;
  let randomCounter = 1;

  const eq = (column, value) => ({ type: "eq", column, value });
  const and = (...conditions) => ({ type: "and", conditions });
  const matches = (condition, row) => {
    if (condition?.type === "and") return condition.conditions.every(item => matches(item, row));
    return !condition || row[condition.column] === condition.value;
  };
  const read = async condition => {
    stats.reads++;
    if (barrier && barrierArrivals < readBarrierCount) {
      barrierArrivals++;
      if (barrierArrivals === readBarrierCount) barrier.resolve();
      await barrier.promise;
    }
    if (state.failReads > 0) {
      state.failReads--;
      throw new Error("simulated platform-settings read failure");
    }
    const row = [...settings.entries()].map(([key, value]) => ({ key, value }))
      .find(item => matches(condition, item));
    return row ? [row] : [];
  };

  const db = {
    select() {
      return { from() { return { where: read }; } };
    },
    insert() {
      return {
        values(value) {
          return {
            onConflictDoNothing() {
              return {
                async returning() {
                  stats.insertAttempts.push(value.key);
                  if (state.failInsertKeys.has(value.key)) {
                    throw new Error(`simulated insert failure for ${value.key}`);
                  }
                  if (settings.has(value.key)) return [];
                  settings.set(value.key, value.value);
                  stats.inserted.push(value.key);
                  return [{ key: value.key }];
                },
              };
            },
          };
        },
      };
    },
    update() {
      return {
        set(values) {
          return {
            where(condition) {
              return {
                async returning() {
                  stats.updates++;
                  const row = [...settings.entries()].map(([key, value]) => ({ key, value }))
                    .find(item => matches(condition, item));
                  if (!row) return [];
                  settings.set(row.key, values.value);
                  return [{ key: row.key }];
                },
              };
            },
          };
        },
      };
    },
  };

  const cryptoStub = new Proxy(nodeCrypto, {
    get(target, property) {
      if (property === "randomBytes") {
        return size => Buffer.alloc(size, randomCounter++);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const encryption = {
    encryptServerSecret(plaintext) {
      if (state.failEncryption > 0) {
        state.failEncryption--;
        throw new Error("simulated encryption failure");
      }
      return `ora2:${Buffer.from(plaintext, "utf8").toString("base64")}`;
    },
    decryptServerSecret(envelope) {
      if (state.failDecryption > 0) {
        state.failDecryption--;
        throw new Error("simulated decryption failure");
      }
      if (!envelope.startsWith("ora2:")) throw new Error("invalid test envelope");
      return Buffer.from(envelope.slice(5), "base64").toString("utf8");
    },
    isServerSecretEnvelope(value) {
      return value.startsWith("ora2:");
    },
    loadCurrentServerEncryptionKey() {
      return [{ secret: "test-only-encryption-secret" }];
    },
    loadServerEncryptionKeys() {
      return [{ secret: "test-only-encryption-secret" }];
    },
  };

  const secp = {
    getPublicKey(privateKey, compressed) {
      const digest = createHash("sha256").update(Buffer.from(privateKey)).digest();
      return compressed
        ? Buffer.concat([Buffer.from([0x02]), digest])
        : Buffer.concat([Buffer.from([0x04]), digest, digest]);
    },
  };

  return {
    settings, stats, state, db, cryptoStub, eq, and, secp, encryption,
  };
}

async function loadWalletApi(kind, harness) {
  const config = WALLET_SETTINGS[kind];
  const source = await readFile(new URL(config.file, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const exports = {};
  const logger = { info() {}, warn() {}, error() {} };
  const stubs = {
    "@workspace/db": { db: harness.db },
    "@workspace/db/schema": {
      platformSettingsTable: { key: "key", value: "value" },
    },
    "drizzle-orm": { eq: harness.eq, and: harness.and },
    "node:crypto": harness.cryptoStub,
    "@noble/secp256k1": harness.secp,
    "@noble/hashes/sha3.js": {
      keccak_256(data) {
        return createHash("sha256").update(Buffer.from(data)).digest();
      },
    },
    "./logger.js": { logger },
    "./serverSecretEncryption.js": harness.encryption,
    "./requiredEnv.js": {
      getRequiredEnv() { throw new Error("unexpected legacy EVM encryption path"); },
    },
    "./bsvNetworkConfig.js": {
      BSV_NET: { wifVersion: 0x80, p2pkhVersion: 0x00, network: "mainnet" },
      getBsvNetworkConfig() { return { wifVersion: 0x80, p2pkhVersion: 0x00 }; },
    },
    "./arcBroadcaster.js": { arcBroadcast: async () => { throw new Error("unexpected broadcast"); } },
  };
  vm.runInNewContext(compiled, {
    exports,
    Buffer,
    process: { env: {} },
    console,
    Date,
    require(name) {
      if (!(name in stubs)) throw new Error(`Unexpected wallet dependency: ${name}`);
      return stubs[name];
    },
  });
  return { [config.method]: exports[config.method] }[config.method];
}

for (const kind of Object.keys(WALLET_SETTINGS)) {
  const config = WALLET_SETTINGS[kind];

  test(`${kind.toUpperCase()} wallet refuses to generate after a database read error`, async () => {
    const harness = makeWalletHarness();
    const getWallet = await loadWalletApi(kind, harness);
    harness.state.failReads = 1;
    await assert.rejects(getWallet(), /simulated platform-settings read failure/);
    assert.equal(harness.settings.size, 0);
    assert.deepEqual(harness.stats.insertAttempts, []);
  });

  test(`${kind.toUpperCase()} concurrent startup returns the single persisted wallet`, async () => {
    const harness = makeWalletHarness({ readBarrierCount: 2 });
    const [getFirst, getSecond] = await Promise.all([
      loadWalletApi(kind, harness),
      loadWalletApi(kind, harness),
    ]);
    const [first, second] = await Promise.all([getFirst(), getSecond()]);

    assert.equal(first.address, second.address);
    assert.equal(first.privKeyHex, second.privKeyHex);
    assert.equal(harness.settings.size, 2);
    assert.deepEqual([...harness.stats.inserted].sort(), [config.key, config.address].sort());
    assert.equal(harness.settings.get(config.address), first.address);
  });

  test(`${kind.toUpperCase()} encryption failure leaves platform settings untouched`, async () => {
    const harness = makeWalletHarness();
    const getWallet = await loadWalletApi(kind, harness);
    harness.state.failEncryption = 1;
    await assert.rejects(getWallet(), /simulated encryption failure/);
    assert.equal(harness.settings.size, 0);
    assert.deepEqual(harness.stats.insertAttempts, []);
  });

  test(`${kind.toUpperCase()} decryption failure preserves ciphertext and address metadata`, async () => {
    const harness = makeWalletHarness();
    const getWallet = await loadWalletApi(kind, harness);
    const ciphertext = "ora2:broken-ciphertext";
    harness.settings.set(config.key, ciphertext);
    harness.settings.set(config.address, "0xpreserved-address");
    harness.state.failDecryption = 1;

    await assert.rejects(getWallet(), /decrypted|decryption failure/i);
    assert.equal(harness.settings.get(config.key), ciphertext);
    assert.equal(harness.settings.get(config.address), "0xpreserved-address");
    assert.deepEqual(harness.stats.insertAttempts, []);
    assert.equal(harness.stats.updates, 0);
  });

  test(`${kind.toUpperCase()} key insert failures do not return or persist a replacement key`, async () => {
    const harness = makeWalletHarness();
    const getWallet = await loadWalletApi(kind, harness);
    harness.state.failInsertKeys.add(config.key);

    await assert.rejects(getWallet(), /simulated insert failure/);
    assert.equal(harness.settings.size, 0);
    assert.deepEqual(harness.stats.inserted, []);
  });

  test(`${kind.toUpperCase()} address persistence failure keeps the winning key for recovery`, async () => {
    const harness = makeWalletHarness();
    const getWallet = await loadWalletApi(kind, harness);
    harness.state.failInsertKeys.add(config.address);

    await assert.rejects(getWallet(), /simulated insert failure/);
    const storedCiphertext = harness.settings.get(config.key);
    assert.match(storedCiphertext, /^ora2:/);
    assert.equal(harness.settings.has(config.address), false);

    harness.state.failInsertKeys.delete(config.address);
    const recovered = await getWallet();
    assert.equal(harness.settings.get(config.key), storedCiphertext);
    assert.equal(harness.settings.get(config.address), recovered.address);
  });

  test(`${kind.toUpperCase()} mismatched address metadata is never overwritten`, async () => {
    const harness = makeWalletHarness();
    const getWallet = await loadWalletApi(kind, harness);
    const original = await getWallet();
    const storedCiphertext = harness.settings.get(config.key);
    harness.settings.set(config.address, "0xpreviously-recorded-address");

    await assert.rejects(getWallet(), /metadata does not match/i);
    assert.equal(harness.settings.get(config.key), storedCiphertext);
    assert.equal(harness.settings.get(config.address), "0xpreviously-recorded-address");
    assert.ok(original.address);
  });
}

test("BSV legacy plaintext wallet fails closed when it cannot be envelope-encrypted", async () => {
  const harness = makeWalletHarness();
  const getWallet = await loadWalletApi("bsv", harness);
  const original = await getWallet();
  harness.settings.set(WALLET_SETTINGS.bsv.key, original.wif);
  harness.state.failEncryption = 1;

  // C-4: never keep using a plaintext hot-wallet WIF that cannot be migrated.
  // The stored row is preserved untouched for operator recovery.
  await assert.rejects(getWallet(), /legacy plaintext.*refusing to use it/i);
  assert.equal(harness.settings.get(WALLET_SETTINGS.bsv.key), original.wif);
  assert.equal(harness.settings.get(WALLET_SETTINGS.bsv.address), original.address);
  assert.equal(harness.stats.updates, 0);
});

test("invalid stored BSV wallet data is not treated as a missing key", async () => {
  const harness = makeWalletHarness();
  const getWallet = await loadWalletApi("bsv", harness);
  harness.settings.set(WALLET_SETTINGS.bsv.key, "corrupted-existing-wallet-data");
  harness.settings.set(WALLET_SETTINGS.bsv.address, "0xpreserved-address");

  await assert.rejects(getWallet(), /invalid; refusing to replace/i);
  assert.equal(harness.settings.get(WALLET_SETTINGS.bsv.key), "corrupted-existing-wallet-data");
  assert.equal(harness.settings.get(WALLET_SETTINGS.bsv.address), "0xpreserved-address");
  assert.deepEqual(harness.stats.insertAttempts, []);
});
