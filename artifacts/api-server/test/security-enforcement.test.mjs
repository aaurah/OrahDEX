import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canStoredApiKeyAccess,
  nextMinuteWindow,
  readPresentedApiKey,
} from "../src/middleware/apiKeyPolicy.mjs";
import {
  canAdminSessionAccess,
  ADMIN_SESSION_TTL_MS,
  isAdminSessionUnexpired,
  permissionsForAdminRecord,
  requiredAdminPermission,
} from "../src/middleware/adminPolicy.mjs";
import {
  createWalletRequestReview,
  walletRequestFingerprint,
} from "../../bsv-dex/src/lib/walletRequestReview.mjs";
import { encodeFunctionData, parseAbi } from "viem";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const api = path.join(root, "artifacts", "api-server");
const web = path.join(root, "artifacts", "bsv-dex");

test("API key parsing rejects malformed and conflicting explicit credentials", () => {
  assert.deepEqual(readPresentedApiKey(undefined, "Bearer support-session"), { kind: "none" });
  assert.deepEqual(readPresentedApiKey("orah_pub_abc", undefined), { kind: "key", value: "orah_pub_abc" });
  assert.deepEqual(readPresentedApiKey(undefined, "Bearer orah_prv_abc"), { kind: "key", value: "orah_prv_abc" });
  assert.deepEqual(readPresentedApiKey("not-a-key", undefined), { kind: "invalid" });
  assert.deepEqual(readPresentedApiKey(undefined, "Bearer ORAH_prv_abc"), { kind: "invalid" });
  assert.deepEqual(readPresentedApiKey("ORAH_pub_abc", undefined), { kind: "invalid" });
  assert.deepEqual(readPresentedApiKey("orah_pub_abc", "Bearer orah_prv_other"), { kind: "invalid" });
});

test("public keys are read-only and minute limits reset at UTC minute boundaries", () => {
  assert.equal(canStoredApiKeyAccess("public", "GET"), true);
  assert.equal(canStoredApiKeyAccess("public", "HEAD"), true);
  assert.equal(canStoredApiKeyAccess("public", "POST"), false);
  assert.equal(canStoredApiKeyAccess("private", "POST"), true);
  assert.deepEqual(nextMinuteWindow(undefined, undefined, 2, 119_000), {
    allowed: true, windowStart: 60_000, count: 1, retryAfterSeconds: 0,
  });
  assert.equal(nextMinuteWindow(60_000, 2, 2, 119_000).allowed, false);
  assert.deepEqual(nextMinuteWindow(60_000, 2, 2, 120_000), {
    allowed: true, windowStart: 120_000, count: 1, retryAfterSeconds: 0,
  });
  assert.equal(nextMinuteWindow(undefined, undefined, 0, 0).allowed, false);
});

test("admin access uses server roles, bounded permissions, and owner-only routes", () => {
  const analyst = { principal: "wallet:0xabc", role: "analyst", permissions: ["orders"] };
  const forgedAnalyst = { principal: "wallet:0xabc", role: "analyst", permissions: ["orders", "owner:manage"] };
  const admin = { principal: "wallet:0xdef", role: "admin", permissions: ["orders"] };
  const owner = { principal: "root@example.test", role: "owner", permissions: ["*"] };
  assert.deepEqual(permissionsForAdminRecord("analyst", ["orders", "owner:manage", "unknown"]), ["orders"]);
  assert.equal(requiredAdminPermission("GET", "/orders"), "orders");
  assert.equal(requiredAdminPermission("DELETE", "/orders/123"), "orders:write");
  assert.equal(requiredAdminPermission("GET", "/treasury"), "owner:manage");
  assert.equal(requiredAdminPermission("POST", "/contracts/deploy"), "owner:manage");
  assert.equal(requiredAdminPermission("GET", "/unknown-sensitive-route"), "owner:manage");
  assert.equal(ADMIN_SESSION_TTL_MS, 8 * 60 * 60 * 1000);
  assert.equal(canAdminSessionAccess(analyst, "orders"), true);
  assert.equal(canAdminSessionAccess(analyst, "orders:write"), false);
  // A non-owner claim carrying an out-of-set permission is malformed and
  // fails closed entirely, even for permissions it also legitimately lists.
  assert.equal(canAdminSessionAccess(forgedAnalyst, "orders"), false);
  assert.equal(canAdminSessionAccess(forgedAnalyst, "owner:manage"), false);
  assert.equal(canAdminSessionAccess(admin, "orders:write"), true);
  assert.equal(canAdminSessionAccess(admin, "users"), false);
  assert.equal(canAdminSessionAccess(owner, "owner:manage"), true);
  assert.equal(isAdminSessionUnexpired(11_000, 10_000), true);
  assert.equal(isAdminSessionUnexpired(10_000, 10_000), false);
});

test("wallet transaction preview decodes unlimited token approvals and rejects mismatches", () => {
  const account = "0x1111111111111111111111111111111111111111";
  const token = "0x2222222222222222222222222222222222222222";
  const spender = "0x3333333333333333333333333333333333333333";
  const abi = parseAbi(["function approve(address spender, uint256 amount)"]);
  const data = encodeFunctionData({
    abi,
    functionName: "approve",
    args: [spender, (1n << 256n) - 1n],
  });
  const review = createWalletRequestReview("eth_sendTransaction", [{
    from: account, to: token, data, value: "0x0", chainId: "0x1",
  }], account, "eip155:1");
  assert.equal(review.valid, true);
  assert.equal(review.title, "Approve unlimited token spending");
  assert.equal(review.items.find((item) => item.label === "Spender").value, spender);
  assert.equal(createWalletRequestReview("eth_sendTransaction", [{
    from: account, to: token, data, value: "0x0",
  }], "0x4444444444444444444444444444444444444444", "eip155:1").valid, false);
  assert.equal(createWalletRequestReview("eth_sendTransaction", [{
    from: account, to: token, data, value: "0x0", chainId: "0x5",
  }], account, "eip155:1").valid, false);
  assert.equal(createWalletRequestReview("eth_sign", [account], account, "eip155:1").valid, false);

  const nativeTransfer = createWalletRequestReview("eth_sendTransaction", [{
    from: account,
    to: token,
    value: "0xde0b6b3a7640000",
    gas: "0x5208",
    maxFeePerGas: "0x77359400",
    maxPriorityFeePerGas: "0x3b9aca00",
    nonce: "0x2",
  }], account, "eip155:1");
  assert.equal(nativeTransfer.items.find((item) => item.label === "Native value").value, "1 native token");
  assert.equal(nativeTransfer.items.find((item) => item.label === "Gas limit").value, "21000");
  assert.equal(nativeTransfer.items.find((item) => item.label === "Maximum fee").value, "2 Gwei");
  assert.equal(nativeTransfer.items.find((item) => item.label === "Priority fee cap").value, "1 Gwei");
  assert.equal(nativeTransfer.items.find((item) => item.label === "Nonce").value, "2");
  assert.equal(createWalletRequestReview("eth_sendTransaction", [{
    from: account, to: token, gasPrice: "0x1", maxFeePerGas: "0x2",
  }], account, "eip155:1").valid, false);
});

test("wallet message requests are bounded and show their exact signer and message", () => {
  const account = "0x1111111111111111111111111111111111111111";
  const message = "0x48656c6c6f204f726168";
  const review = createWalletRequestReview("personal_sign", [message, account], account, "eip155:1");
  assert.equal(review.valid, true);
  assert.equal(review.items.find((item) => item.label === "Message").value, "Hello Orah");
  assert.throws(() => walletRequestFingerprint("personal_sign", ["x".repeat(100_001)], "eip155:1"), /too large/);
  assert.notEqual(
    walletRequestFingerprint("personal_sign", [undefined], "eip155:1"),
    walletRequestFingerprint("personal_sign", [null], "eip155:1"),
  );
  assert.throws(() => walletRequestFingerprint("personal_sign", [NaN], "eip155:1"), /invalid number/);
  assert.equal(createWalletRequestReview("personal_sign", ["x".repeat(100_001), account], account, "eip155:1").valid, false);
});

test("typed-data signing review verifies its declared type and active chain", () => {
  const account = "0x1111111111111111111111111111111111111111";
  const typedData = {
    domain: { name: "OrahDEX", chainId: 1 },
    primaryType: "Permit",
    types: { Permit: [{ name: "spender", type: "address" }] },
    message: { spender: "0x3333333333333333333333333333333333333333" },
  };
  const review = createWalletRequestReview("eth_signTypedData_v4", [account, typedData], account, "eip155:1");
  assert.equal(review.valid, true);
  assert.equal(review.items.find((item) => item.label === "Primary type").value, "Permit");
  assert.match(review.items.find((item) => item.label === "Type definitions").value, /Permit/);
  assert.equal(createWalletRequestReview(
    "eth_signTypedData_v4",
    [account, { ...typedData, domain: { ...typedData.domain, chainId: 5 } }],
    account,
    "eip155:1",
  ).valid, false);
  assert.equal(createWalletRequestReview(
    "eth_signTypedData_v4",
    [account, { ...typedData, types: {} }],
    account,
    "eip155:1",
  ).valid, false);
});

test("API middleware and all configured web servers share strict security headers", async () => {
  const [apiSource, keySource, policySource, staticNode, staticProxy, canonicalRaw, rootVercelRaw, webVercelRaw, html] =
    await Promise.all([
      readFile(path.join(api, "src/app.ts"), "utf8"),
      readFile(path.join(api, "src/middleware/apiKeyAuth.ts"), "utf8"),
      readFile(path.join(api, "src/middleware/apiKeyPolicy.mjs"), "utf8"),
      readFile(path.join(web, "server.mjs"), "utf8"),
      readFile(path.join(web, "serve-static.mjs"), "utf8"),
      readFile(path.join(web, "security-headers.json"), "utf8"),
      readFile(path.join(root, "vercel.json"), "utf8"),
      readFile(path.join(web, "vercel.json"), "utf8"),
      readFile(path.join(web, "index.html"), "utf8"),
    ]);
  const canonical = JSON.parse(canonicalRaw);
  const csp = canonical["Content-Security-Policy"];
  assert.match(apiSource, /app\.use\("\/v1", requireApiKey\);[\s\S]*app\.use\("\/v1", v1Router\)/);
  assert.match(keySource, /key request limit exceeded/i);
  assert.match(policySource, /canStoredApiKeyAccess/);
  assert.match(staticNode, /security-headers\.json/);
  assert.match(staticProxy, /security-headers\.json/);
  const scriptSrc = csp.split(";").find((directive) => directive.startsWith("script-src")) ?? "";
  const connectSrc = csp.split(";").find((directive) => directive.startsWith("connect-src")) ?? "";
  assert.doesNotMatch(scriptSrc, /'unsafe-inline'|'unsafe-eval'|(?:^|\s)https:(?:\s|$)/);
  assert.doesNotMatch(connectSrc, /(?:^|\s)https:(?:\s|$)|(?:^|\s)wss:(?:\s|$)/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(csp, /https:\/\/widget\.letsexchange\.io/);

  for (const raw of [rootVercelRaw, webVercelRaw]) {
    const config = JSON.parse(raw);
    const headers = Object.fromEntries(config.headers[0].headers.map(({ key, value }) => [key, value]));
    assert.deepEqual(headers, canonical);
  }

  const scriptBlocks = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(([, attributes]) => /application\/ld\+json/i.test(attributes))
    .map(([, , body]) => body);
  assert.equal(scriptBlocks.length, 5);
  for (const body of scriptBlocks) {
    const digest = createHash("sha256").update(body).digest("base64");
    assert.ok(csp.includes(`'sha256-${digest}'`), "CSP must allow the exact static JSON-LD script hash");
  }
});
