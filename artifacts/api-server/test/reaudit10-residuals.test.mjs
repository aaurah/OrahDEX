import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  canAdminSessionAccess,
  requiredAdminPermission,
} from "../src/middleware/adminPolicy.mjs";
import {
  isReservedLedgerIdentity,
} from "../src/lib/reservedLedgerIdentity.mjs";

test("reserved ledger identities are recognised case-insensitively", () => {
  for (const value of [
    "BOT_LIQUIDITY_ENGINE",
    " bot_arb_engine ",
    "Exchange_Treasury",
  ]) {
    assert.equal(isReservedLedgerIdentity(value), true, value);
  }
  for (const value of [
    "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "BOT_LIQUIDITY_ENGINE2",
    "",
    null,
    undefined,
    42,
  ]) {
    assert.equal(isReservedLedgerIdentity(value), false, String(value));
  }
});

test("order route rejects unrecognised formats and reserved rows unconditionally", async () => {
  const source = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
  assert.match(source, /isReservedLedgerIdentity\(body\.walletAddress\)/);
  assert.match(
    source,
    /if \(!isEvmAddress && !isBsvAddress && !isSolAddress\) \{\s+res\.status\(400\)/,
  );
  assert.doesNotMatch(
    source,
    /isExplicitOrahLedgerOrder && !isEvmAddress && !isBsvAddress/,
  );
});

test("developer api grant cannot mint private keys or rewrite routing", () => {
  const developer = { principal: "dev", role: "developer", permissions: ["api", "contracts", "reports"] };
  const admin = { principal: "adm", role: "admin", permissions: ["api"] };
  const owner = { principal: "own", role: "owner", permissions: [] };

  for (const [method, path] of [
    ["POST", "/api-keys"],
    ["DELETE", "/api-keys/123"],
    ["POST", "/routing-profiles"],
    ["PUT", "/routing-profiles/123"],
  ]) {
    const required = requiredAdminPermission(method, path);
    assert.equal(canAdminSessionAccess(developer, required), false, `${method} ${path}`);
    assert.equal(canAdminSessionAccess(admin, required), true, `${method} ${path}`);
    assert.equal(canAdminSessionAccess(owner, required), true, `${method} ${path}`);
  }

  // Reads remain available to the developer api grant.
  assert.equal(
    canAdminSessionAccess(developer, requiredAdminPermission("GET", "/api-keys")),
    true,
  );
});

test("webhook secret stays encrypted and disabled Transak routes never access credentials or cache", async () => {
  const admin = await readFile(new URL("../src/routes/admin.ts", import.meta.url), "utf8");
  assert.match(admin, /encryptPlatformSecret\("api_config::webhookSecret", value\.trim\(\)\)/);
  // REAUDIT11: GET never returns the decrypted secret.
  assert.doesNotMatch(admin, /decryptPlatformSecret\(r\.key, r\.value\)/);
  assert.match(admin, /_configuredSecrets: \{ webhookSecret: webhookSecretConfigured \}/);

  const transak = await readFile(new URL("../src/routes/transak.ts", import.meta.url), "utf8");
  assert.match(transak, /executionSurfaceUnavailable\("thirdPartyFiatOnramps"\)/);
  assert.match(transak, /router\.post\("\/transak\/widget-session"/);
  assert.doesNotMatch(transak, /pool\.query|decryptPlatformSecret|encryptPlatformSecret|fetch\(/);
});
