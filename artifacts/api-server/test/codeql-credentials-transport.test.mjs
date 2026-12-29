import assert from "node:assert/strict";
import test from "node:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  baselineSecurityHeaders,
  httpsEnforcementDecision,
  lndTransportDecision,
  mergeSecurityHeaders,
} from "../src/lib/transportSecurity.mjs";
import { credentialEquals } from "../src/lib/credentialCompare.mjs";
import {
  decryptServerSecret,
  encryptServerSecret,
  loadServerEncryptionKeys,
} from "../src/lib/serverSecretEncryption.ts";
import {
  encryptPlatformSecretValue,
  tryDecryptPlatformSecretValue,
} from "../scripts/reencrypt-platform-secrets.mjs";

const SOURCES = new Map([
  ["lightning", () => readFile(new URL("../src/lib/lightningClient.ts", import.meta.url), "utf8")],
  ["bsv", () => readFile(new URL("../src/lib/bsvWalletCrypto.mjs", import.meta.url), "utf8")],
  ["admin", () => readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8")],
  ["index", () => readFile(new URL("../src/routes/index.ts", import.meta.url), "utf8")],
  ["app", () => readFile(new URL("../src/app.ts", import.meta.url), "utf8")],
]);
const read = (key) => SOURCES.get(key)();

test("LND transport refuses unverified TLS and non-HTTPS credential endpoints", () => {
  assert.equal(lndTransportDecision({}).ok, false);
  assert.deepEqual(
    lndTransportDecision({ LND_REST_URL: "https://lnd.example:8080", LND_TLS_SKIP_VERIFY: "true" }),
    { ok: false, reason: "tls_skip_verify_forbidden" },
  );
  assert.equal(lndTransportDecision({ LND_REST_URL: "http://lnd.example:8080" }).reason, "https_required");
  assert.equal(lndTransportDecision({ LND_REST_URL: "https://user:pass@lnd.example" }).reason, "url_credentials_forbidden");
  assert.equal(lndTransportDecision({ LND_REST_URL: "https://lnd.example/?x=1" }).reason, "url_query_forbidden");
  assert.equal(
    lndTransportDecision({ LND_REST_URL: "https://lnd.example", LND_TLS_CA_CERT: "not-a-cert" }).reason,
    "invalid_ca_cert",
  );
  const pinned = lndTransportDecision({
    LND_REST_URL: "https://lnd.example:8080/",
    LND_TLS_CA_CERT: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
  });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.baseUrl, "https://lnd.example:8080");
  assert.match(pinned.caCert, /BEGIN CERTIFICATE/);
});

test("production HTTPS enforcement honours forwarded proto only from trusted hops", () => {
  const base = { nodeEnv: "production", method: "POST", host: "orahdex.com", url: "/api/admin/auth" };
  assert.equal(httpsEnforcementDecision({ ...base, protocol: "https" }).action, "allow");
  // Spoofed forwarded proto with no trusted hops must not pass.
  assert.equal(
    httpsEnforcementDecision({ ...base, protocol: "http", forwardedProto: "https", trustProxyHops: 0 }).action,
    "reject",
  );
  assert.equal(
    httpsEnforcementDecision({ ...base, protocol: "http", forwardedProto: "https", trustProxyHops: 2 }).action,
    "allow",
  );
  assert.deepEqual(
    httpsEnforcementDecision({ ...base, method: "GET", protocol: "http", url: "/markets?x=1" }),
    { action: "redirect", location: "https://orahdex.com/markets?x=1" },
  );
  // Loopback health probes stay reachable; remote plain-HTTP probes do not.
  assert.equal(httpsEnforcementDecision({
    ...base, method: "GET", protocol: "http", url: "/api/health", remoteAddress: "127.0.0.1",
  }).action, "allow");
  assert.equal(httpsEnforcementDecision({
    ...base, method: "GET", protocol: "http", url: "/api/health", remoteAddress: "203.0.113.9",
  }).action, "redirect");
  assert.equal(httpsEnforcementDecision({ ...base, nodeEnv: "development", protocol: "http" }).action, "allow");
});

test("security headers always include HSTS, CSP and nosniff", () => {
  const baseline = baselineSecurityHeaders();
  assert.match(baseline["Strict-Transport-Security"], /max-age=31536000/);
  assert.match(baseline["Content-Security-Policy"], /object-src 'none'/);
  const merged = mergeSecurityHeaders({ "X-Frame-Options": "SAMEORIGIN" });
  assert.equal(merged["X-Frame-Options"], "SAMEORIGIN");
  assert.match(merged["Strict-Transport-Security"], /includeSubDomains/);
  assert.ok(merged["Content-Security-Policy"]);
  assert.equal(merged["X-Content-Type-Options"], "nosniff");
  assert.equal(mergeSecurityHeaders(null)["X-Content-Type-Options"], "nosniff");
});

test("credential comparison is exact and rejects empty/non-string input", async () => {
  assert.equal(await credentialEquals("correct horse", "correct horse"), true);
  assert.equal(await credentialEquals("correct horse", "correct horsf"), false);
  assert.equal(await credentialEquals("short", "a much longer expected value"), false);
  assert.equal(await credentialEquals("", ""), false);
  assert.equal(await credentialEquals(undefined, "x"), false);
  assert.equal(await credentialEquals("x", undefined), false);
});

function legacyEnvelope(plaintext, purpose, secret) {
  const keyId = randomBytes(8).toString("hex");
  const iv = randomBytes(12);
  const key = createHash("sha256")
    .update("orahdex-server-secret-v2\0", "utf8")
    .update(purpose, "utf8")
    .update("\0", "utf8")
    .update(secret, "utf8")
    .digest();
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`ora2:${purpose}:${keyId}`, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["ora2", keyId, iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(":");
}

test("server secrets use HKDF writes and still decrypt legacy ora2 envelopes", () => {
  const secret = "current-encryption-key-0123456789abcdef";
  const keys = loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: secret });
  assert.deepEqual(keys.map((k) => k.id), ["slot-0"]);
  const envelope = encryptServerSecret("sensitive-value", "test-role", keys);
  assert.match(envelope, /^ora2:[0-9a-f]{16}:/);
  assert.equal(decryptServerSecret(envelope, "test-role", keys), "sensitive-value");
  assert.throws(() => decryptServerSecret(envelope, "other-role", keys));
  // Envelope written by the pre-HKDF code path remains readable.
  const legacy = legacyEnvelope("legacy-value", "test-role", secret);
  assert.equal(decryptServerSecret(legacy, "test-role", keys), "legacy-value");
  assert.throws(() => loadServerEncryptionKeys("CURRENT", "NEXT", { CURRENT: secret, NEXT: secret }));
});

test("platform-secret re-encryption script matches the HKDF envelope", () => {
  const secret = "platform-encryption-key-0123456789abcde";
  const envelope = encryptPlatformSecretValue("smtp_pass", "hunter2-example", secret);
  assert.equal(tryDecryptPlatformSecretValue("smtp_pass", envelope, secret), "hunter2-example");
  assert.equal(tryDecryptPlatformSecretValue("smtp_pass", envelope, "wrong-key-0123456789abcdefghijklmnop"), null);
  const legacy = legacyEnvelope("old-value", "platform-setting:smtp_pass", secret);
  assert.equal(tryDecryptPlatformSecretValue("smtp_pass", legacy, secret), "old-value");
});

test("source guards: no unverified TLS or plain credential hashing remains", async () => {
  const lightning = await read("lightning");
  assert.equal(lightning.includes("rejectUnauthorized: false"), false);
  assert.match(lightning, /rejectUnauthorized: true/);
  const bsv = await read("bsv");
  assert.equal(bsv.includes("keyIdForSecret"), false);
  for (const rel of ["admin", "index"]) {
    const source = await read(rel);
    assert.equal(/createHash\("sha256"\)\.update\((password|suppliedSecret|validPassword|expectedPassword|webhookSecret)\)/.test(source), false, rel);
    assert.match(source, /credentialEquals/);
  }
  const app = await read("app");
  assert.match(app, /httpsEnforcementDecision/);
  assert.match(app, /mergeSecurityHeaders/);
});
