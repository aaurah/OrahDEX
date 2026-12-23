import {
  createDecipheriv,
  createHash,
  scryptSync,
} from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import {
  decryptServerSecret,
  encryptServerSecret,
  loadServerEncryptionKeys,
} from "./serverSecretEncryption.ts";

const ROLE_CONFIG = {
  "internal-evm-wallets": {
    table: "internal_evm_wallets",
    currentKey: "EVM_WALLET_ENCRYPTION_KEY",
    nextKey: "EVM_WALLET_ENCRYPTION_KEY_NEXT",
    purpose: "internal-evm-wallet",
  },
  "exchange-hot-wallet": {
    table: "platform_settings",
    currentKey: "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY",
    nextKey: "EXCHANGE_HOT_WALLET_ENCRYPTION_KEY_NEXT",
    purpose: "exchange-hot-wallet",
    settingKey: "exchange_hot_wallet_key",
    addressSettingKey: "exchange_hot_wallet_address",
  },
  "bsv-settlement-wallet": {
    table: "platform_settings",
    currentKey: "BSV_SETTLEMENT_ENCRYPTION_KEY",
    nextKey: "BSV_SETTLEMENT_ENCRYPTION_KEY_NEXT",
    purpose: "bsv-settlement-wallet",
    settingKey: "bsv_settlement_wif",
    addressSettingKey: "bsv_settlement_address",
  },
  "evm-htlc-secrets": {
    table: "evm_htlc_sessions",
    currentKey: "EVM_HTLC_SECRET_ENCRYPTION_KEY",
    nextKey: "EVM_HTLC_SECRET_ENCRYPTION_KEY_NEXT",
    purpose: "evm-htlc-secret",
  },
};

const LEGACY_EVM_WALLET_SALT = "orahdex-evm-salt-v1";
const LEGACY_HOT_WALLET_SALT = "orahdex-hot-wallet-salt-v1";
const ENVELOPE_PREFIX = "ora2";

function parseHex(value, expectedBytes) {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(value)) return null;
  const bytes = Buffer.from(value, "hex");
  return expectedBytes && bytes.length !== expectedBytes ? null : bytes;
}

function decryptLegacyScrypt(value, secret, fixedSalt) {
  if (typeof secret !== "string" || !secret.trim()) {
    throw new Error("legacy encryption key unavailable");
  }
  const parts = value.split(":");
  let salt;
  let ivHex;
  let tagHex;
  let ciphertextHex;
  if (parts.length === 4) {
    [salt, ivHex, tagHex, ciphertextHex] = parts;
    if (!parseHex(salt)) throw new Error("invalid legacy salt");
    salt = Buffer.from(salt, "hex");
  } else if (parts.length === 3) {
    [ivHex, tagHex, ciphertextHex] = parts;
    salt = fixedSalt;
  } else {
    throw new Error("invalid legacy ciphertext");
  }
  const iv = parseHex(ivHex, 12);
  const tag = parseHex(tagHex, 16);
  const ciphertext = parseHex(ciphertextHex);
  if (!iv || !tag || !ciphertext?.length) throw new Error("invalid legacy ciphertext");
  const key = scryptSync(secret.trim(), salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function decryptLegacyHtlc(value, env) {
  const parts = value.split(":");
  if (parts.length !== 3) throw new Error("invalid legacy HTLC ciphertext");
  const iv = parseHex(parts[0], 12);
  const tag = parseHex(parts[1], 16);
  const ciphertext = parseHex(parts[2]);
  const sourceSecret = env.EVM_RELAYER_KEY || env.EVM_WALLET_SECRET;
  if (!iv || !tag || !ciphertext?.length || !sourceSecret) {
    throw new Error("legacy HTLC ciphertext cannot be decrypted");
  }
  const key = createHash("sha256").update(sourceSecret, "utf8").digest();
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function evmAddressForPrivateKey(value) {
  const raw = value.startsWith("0x") ? value : `0x${value}`;
  if (!/^0x[0-9a-f]{64}$/i.test(raw)) throw new Error("invalid EVM private key");
  return privateKeyToAccount(raw).address.toLowerCase();
}

function base58Decode(value) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) throw new Error("invalid base58 value");
    number = number * 58n + BigInt(digit);
  }
  const hex = number === 0n ? "" : number.toString(16).padStart(Math.ceil(number.toString(16).length / 2) * 2, "0");
  const body = hex ? Buffer.from(hex, "hex") : Buffer.alloc(0);
  const leadingZeroes = value.match(/^1*/)?.[0].length ?? 0;
  return Buffer.concat([Buffer.alloc(leadingZeroes), body]);
}

function base58Encode(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = BigInt(`0x${bytes.toString("hex") || "0"}`);
  let output = "";
  while (number > 0n) {
    output = alphabet[Number(number % 58n)] + output;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    output = `1${output}`;
  }
  return output || "1";
}

function base58Check(payload) {
  const first = createHash("sha256").update(payload).digest();
  const checksum = createHash("sha256").update(first).digest().subarray(0, 4);
  return base58Encode(Buffer.concat([payload, checksum]));
}

function bsvAddressForWif(value) {
  const decoded = base58Decode(value);
  if (decoded.length !== 38) throw new Error("invalid compressed BSV WIF");
  const payload = decoded.subarray(0, -4);
  const checksum = decoded.subarray(-4);
  const first = createHash("sha256").update(payload).digest();
  const expectedChecksum = createHash("sha256").update(first).digest().subarray(0, 4);
  if (!checksum.equals(expectedChecksum)) throw new Error("invalid BSV WIF checksum");
  const network = payload[0];
  if ((network !== 0x80 && network !== 0xef) || payload[33] !== 0x01) {
    throw new Error("unsupported BSV WIF format");
  }
  const privateKey = payload.subarray(1, 33);
  const { getPublicKey } = awaitableSecp256k1;
  const publicKey = getPublicKey(privateKey, true);
  const sha = createHash("sha256").update(publicKey).digest();
  const hash160 = createHash("ripemd160").update(sha).digest();
  const addressVersion = network === 0x80 ? 0x00 : 0x6f;
  return base58Check(Buffer.concat([Buffer.from([addressVersion]), hash160]));
}

// Lazy import avoids loading an EVM provider or server runtime from this
// operator-only migration module.
const awaitableSecp256k1 = await import("@noble/secp256k1");

function sameAddress(actual, expected, caseInsensitive = false) {
  if (typeof expected !== "string" || !expected.trim()) return false;
  return caseInsensitive
    ? actual.toLowerCase() === expected.trim().toLowerCase()
    : actual === expected.trim();
}

function loadRoleKeys(role, env) {
  const config = ROLE_CONFIG[role];
  if (!config) throw new Error(`Unknown rotation role: ${role}`);
  const keys = loadServerEncryptionKeys(config.currentKey, config.nextKey, env);
  if (keys.length !== 2) {
    throw new Error(`${config.currentKey} and ${config.nextKey} are both required for rotation.`);
  }
  return { config, keys };
}

function decryptEnvelope(value, config, keys) {
  try {
    return {
      plaintext: decryptServerSecret(value, config.purpose, [keys[0]]),
      status: "current",
    };
  } catch {
    try {
      return {
        plaintext: decryptServerSecret(value, config.purpose, [keys[1]]),
        status: "previous",
      };
    } catch {
      return { plaintext: null, status: "unreadable" };
    }
  }
}

function recoverPlaintext(role, value, env, config, keys) {
  if (typeof value !== "string" || !value) return { status: "invalid", plaintext: null };
  if (value.startsWith(`${ENVELOPE_PREFIX}:`)) {
    return decryptEnvelope(value, config, keys);
  }

  try {
    if (role === "internal-evm-wallets") {
      return {
        status: "legacy-ciphertext",
        plaintext: decryptLegacyScrypt(
          value,
          env.EVM_WALLET_SECRET,
          LEGACY_EVM_WALLET_SALT,
        ),
      };
    }
    if (role === "exchange-hot-wallet") {
      return {
        status: "legacy-ciphertext",
        plaintext: decryptLegacyScrypt(
          value,
          env.EVM_WALLET_SECRET,
          LEGACY_HOT_WALLET_SALT,
        ),
      };
    }
    if (role === "bsv-settlement-wallet") {
      return { status: "legacy-plaintext", plaintext: value };
    }
    if (role === "evm-htlc-secrets") {
      if (!value.includes(":")) return { status: "legacy-plaintext", plaintext: value };
      return { status: "legacy-ciphertext", plaintext: decryptLegacyHtlc(value, env) };
    }
  } catch {
    return { status: "unreadable", plaintext: null };
  }
  return { status: "invalid", plaintext: null };
}

function verifyPlaintext(role, row, plaintext) {
  if (role === "internal-evm-wallets") {
    return sameAddress(evmAddressForPrivateKey(plaintext), row.evm_address, true);
  }
  if (role === "exchange-hot-wallet") {
    return sameAddress(evmAddressForPrivateKey(plaintext), row.address, true);
  }
  if (role === "bsv-settlement-wallet") {
    return sameAddress(bsvAddressForWif(plaintext), row.address);
  }
  if (role === "evm-htlc-secrets") {
    const secret = plaintext.startsWith("0x") ? plaintext.slice(2) : plaintext;
    if (!/^[0-9a-f]{64}$/i.test(secret)) return false;
    const digest = createHash("sha256").update(Buffer.from(secret, "hex")).digest("hex");
    const expected = typeof row.secret_hash === "string"
      ? row.secret_hash.replace(/^0x/i, "").toLowerCase()
      : "";
    return digest === expected;
  }
  return false;
}

function readRoleRows(client, role, confirmed) {
  const lock = confirmed ? " FOR UPDATE" : "";
  if (role === "internal-evm-wallets") {
    return client.query(
      `SELECT evm_address, encrypted_key FROM internal_evm_wallets ORDER BY evm_address${lock}`,
    );
  }
  if (role === "evm-htlc-secrets") {
    return client.query(
      `SELECT id, secret, secret_hash FROM evm_htlc_sessions ORDER BY id${lock}`,
    );
  }
  const config = ROLE_CONFIG[role];
  return client.query(
    "SELECT key, value FROM platform_settings WHERE key = ANY($1)" + (confirmed ? " FOR UPDATE" : ""),
    [[config.settingKey, config.addressSettingKey]],
  );
}

function buildRecords(role, rows) {
  if (role === "internal-evm-wallets" || role === "evm-htlc-secrets") {
    return rows;
  }
  const config = ROLE_CONFIG[role];
  const values = new Map(rows.map((row) => [row.key, row.value]));
  if (!values.has(config.settingKey)) return [];
  return [{
    key: config.settingKey,
    value: values.get(config.settingKey),
    address: values.get(config.addressSettingKey),
  }];
}

async function updateRecord(client, role, row, oldValue, nextValue) {
  if (role === "internal-evm-wallets") {
    return client.query(
      "UPDATE internal_evm_wallets SET encrypted_key = $1 WHERE evm_address = $2 AND encrypted_key = $3",
      [nextValue, row.evm_address, oldValue],
    );
  }
  if (role === "evm-htlc-secrets") {
    return client.query(
      "UPDATE evm_htlc_sessions SET secret = $1 WHERE id = $2 AND secret = $3 AND secret_hash = $4",
      [nextValue, row.id, oldValue, row.secret_hash],
    );
  }
  return client.query(
    "UPDATE platform_settings SET value = $1, updated_at = NOW() WHERE key = $2 AND value = $3",
    [nextValue, row.key, oldValue],
  );
}

function makeReport(role, dryRun) {
  return {
    role,
    dryRun,
    committed: false,
    total: 0,
    current: 0,
    previous: 0,
    legacyPlaintext: 0,
    legacyCiphertext: 0,
    absent: 0,
    tableAbsent: false,
    absentTableNotAcknowledged: 0,
    identityChecked: false,
    expectedTotalMismatch: 0,
    unreadable: 0,
    invalid: 0,
    identityMismatch: 0,
    conflicts: 0,
    wouldMigrate: 0,
    migrated: 0,
  };
}

/**
 * Re-encrypt one secret role under its CURRENT key.
 *
 * Dry-run runs in a READ ONLY transaction and verifies the expected
 * database identity whenever the operator supplies it, so a dry-run
 * cannot false-clean against the wrong database (re-audit 17, R17-7);
 * the report carries identityChecked. A confirmed sweep is one
 * transaction guarded by an expected database identity and an EXCLUSIVE
 * table lock (closing the concurrent-insert race); any invalid row or
 * compare-and-swap conflict rolls back the entire role. A confirmed
 * sweep against an absent role table refuses unless the operator
 * explicitly acknowledges the absent table. Output is limited to counts
 * and status names.
 */
export async function sweepServerSecretRole({
  pool,
  role,
  env = process.env,
  confirmed = false,
  expectedTotal,
  expectedIdentity,
  acknowledgeAbsentTables = false,
  readDatabaseIdentity,
  requireExpectedIdentity,
}) {
  const { config, keys } = loadRoleKeys(role, env);
  if (!pool?.connect) throw new Error("A PostgreSQL pool is required.");
  if ((confirmed || expectedIdentity) && (!readDatabaseIdentity || !requireExpectedIdentity)) {
    throw new Error("Database identity validation helpers are required for confirmed sweeps.");
  }
  if (confirmed && (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0)) {
    throw new Error("An exact --expected-total from the dry-run is required for confirmed sweeps.");
  }
  const expected = confirmed || expectedIdentity
    ? requireExpectedIdentity(expectedIdentity)
    : null;
  const client = await pool.connect();
  const report = makeReport(role, !confirmed);
  let inTransaction = false;
  try {
    await client.query(
      confirmed ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    inTransaction = true;
    if (expected) {
      const { matches } = await readDatabaseIdentity(client, expected);
      report.identityChecked = true;
      if (!matches) throw new Error("Refusing sweep: database identity does not match the expected target.");
    }

    // Runtime-created tables may not exist yet; that is an absent role.
    // Check first: a 42P01 inside the transaction would abort it.
    const tableCheck = await client.query(
      "SELECT to_regclass($1) AS reg",
      [config.table],
    );
    let rows = [];
    if (tableCheck.rows[0]?.reg) {
      if (confirmed) {
        // config.table comes from the internal role allowlist only.
        await client.query(`LOCK TABLE ${config.table} IN EXCLUSIVE MODE`);
      }
      ({ rows } = await readRoleRows(client, role, confirmed));
    } else {
      report.tableAbsent = true;
      if (confirmed && !acknowledgeAbsentTables) {
        report.absentTableNotAcknowledged++;
      }
    }
    const records = buildRecords(role, rows);
    if (records.length === 0) report.absent++;
    for (const row of records) {
      report.total++;
      const oldValue = role === "internal-evm-wallets"
        ? row.encrypted_key
        : role === "evm-htlc-secrets"
          ? row.secret
          : row.value;
      const recovered = recoverPlaintext(role, oldValue, env, config, keys);
      if (!recovered.plaintext) {
        report[recovered.status]++;
        continue;
      }

      let valid = false;
      try {
        valid = verifyPlaintext(role, row, recovered.plaintext);
      } catch {
        valid = false;
      }
      if (!valid) {
        report.identityMismatch++;
        continue;
      }
      if (recovered.status === "current") {
        report.current++;
        continue;
      }
      if (recovered.status === "previous") report.previous++;
      else if (recovered.status === "legacy-plaintext") report.legacyPlaintext++;
      else if (recovered.status === "legacy-ciphertext") report.legacyCiphertext++;

      const encrypted = encryptServerSecret(recovered.plaintext, config.purpose, [keys[0]]);
      report.wouldMigrate++;
      if (!confirmed) continue;

      const result = await updateRecord(client, role, row, oldValue, encrypted);
      if (result.rowCount !== 1) {
        report.conflicts++;
      } else {
        report.migrated++;
      }
    }

    if (confirmed && report.total !== expectedTotal) report.expectedTotalMismatch++;
    const blocked = report.unreadable + report.invalid + report.identityMismatch + report.conflicts + report.expectedTotalMismatch + report.absentTableNotAcknowledged;
    if (!confirmed) {
      await client.query("ROLLBACK");
      inTransaction = false;
    } else if (blocked > 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      report.migrated = 0;
    } else if (confirmed) {
      await client.query("COMMIT");
      inTransaction = false;
      report.committed = true;
    }
    return report;
  } catch (error) {
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export const SERVER_SECRET_ROTATION_ROLES = Object.keys(ROLE_CONFIG);
