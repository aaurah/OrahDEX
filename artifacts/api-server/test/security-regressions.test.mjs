import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ordersPath = path.join(__dirname, "..", "src", "routes", "orders.ts");
const ordersSchemaPath = path.join(__dirname, "..", "..", "..", "lib", "db", "src", "schema", "orders.ts");
const tradePath = path.join(__dirname, "..", "src", "routes", "trade.ts");
const fundingVerifierPath = path.join(__dirname, "..", "src", "lib", "fundingVerifier.ts");
const routesIndexPath = path.join(__dirname, "..", "src", "routes", "index.ts");
const adminAuthPath = path.join(__dirname, "..", "src", "middleware", "adminAuth.ts");
const adminAuthRateLimitPath = path.join(__dirname, "..", "src", "middleware", "adminAuthRateLimit.mjs");
const adminRoutesPath = path.join(__dirname, "..", "src", "routes", "admin.ts");
const adminLoginPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "admin", "Login.tsx");
const adminIntegrationsPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "admin", "Integrations.tsx");
const adminSecuritySettingsPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "admin", "SecuritySettings.tsx");
const adminSetupGuidePath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "admin", "SetupGuide.tsx");
const evmWebhookRouterPath = path.join(__dirname, "..", "src", "routes", "evmWebhookRouter.ts");
const depositAddressesPath = path.join(__dirname, "..", "src", "lib", "depositAddresses.ts");
const internalEvmWalletPath = path.join(__dirname, "..", "src", "lib", "internalEvmWallet.ts");
const exchangeHotWalletPath = path.join(__dirname, "..", "src", "lib", "exchangeHotWallet.ts");
const advancedOrderEnginePath = path.join(__dirname, "..", "src", "lib", "advancedOrderEngine.ts");
const hotWalletGeneratorPath = path.join(__dirname, "..", "scripts", "gen-new-hotwallet.ts");
const futuresPath = path.join(__dirname, "..", "src", "routes", "futures.ts");
const nftPath = path.join(__dirname, "..", "src", "routes", "nft.ts");
const withdrawalPath = path.join(__dirname, "..", "src", "routes", "withdrawals.ts");
const socialNftPath = path.join(__dirname, "..", "src", "routes", "socialNft.ts");
const webhookHandlersPath = path.join(__dirname, "..", "src", "webhookHandlers.ts");
const safeFetchPath = path.join(__dirname, "..", "src", "lib", "safePublicFetch.ts");
const evmHtlcPath = path.join(__dirname, "..", "src", "lib", "evmHtlc.ts");
const apiKeyAuthPath = path.join(__dirname, "..", "src", "middleware", "apiKeyAuth.ts");
const apiKeyHashPath = path.join(__dirname, "..", "src", "lib", "apiKeyHash.ts");
const walletAuthPath = path.join(__dirname, "..", "src", "lib", "walletAuth.ts");
const personalApiKeysPath = path.join(__dirname, "..", "src", "lib", "personalApiKeys.ts");
const walletRequestAuthPath = path.join(__dirname, "..", "src", "lib", "walletRequestAuth.ts");
const userApiKeysPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "UserApiKeysSecure.tsx");
const emailInboxPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "admin", "EmailInbox.tsx");
const htlcDeployPath = path.join(__dirname, "..", "..", "..", "contracts", "deploy.ts");
const gitignorePath = path.join(__dirname, "..", "..", "..", ".gitignore");
const v1RoutesPath = path.join(__dirname, "..", "src", "routes", "v1.ts");
const healthHandlerPath = path.join(__dirname, "..", "src", "app.ts");
const selfHealingPath = path.join(__dirname, "..", "src", "lib", "selfHealing.ts");
const chatRoutesPath = path.join(__dirname, "..", "src", "routes", "chat.ts");
const candleFetcherPath = path.join(__dirname, "..", "src", "lib", "candleFetcher.ts");
const swapRoutesPath = path.join(__dirname, "..", "src", "routes", "swap.ts");
const withdrawalsRoutesPath = path.join(__dirname, "..", "src", "routes", "withdrawals.ts");
const lifiClientPath = path.join(__dirname, "..", "src", "lib", "lifi.ts");
const statusPagePath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "StatusPage.tsx");
const dexRoutesPath = path.join(__dirname, "..", "src", "routes", "dex.ts");
const priceUpdaterPath = path.join(__dirname, "..", "src", "lib", "priceUpdater.ts");
const apiAppPath = path.join(__dirname, "..", "src", "app.ts");
const apiPackagePath = path.join(__dirname, "..", "package.json");
const apiWatchdogPath = path.join(__dirname, "..", "watchdog.sh");
const apiStartPath = path.join(__dirname, "..", "..", "..", "start.mjs");
const supportSettingsPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "admin", "SupportSettings.tsx");
const manualImportSheetPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "components", "wallet", "ManualImportSheet.tsx");
const passkeyWalletPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "lib", "passkeyWallet.ts");
const supportRoutesPath = path.join(__dirname, "..", "src", "routes", "support.ts");
const withdrawalRetryScriptPath = path.join(__dirname, "..", "retry_withdrawals.mjs");
const manualWithdrawalScriptPath = path.join(__dirname, "..", "scripts", "manual-withdrawal.ts");
const platformSecretsPath = path.join(__dirname, "..", "src", "lib", "platformSecrets.ts");
const depositRoutesPath = path.join(__dirname, "..", "src", "routes", "deposit.ts");
const withdrawSheetPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "components", "WithdrawSheet.tsx");
const mobileCoinWalletPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "mobile", "MobileCoinWallet.tsx");
const mobileTradePath = path.join(__dirname, "..", "..", "bsv-dex", "src", "pages", "mobile", "MobileTrade.tsx");
const orderFormPath = path.join(__dirname, "..", "..", "bsv-dex", "src", "components", "trading", "OrderForm.tsx");

async function read(filePath) {
  return readFile(filePath, "utf8");
}

test("orders route enforces external auth for recognized wallet formats", async () => {
  const src = await read(ordersPath);

  assert.match(src, /\(isEvmAddress \|\| isBsvAddress \|\| isSolAddress\) \? "external"/);
  assert.match(src, /priorNonceUse/);
  assert.match(src, /lower\(\$\{ordersTable\.walletAddress\}\) = lower\(\$\{body\.walletAddress\}\)/);
  assert.match(src, /eq\(ordersTable\.nonce, orderNonce\)/);
  // BSV and Solana orders now use order-bound challenges instead of withdrawal challenges
  // to prevent replay attacks (H-07 fix).
  assert.match(src, /verifyBsvOrderSignature\(body\.walletAddress, sig/);
  assert.match(src, /verifySolOrderSignature\(body\.walletAddress, sig/);
  assert.match(src, /isNonceUniqueViolation/);
  assert.match(src, /orders_wallet_nonce_uidx/);
});

test("order cancellation is wallet-signed and bound to the exact order", async () => {
  const src = await read(ordersPath);

  assert.match(src, /sameWalletAddress\(existingOrder\.walletAddress, String\(body\.walletAddress\)\)/);
  assert.match(src, /buildOrderActionAuthMessage\(\{/);
  assert.match(src, /action: "cancel"/);
  assert.match(src, /verifyWalletMessageSignature\(/);
  assert.match(src, /CANCEL_AUTH_REPLAYED/);
  assert.match(src, /verifyEvmOrderbookCancelTx\(/);
});

test("market trade history uses canonical fills and excludes pending HTLCs", async () => {
  const orders = await read(ordersPath);
  const markets = await read(path.join(__dirname, "..", "src", "routes", "markets.ts"));

  assert.match(orders, /db\.insert\(tradesTable\)\.values\(\{/);
  assert.match(orders, /settlementIsPending/);
  assert.match(markets, /\.from\(tradesTable\)/);
  assert.match(markets, /NOT LIKE 'htlc-pending-%'/);
  assert.match(markets, /inArray\(ordersTable\.status, \["open", "filled"\]\)/);
});

test("orders schema enforces wallet+nonce uniqueness", async () => {
  const src = await read(ordersSchemaPath);

  assert.match(src, /uniqueIndex\("orders_wallet_nonce_uidx"\)\.on\(sql`lower\(\$\{t\.walletAddress\}\)`, t\.nonce\)/);
});

test("trade wallet settle handler is deleted, path stays explicit 503 (R17-1)", async () => {
  const src = await read(tradePath);

  assert.doesNotMatch(src, /router\.post\("\/trade\/wallet\/settle"/);
  assert.doesNotMatch(src, /creditBalanceCanonical/);
  assert.match(src, /router\.use\("\/trade\/wallet\/settle"/);
  assert.match(src, /WALLET_SETTLE_DISABLED/);
});

test("trade router does not expose withdraw endpoints", async () => {
  const src = await read(tradePath);

  assert.doesNotMatch(src, /router\.post\("\/withdraw\/challenge"/);
  assert.doesNotMatch(src, /router\.post\("\/withdraw"/);
});

test("exchange-account deposit APIs are disabled while legacy records remain readable", async () => {
  const src = await read(depositRoutesPath);

  assert.match(src, /const LEGACY_DEPOSIT_READ_PATHS = new Set\([\s\S]*?"\/deposit\/history"[\s\S]*?"\/deposit\/bsv-pending"/);
  assert.match(src, /router\.use\(\(req, res, next\) => \{[\s\S]*?path !== "\/deposit" && !path\.startsWith\("\/deposit\/"\)[\s\S]*?LEGACY_DEPOSIT_READ_PATHS\.has\(path\)[\s\S]*?EXCHANGE_DEPOSITS_DISABLED/);
  assert.match(src, /router\.get\("\/deposit\/history"/);
  assert.match(src, /router\.get\("\/deposit\/bsv-pending"/);
});

test("wallet transfer sheet does not expose exchange-account deposits", async () => {
  const src = await read(withdrawSheetPath);

  assert.doesNotMatch(src, /initialTab\?:\s*"deposit"/);
  assert.doesNotMatch(src, /visibleTabs\?:\s*\("deposit"/);
  assert.doesNotMatch(src, /\{\s*key:\s*"deposit",\s*label:\s*"Deposit"/);
  assert.match(src, /Exchange-account top-ups are disabled/);
});

test("mobile receive flow only displays the connected wallet address", async () => {
  const src = await read(mobileCoinWalletPath);

  assert.doesNotMatch(src, /\/deposit\/(?:address|bitcoin-address|solana-address|altchain-address)/);
  assert.match(src, /return networkMatches \? address : undefined/);
  assert.match(src, /It does not issue exchange deposit addresses/);
  assert.match(src, /not credited to an OrahDEX exchange balance/);
});

test("trading screens do not recommend exchange-account top-ups", async () => {
  const [mobile, desktop] = await Promise.all([
    read(mobileTradePath),
    read(orderFormPath),
  ]);

  assert.doesNotMatch(mobile, /Deposit funds to your OrahDEX trading balance|deposit on-chain|deposit to trade on the order book/i);
  assert.doesNotMatch(mobile, /fundingSheetOpen|setFundingSheetOpen/);
  assert.match(mobile, /href=\{coinWalletHref\}/);
  assert.match(mobile, /Exchange-account top-ups are disabled/);
  assert.match(desktop, /Exchange deposits are not supported/);
});

test("funding verifier rejects external funding outright; dead proof branches deleted", async () => {
  const src = await read(fundingVerifierPath);

  assert.match(src, /params\.walletSource === "external"/);
  assert.match(src, /code:\s+"WALLET_SETTLEMENT_UNAVAILABLE"/);
  // Signature-length, UTXO-existence and RPC-balance "proof" branches are
  // gone, so removing the entry guard cannot restore them.
  assert.doesNotMatch(src, /FUNDING_PROOF_REQUIRED|CHAIN_ID_REQUIRED|fetchUtxoValue|createPublicClient|11155111/);
});

test("withdrawals router is mounted before trade router", async () => {
  const src = await read(routesIndexPath);

  const withdrawalsPos = src.indexOf("router.use(withdrawalsRouter);");
  const tradePos = src.indexOf("router.use(tradeRouter);");

  assert.notEqual(withdrawalsPos, -1, "withdrawals router mount not found");
  assert.notEqual(tradePos, -1, "trade router mount not found");
  assert.ok(withdrawalsPos < tradePos, "withdrawals router should be mounted before trade router");
});

test("admin auth uses timing-safe token checks", async () => {
  const src = await read(adminAuthPath);

  assert.match(src, /timingSafeEqual/);
  assert.match(src, /function hasMatchingAdminToken/);
});

test("admin API is private by default except for login and challenge routes", async () => {
  const [src, policySrc] = await Promise.all([
    read(adminRoutesPath),
    read(path.join(__dirname, "..", "src", "middleware", "adminPolicy.mjs")),
  ]);
  const guardIndex = src.indexOf("router.use((req, res, next) => {");
  const firstAdminRouteIndex = src.indexOf('router.get("/security-vault"');

  assert.notEqual(guardIndex, -1, "admin router-wide authentication guard exists");
  assert.notEqual(firstAdminRouteIndex, -1, "first admin route exists");
  assert.ok(guardIndex < firstAdminRouteIndex, "router-wide guard runs before admin handlers");
  const guard = src.slice(guardIndex, firstAdminRouteIndex);
  assert.match(guard, /requireAdminToken\(req, res, \(\) => \{/, "guard requires an admin token");
  assert.match(guard, /if \(!session\)[\s\S]*?res\.status\(401\)/, "guard refuses requests without a session");
  assert.match(guard, /canAdminSessionAccess\(session, requiredPermission\)[\s\S]*?res\.status\(403\)/, "guard refuses sessions without the required permission");
  assert.match(src, /isPublicAdminAuthRoute\(req\.method, req\.path\)/);
  assert.match(policySrc, /"POST \/auth"/);
  assert.match(policySrc, /"POST \/auth\/totp"/);
  assert.match(policySrc, /"POST \/auth\/wallet-challenge"/);
  assert.match(policySrc, /"POST \/auth\/wallet"/);
  assert.doesNotMatch(policySrc, /"GET \/security-vault"/);
  assert.doesNotMatch(policySrc, /"POST \/security-vault\/regenerate-bsv"/);
});

test("admin session revocation requires re-authentication and clears persisted tokens", async () => {
  const [routesSrc, authSrc, pageSrc] = await Promise.all([
    read(adminRoutesPath),
    read(adminAuthPath),
    read(adminSecuritySettingsPath),
  ]);
  const route = routesSrc.match(/router\.post\("\/auth\/revoke-all"[\s\S]*?\n\}\);/)?.[0];

  assert.ok(route, "bulk admin session revocation route exists");
  assert.match(route, /REVOKE_ALL_ADMIN_SESSIONS/);
  assert.match(route, /await credentialEquals\(password, expectedPassword\)/);
  assert.match(route, /consumeAdminTotpCode/);
  assert.match(route, /await revokeAllAdminTokens\(\)/);
  assert.match(authSrc, /export async function revokeAllAdminTokens/);
  assert.match(authSrc, /\.delete\(platformSettingsTable\)[\s\S]*?TOKEN_PREFIX/);
  assert.match(authSrc, /async function verifyPersistedAdminToken/);
  assert.match(authSrc, /The database row is authoritative/);
  assert.match(authSrc, /await verifyPersistedAdminToken\(tokenHash\)/);
  assert.match(authSrc, /Admin session verification is temporarily unavailable/);
  assert.match(pageSrc, /Revoke all administrator sessions/);
  assert.match(pageSrc, /revokeAllAdminSessions/);
  assert.match(pageSrc, /Clear all/);
});

test("admin integration secrets are not returned to the browser", async () => {
  const [routesSrc, pageSrc] = await Promise.all([
    read(adminRoutesPath),
    read(adminIntegrationsPath),
  ]);
  const getRoute = routesSrc.match(/router\.get\("\/integrations"[\s\S]*?\n\}\);/)?.[0];
  const saveRoute = routesSrc.match(/router\.put\("\/integrations"[\s\S]*?\n\}\);/)?.[0];

  assert.ok(getRoute, "integration settings GET route exists");
  assert.ok(saveRoute, "integration settings PUT route exists");
  assert.match(getRoute, /SECRET_INTEGRATION_KEYS/);
  assert.match(getRoute, /configuredSecrets/);
  assert.match(getRoute, /result\[key\] = ""/);
  assert.match(getRoute, /Cache-Control", "no-store"/);
  assert.match(saveRoute, /value\.trim\(\)\.length === 0/);
  assert.match(saveRoute, /clearKeys/);
  assert.match(pageSrc, /Never retain a secret returned by an older API version/);
  assert.match(pageSrc, /Remove saved value on Save All/);
});

test("manual address linking is watch-only and never submits private keys", async () => {
  const [component, route] = await Promise.all([
    read(manualImportSheetPath),
    read(path.join(__dirname, "..", "src", "routes", "wallet.ts")),
  ]);
  assert.match(component, /Watch-only:/);
  assert.match(component, /Connect a supported wallet to sign transactions/);
  assert.doesNotMatch(component, /privateKey|derive-from-key|API_BASE/);
  assert.doesNotMatch(component, /console\.(?:log|warn|error)/);
  assert.doesNotMatch(route, /router\.post\("\/derive-from-key"/);
});

test("passkey cloud backups require a signed one-time challenge", async () => {
  const [routes, client, verifier] = await Promise.all([
    read(routesIndexPath),
    read(passkeyWalletPath),
    read(path.join(__dirname, "..", "src", "lib", "passkeyAssertion.ts")),
  ]);
  const legacyGet = routes.match(/router\.get\("\/passkey\/backup\/:credentialId"[\s\S]*?\n\}\);/)?.[0];
  const saveRoute = routes.match(/router\.post\("\/passkey\/backup",[\s\S]*?\n\}\);/)?.[0];
  const restoreRoute = routes.match(/router\.post\("\/passkey\/backup\/restore",[\s\S]*?\n\}\);/)?.[0];
  assert.ok(legacyGet && legacyGet.includes("status(410)"));
  assert.ok(saveRoute && saveRoute.includes("verifyPasskeyBackupAssertion"));
  assert.ok(saveRoute?.includes("credential ID already has a legacy backup"));
  assert.ok(restoreRoute && restoreRoute.includes("verifyPasskeyBackupAssertion"));
  assert.match(routes, /pk_bk2:/);
  assert.match(routes, /encryptedKey\.startsWith\("prf2:"\)/);
  assert.match(verifier, /authenticatorData\.subarray\(0, 32\)/);
  assert.match(verifier, /\(flags & 0x04\) === 0/);
  assert.match(client, /\/passkey\/backup\/restore/);
  assert.doesNotMatch(client, /\/passkey\/backup\/\$\{encodeURIComponent\(credentialId\)\}/);
});

test("integration and notification secrets are encrypted on write and masked on read", async () => {
  const [adminRoutes, supportRoutes, supportUi, secrets] = await Promise.all([
    read(adminRoutesPath),
    read(supportRoutesPath),
    read(supportSettingsPath),
    read(platformSecretsPath),
  ]);
  assert.match(adminRoutes, /encryptPlatformSecret\(key, value\.trim\(\)\)/);
  assert.match(supportRoutes, /requireAdminToken/);
  assert.match(supportRoutes, /settings\[key\] = ""/);
  assert.match(supportRoutes, /encryptPlatformSecret\(key, String\(body\[key\]\)\.trim\(\)\)/);
  assert.match(supportUi, /Saved securely — enter a replacement or leave blank/);
  assert.match(secrets, /PLATFORM_SECRETS_ENCRYPTION_KEY_NEXT/);
  assert.match(secrets, /decryptPlatformSecret/);
});

test("server-held wallet roles use separate versioned authenticated-encryption keys", async () => {
  const [evm, hot, bsv, htlc, generic] = await Promise.all([
    read(internalEvmWalletPath),
    read(exchangeHotWalletPath),
    read(path.join(__dirname, "..", "src", "lib", "bsvWallet.ts")),
    read(evmHtlcPath),
    read(path.join(__dirname, "..", "src", "lib", "serverSecretEncryption.ts")),
  ]);
  assert.match(evm, /EVM_WALLET_ENCRYPTION_KEY/);
  assert.match(hot, /EXCHANGE_HOT_WALLET_ENCRYPTION_KEY/);
  assert.match(bsv, /BSV_SETTLEMENT_ENCRYPTION_KEY/);
  assert.match(htlc, /EVM_HTLC_SECRET_ENCRYPTION_KEY/);
  assert.match(generic, /aes-256-gcm/);
  assert.match(generic, /setAAD/);
  assert.match(generic, /keyId/);
});

test("admin key panels never return or render private wallet keys", async () => {
  const [routesSrc, pageSrc] = await Promise.all([
    read(adminRoutesPath),
    read(adminSecuritySettingsPath),
  ]);
  const vaultRoute = routesSrc.match(/router\.get\("\/security-vault"[\s\S]*?\n\}\);/)?.[0];
  const totpSetupRoute = routesSrc.match(/router\.get\("\/auth\/totp-uri"[\s\S]*?\n\}\);/)?.[0];

  assert.ok(vaultRoute, "security vault route exists");
  assert.ok(totpSetupRoute, "TOTP enrollment route exists");
  assert.match(vaultRoute, /Cache-Control", "no-store"/);
  assert.doesNotMatch(vaultRoute, /\bwif\s*:|\bprivKeyHex\s*:|\btotpSecret\s*:/);
  assert.doesNotMatch(pageSrc, /vault\.bsvWallet\.(?:wif|privKeyHex)|vault\.totpSecret/);
  assert.match(totpSetupRoute, /isAdminTotpEnabled\(\)/);
  assert.match(totpSetupRoute, /status\(409\)/);
});

test("admin setup guide masks stored credentials while showing configured status", async () => {
  const src = await read(adminSetupGuidePath);

  assert.match(src, /HIDDEN_INTEGRATION_KEYS/);
  assert.match(src, /Configured; the saved value is hidden/);
  assert.match(src, /_configuredSecrets/);
  assert.match(src, /if \(source === "int" && HIDDEN_INTEGRATION_KEYS\.has\(k\)\) return ""/);
});

test("admin password comparison is safe for unequal input lengths", async () => {
  const src = await read(adminRoutesPath);

  assert.match(src, /await credentialEquals\(password, validPassword\)/);
  assert.doesNotMatch(src, /createHash\("sha256"\)\.update\(password\)/);
  assert.match(src, /typeof email === "string" && email\.trim\(\)/);
});

test("admin TOTP login requires a short-lived first-factor challenge", async () => {
  const src = await read(adminRoutesPath);
  const totpRoute = src.match(/router\.post\("\/auth\/totp",[\s\S]*?\n\}\);/)?.[0];

  assert.ok(totpRoute, "TOTP login route exists");
  assert.match(src, /requiresTotp: true[\s\S]*challengeId/);
  assert.match(totpRoute, /pendingTotpChallenges\.get\(challengeId\)/);
  assert.match(totpRoute, /challenge\.expiresAt < Date\.now\(\)/);
  assert.ok(
    totpRoute.indexOf("pendingTotpChallenges.get") < totpRoute.indexOf("tryGenerateAdminToken"),
    "a session is issued only after a valid challenge is found",
  );
});

test("admin logout revokes only the current session", async () => {
  const [routesSrc, authSrc] = await Promise.all([read(adminRoutesPath), read(adminAuthPath)]);
  const logoutRoute = routesSrc.match(/router\.post\("\/auth\/logout"[\s\S]*?\n\}\);/)?.[0];

  assert.ok(logoutRoute, "admin logout route exists");
  assert.match(logoutRoute, /revokeAdminToken/);
  assert.doesNotMatch(logoutRoute, /revokeAllAdminTokens/);
  assert.match(authSrc, /export async function revokeAdminToken\(token: string\)/);
});

test("admin login does not display or calculate the active TOTP code", async () => {
  const src = await read(adminLoginPath);

  assert.doesNotMatch(src, /generateTOTP|previewCode|auth\/totp-uri/);
  assert.match(src, /verifyTotp\(totpCode\)/);
});

test("EVM webhook rejects requests when HMAC secret is missing", async () => {
  const src = await read(evmWebhookRouterPath);

  assert.match(src, /EVM_WEBHOOK_SECRET not set — rejecting webhook request/);
  assert.doesNotMatch(src, /EVM_WEBHOOK_SECRET not set — skipping HMAC verification/);
  assert.match(src, /if \(!secret\) \{[\s\S]*return false;\n  \}/);
});

test("wallet encryption requires configured secrets and has no hard-coded fallback", async () => {
  const [depositSrc, internalSrc, hotWalletSrc, bsvWalletSrc] = await Promise.all([
    read(depositAddressesPath),
    read(internalEvmWalletPath),
    read(exchangeHotWalletPath),
    read(path.join(__dirname, "..", "src", "lib", "internalBsvWallet.ts")),
  ]);

  for (const src of [depositSrc, internalSrc, hotWalletSrc, bsvWalletSrc]) {
    assert.doesNotMatch(src, /orahdex-internal-evm-fallback-key-32bytes!/);
  }
  assert.match(internalSrc, /getRequiredEnv\("EVM_WALLET_SECRET"/);
  assert.match(hotWalletSrc, /getRequiredEnv\("EVM_WALLET_SECRET"/);
  assert.match(bsvWalletSrc, /process\.env\.BSV_WALLET_SECRET\?\.trim\(\)/);
  assert.doesNotMatch(bsvWalletSrc, /orahdex-internal-bsv-fallback-key-32bytes!/);
  assert.match(depositSrc, /process\.env\.EVM_WALLET_SECRET/);
});

test("BSV wallet migration verifies records and requires explicit admin confirmation", async () => {
  const [walletSrc, cryptoSrc, adminSrc, securityUiSrc] = await Promise.all([
    read(path.join(__dirname, "..", "src", "lib", "internalBsvWallet.ts")),
    read(path.join(__dirname, "..", "src", "lib", "bsvWalletCrypto.mjs")),
    read(path.join(__dirname, "..", "src", "routes", "admin.ts")),
    read(path.join(__dirname, "../../bsv-dex/src/pages/admin/SecuritySettings.tsx")),
  ]);
  const verificationRoute = adminSrc.match(
    /router\.get\("\/security-vault\/bsv-wallet-encryption-check"[\s\S]*?\n\}\);/,
  )?.[0];
  const migrationRoute = adminSrc.match(
    /router\.post\("\/security-vault\/bsv-wallet-encryption-migrate"[\s\S]*?\n\}\);/,
  )?.[0];

  assert.match(walletSrc, /export async function preflightStoredBsvWalletReencryption/);
  assert.match(walletSrc, /LOCK TABLE internal_bsv_wallets IN SHARE ROW EXCLUSIVE MODE/);
  assert.match(walletSrc, /await client\.query\("ROLLBACK"\)/);
  assert.match(cryptoSrc, /privateKeyMatchesBsvAddress/);
  assert.match(cryptoSrc, /prepareBsvWalletReencryption/);
  assert.ok(verificationRoute, "admin verification endpoint exists");
  assert.match(verificationRoute, /preflightStoredBsvWalletReencryption/);
  assert.doesNotMatch(verificationRoute, /privateKeyHex|encrypted_key|\.wif/);
  assert.ok(migrationRoute, "admin migration endpoint exists");
  assert.match(migrationRoute, /MIGRATE_BSV_WALLET_ENCRYPTION/);
  assert.match(migrationRoute, /recoveryConfirmed !== true/);
  assert.match(migrationRoute, /migrateStoredBsvWalletEncryption/);
  assert.doesNotMatch(migrationRoute, /privateKeyHex|encrypted_key|\.wif/);
  assert.match(securityUiSrc, /Run read-only preflight/);
  assert.match(securityUiSrc, /MIGRATE_BSV_WALLET_ENCRYPTION/);
  assert.match(securityUiSrc, /Private keys never leave the server/);
});

test("hot-wallet generator cannot create or print private keys", async () => {
  const src = await read(hotWalletGeneratorPath);

  assert.match(src, /intentionally disabled/);
  assert.match(src, /process\.exitCode = 1/);
  assert.doesNotMatch(src, /randomBytes|generatePrivateKey|privateKey\s*=/);
});

test("advanced order workers stay disabled until signed funding is supported", async () => {
  const src = await read(advancedOrderEnginePath);
  const startup = src.match(/export function startAdvancedOrderEngines\(\): void \{[\s\S]*?\n\}/)?.[0];

  assert.ok(startup, "advanced-order startup function exists");
  assert.match(startup, /remain disabled until strategies have signed, funded wallet authorization/);
  assert.doesNotMatch(startup, /guardedInterval|setInterval|runTwapEngine|runIcebergEngine/);
});

test("futures mutations fail closed and NFT routes can be disabled", async () => {
  const [futuresSrc, nftSrc] = await Promise.all([read(futuresPath), read(nftPath)]);

  assert.match(futuresSrc, /FUTURES_SETTLEMENT_UNAVAILABLE/);
  assert.match(nftSrc, /process\.env\.NFT_ENABLED === "false"/);
});

test("Ethereum orderbook orders require confirmed escrow proof and settlement pairing", async () => {
  const [ordersSrc, escrowSrc] = await Promise.all([
    read(ordersPath),
    read(path.join(__dirname, "..", "src", "lib", "evmOrderbookEscrow.ts")),
  ]);

  assert.match(ordersSrc, /router\.get\("\/orders\/evm-settlement\/config"/);
  assert.match(ordersSrc, /verifyEvmOrderLock\(\{/);
  assert.match(ordersSrc, /ORDERBOOK_LOCK_REQUIRED/);
  assert.match(ordersSrc, /ledgerOnly:\s*walletSource\s*===\s*"external"\s*&&\s*networkType\s*===\s*"evm"/);
  assert.match(ordersSrc, /candidateClaimsOrderbookEscrow !== Boolean\(incomingOrderbookFunding\)/);
  assert.match(ordersSrc, /settleEvmOrderFill\(\{/);
  assert.match(ordersSrc, /verifyEvmOrderbookCancelTx\(\{/);
  assert.match(escrowSrc, /MIN_CONFIRMATIONS/);
  assert.match(escrowSrc, /OrderOpened/);
  // E08: cancel proof only for configured/legacy-registered escrows;
  // a malformed legacy registry entry fails closed.
  assert.match(escrowSrc, /!approved\.includes\(params\.escrowAddress\.toLowerCase\(\)\)/);
  assert.match(escrowSrc, /Legacy escrow registry contains a malformed address/);
});

test("EVM relayer preflight is production-only and never returns private keys", async () => {
  const [escrowSrc, adminSrc, securityUiSrc] = await Promise.all([
    read(path.join(__dirname, "..", "src", "lib", "evmOrderbookEscrow.ts")),
    read(path.join(__dirname, "..", "src", "routes", "admin.ts")),
    read(path.join(__dirname, "../../bsv-dex/src/pages/admin/SecuritySettings.tsx")),
  ]);
  const preflight = escrowSrc.match(/export async function getEvmOrderbookRelayerPreflight\(\)[\s\S]*?\n\}/)?.[0];

  assert.ok(preflight, "read-only EVM relayer preflight exists");
  assert.match(preflight, /process\.env\.NODE_ENV !== "production"/);
  assert.match(preflight, /EVM_ORDERBOOK_RELAYER_KEY_NEXT/);
  assert.match(preflight, /transactionSent: false/);
  assert.doesNotMatch(preflight, /privateKey:\s*key|rawKey|secretValue/);
  assert.match(adminSrc, /router\.get\("\/security-vault\/evm-orderbook-relayer-preflight"/);
  assert.match(securityUiSrc, /Check production relayer readiness/);
  assert.match(securityUiSrc, /Private keys are never returned/);
  assert.match(securityUiSrc, /never activates the staged key/);
});

test("admin security vault lists secret presence only and never returns secret values", async () => {
  const [adminSrc, securityUiSrc] = await Promise.all([
    read(path.join(__dirname, "..", "src", "routes", "admin.ts")),
    read(path.join(__dirname, "../../bsv-dex/src/pages/admin/SecuritySettings.tsx")),
  ]);
  const catalog = adminSrc.match(/const ENVIRONMENT_SECRET_CATALOG = \[[\s\S]*?\] as const;/)?.[0];
  const vaultRoute = adminSrc.match(/router\.get\("\/security-vault"[\s\S]*?\n\}\);/)?.[0];

  assert.ok(catalog, "server-side secret inventory catalog exists");
  assert.ok(vaultRoute, "admin security vault endpoint exists");
  assert.match(vaultRoute, /environmentSecrets:\s*ENVIRONMENT_SECRET_CATALOG\.map/);
  assert.match(vaultRoute, /configured:\s*Boolean\(process\.env\[name\]\?\.trim\(\)\)/);
  assert.doesNotMatch(vaultRoute, /value:\s*process\.env|secretValue|privateKey/);
  assert.match(securityUiSrc, /Server Secret Inventory/);
  assert.match(securityUiSrc, /Secret values are never shown/);
  assert.match(securityUiSrc, /cannot change Replit Secrets/);
});

test("withdrawal history and notification reads require single-use wallet proofs", async () => {
  const [withdrawalsSrc, routesSrc, socialSrc] = await Promise.all([
    read(withdrawalPath),
    read(routesIndexPath),
    read(socialNftPath),
  ]);

  assert.match(withdrawalsSrc, /verifyWalletRequestProof/);
  assert.match(withdrawalsSrc, /resource:\s*"withdrawal-history"/);
  assert.doesNotMatch(withdrawalsSrc, /x-wallet-address[\s\S]{0,120}===\s*paramWallet/);
  assert.match(routesSrc, /verifyWalletRequestProof[\s\S]*resource:\s*"notifications"/);
  assert.match(socialSrc, /verifyWalletRequestProof[\s\S]*resource:\s*"social-notifications"/);
});

test("personal API-key CRUD is wallet-authorized and reveals raw keys only at creation", async () => {
  const [routesSrc, serviceSrc, challengeSrc, uiSrc] = await Promise.all([
    read(routesIndexPath),
    read(personalApiKeysPath),
    read(walletRequestAuthPath),
    read(userApiKeysPath),
  ]);
  assert.match(routesSrc, /router\.get\("\/user\/api-keys"/);
  assert.match(routesSrc, /router\.post\("\/user\/api-keys"/);
  assert.match(routesSrc, /router\.delete\("\/user\/api-keys\/:id"/);
  assert.match(routesSrc, /resource:\s*"personal-api-keys"/);
  assert.match(routesSrc, /personalApiKeyRequestContext/);
  assert.match(challengeSrc, /DELETE FROM platform_settings[\s\S]*RETURNING value/);
  assert.match(challengeSrc, /stored\.context !== params\.context/);
  assert.match(serviceSrc, /createHash\("sha256"\)/);
  assert.match(serviceSrc, /keyHash:\s*hashPersonalApiKey\(key\)/);
  assert.doesNotMatch(serviceSrc, /key:\s*key,/);
  assert.match(serviceSrc, /keyPreview/);
  assert.match(uiSrc, /oneTimeReveal/);
  assert.match(uiSrc, /Shown once/);
  assert.doesNotMatch(uiSrc, /queryFn:\s*async\s*\(\)\s*=>\s*\[\]/);
});

test("personal API keys enforce scopes, owner matching, and durable per-key limits", async () => {
  const [authSrc, serviceSrc, ordersSrc, withdrawalsSrc] = await Promise.all([
    read(apiKeyAuthPath),
    read(personalApiKeysPath),
    read(ordersPath),
    read(withdrawalPath),
  ]);
  assert.match(authSrc, /authenticatePersonalApiKey/);
  assert.match(authSrc, /checkPersonalApiKeyScope/);
  assert.match(authSrc, /sameWalletAddress/);
  assert.match(authSrc, /status\(429\)/);
  assert.match(authSrc, /\/api\/orders/);
  assert.match(serviceSrc, /rate_window_calls = CASE/);
  assert.match(serviceSrc, /WHERE key_hash = \$1 AND status = 'active'/);
  assert.match(ordersSrc, /verifyWalletMessageSignature\(/);
  assert.match(withdrawalsSrc, /verifyWithdrawSignature|verifyBsvWithdrawSignature|verifySolWithdrawSignature/);
});

test("withdrawal signatures bind the account, asset, amount, network and recipient", async () => {
  const [authSrc, routeSrc, sheetSrc] = await Promise.all([
    read(walletAuthPath), read(withdrawalPath), read(withdrawSheetPath),
  ]);
  assert.match(routeSrc, /asset, amount, network and recipient are required/);
  assert.equal(
    (authSrc.match(/assertWithdrawChallengeFields\(stored\.fields, fields\)/g) ?? []).length,
    3,
    "all three wallet types must compare the signed fields",
  );
  assert.match(sheetSrc, /asset:     wAsset,/);
  assert.match(sheetSrc, /amount:\s+nonEvmSendAmount\.trim\(\),/);
  assert.match(routeSrc, /typeof amount !== "string"/);
  assert.match(sheetSrc, /network:   requestNetwork,/);
  assert.match(sheetSrc, /\.\.\.challengeFields/);
});

test("withdrawal operator scripts are hard-disabled after wallet rotation", async () => {
  const [retrySrc, manualSrc] = await Promise.all([
    read(withdrawalRetryScriptPath),
    read(manualWithdrawalScriptPath),
  ]);
  // Both scripts targeted the compromised former treasury. They must stay
  // inert stubs: no database, processor, balance, or wallet wiring at all.
  for (const src of [retrySrc, manualSrc]) {
    assert.match(src, /DISABLED/);
    assert.match(src, /hard-disabled after the treasury/);
    assert.doesNotMatch(src, /processWithdrawal\(|withdrawalProcessor\.js|from "@workspace\/db"|from "pg"/);
    assert.doesNotMatch(src, /DATABASE_URL|user_balances|withdrawal_requests/);
    assert.doesNotMatch(src, /0x[0-9a-fA-F]{40}/);
    assert.doesNotMatch(src, /parseFloat/);
  }
  assert.match(retrySrc, /throw new Error\(/);
  assert.match(manualSrc, /throw new Error\(DISABLED_MESSAGE\)/);
});

test("legacy API keys are hashed off the event loop", async () => {
  const [authSrc, hashSrc, adminSrc] = await Promise.all([
    read(apiKeyAuthPath), read(apiKeyHashPath), read(adminRoutesPath),
  ]);
  assert.doesNotMatch(authSrc, /scryptSync/);
  assert.match(authSrc, /await apiKeyHash\(presented\)/);
  assert.match(authSrc, /findMatchByHash\(keys, presentedHash\)/);
  assert.doesNotMatch(hashSrc, /scryptSync/);
  assert.match(hashSrc, /await scryptAsync/);
  assert.match(adminSrc, /keyHash: await apiKeyHash\(key\)/);
});

test("wallet authorization preserves case-sensitive addresses and binds key-creation details", async () => {
  const challengeSrc = await read(walletRequestAuthPath);
  assert.match(challengeSrc, /return \/\^0x\[0-9a-fA-F\]\{40\}\$\/\.test\(trimmed\) \? trimmed\.toLowerCase\(\) : trimmed/);
  assert.match(challengeSrc, /Request: \$\{params\.context\}/);
  assert.match(challengeSrc, /resourceId/);
  assert.match(challengeSrc, /personal-api-keys/);
});

test("public transaction relays are disabled instead of proxying or fabricating broadcasts", async () => {
  const [routesSrc, v1Src] = await Promise.all([read(routesIndexPath), read(v1RoutesPath)]);
  assert.match(routesSrc, /router\.post\("\/bsv\/broadcast", \(_req, res\) => \{\s*res\.status\(410\)/);
  assert.match(v1Src, /router\.post\("\/tx\/broadcast", \(_req, res\) => \{\s*res\.status\(410\)/);
  assert.doesNotMatch(v1Src, /mockHash/);
  assert.doesNotMatch(v1Src, /arcBroadcast/);
});

test("admin sessions are hashed, capped, and fail closed if persistence fails", async () => {
  const src = await read(adminAuthPath);
  assert.match(src, /TOKEN_PREFIX = "admin_session_hash:"/);
  assert.match(src, /hashToken\(token\)/);
  assert.match(src, /MAX_ADMIN_SESSIONS/);
  assert.match(src, /sessionVersion:\s*ADMIN_SESSION_VERSION/);
  assert.match(src, /row\.key\.startsWith\(LEGACY_TOKEN_PREFIX\)[\s\S]*?db\.delete/);
  assert.match(src, /Unable to persist the admin session/);
  assert.doesNotMatch(src, /values\(\{ key: `\$\{LEGACY_TOKEN_PREFIX\}\$\{token\}`/);
});

test("third-party paymail fetches pin public DNS results and reject redirects/private IPs", async () => {
  const src = await read(safeFetchPath);
  assert.match(src, /await lookup\(hostname, \{ all: true, verbatim: true \}\)/);
  assert.match(src, /addresses\.some\(\(a\) => !isPublicAddress/);
  assert.match(src, /callback\(null, selected\.address, selected\.family\)/);
  assert.match(src, /Redirects are not followed/);
  assert.match(src, /169\.254\.0\.0\/16/);
  assert.match(src, /fc00::\/7/);
  assert.match(src, /normalized\.startsWith\("::ffff:"\)/);
  assert.match(src, /maxBytes = options\.maxBytes \?\? 64 \* 1024/);
});

test("email and payment webhooks fail closed without verification secrets", async () => {
  const credentialComparePath = path.join(__dirname, "..", "src", "lib", "credentialCompare.mjs");
  const [routesSrc, webhookSrc, compareSrc] = await Promise.all([
    read(routesIndexPath),
    read(webhookHandlersPath),
    read(credentialComparePath),
  ]);
  assert.match(routesSrc, /EMAIL_INBOUND_WEBHOOK_SECRET/);
  assert.match(routesSrc, /if \(!webhookSecret\)/);
  // Supplied secret is compared via the shared constant-time helper, which
  // itself fails closed on non-string/empty input (no plain hash compare).
  assert.match(routesSrc, /if \(!\(await credentialEquals\(suppliedSecret, webhookSecret\)\)\)/);
  assert.match(compareSrc, /typeof presented !== "string" \|\| typeof expected !== "string"\) return false/);
  assert.match(compareSrc, /if \(!presented \|\| !expected\) return false/);
  assert.match(webhookSrc, /STRIPE_WEBHOOK_SECRET is required/);
  assert.doesNotMatch(webhookSrc, /NODE_ENV !== "production"[\s\S]{0,160}fulfillOrder/);
});

test("passkey transfer codes are hashed, short-lived, one-time POST secrets", async () => {
  const [routesSrc, clientSrc] = await Promise.all([read(routesIndexPath), read(path.join(__dirname, "..", "..", "bsv-dex", "src", "lib", "passkeyWallet.ts"))]);
  assert.match(routesSrc, /while \(code\.length < 12\)/);
  assert.match(routesSrc, /pk_tc:\$\{codeHash\}/);
  assert.match(routesSrc, /DELETE FROM platform_settings WHERE key = \$1 RETURNING value/);
  assert.match(routesSrc, /passkey\/transfer\/redeem/);
  assert.match(routesSrc, /2 \* 60 \* 1000/);
  assert.match(clientSrc, /12-char one-time code valid for 2 min/);
  assert.match(routesSrc, /router\.get\("\/passkey\/transfer\/:code",[\s\S]*?res\.status\(410\)/);
});

test("admin email content is isolated from the app origin", async () => {
  const emailSrc = await read(emailInboxPath);
  assert.match(emailSrc, /sandbox=""|sandbox=\{\s*""\s*\}/);
  assert.doesNotMatch(emailSrc, /sandbox="allow-same-origin/);
});

test("legacy HTLC deployment is blocked and new sessions retain a reveal safety margin", async () => {
  const [deploySrc, htlcSrc] = await Promise.all([read(htlcDeployPath), read(evmHtlcPath)]);
  assert.match(deploySrc, /Deployment blocked: contracts\/OrahDEXHTLC\.sol is the legacy keccak256 variant/);
  assert.match(htlcSrc, /BUYER_TIMELOCK_SECS\s*<=\s*SELLER_TIMELOCK_SECS\s*\+\s*HTLC_REVEAL_SAFETY_MARGIN_SECS/);
  assert.match(htlcSrc, /seller leg reveals first/);
  assert.match(htlcSrc, /export function isSafeHtlcRevealWindow/);
  assert.match(htlcSrc, /buyerTimelockUnix > nowUnix \+ 2 \* HTLC_REVEAL_SAFETY_MARGIN_SECS/);
  assert.match(htlcSrc, /refusing reveal because the paired lock window violates the required safety margin/);
});

test("Git automation requires an interactive explicit push confirmation", async () => {
  const root = path.join(__dirname, "..", "..", "..");
  const scripts = await Promise.all(["push.sh", "update-readme.sh", "remove-agents-from-git.sh", "remove-canvas-assets.sh"]
    .map((name) => read(path.join(root, name))));
  for (const src of scripts) {
    assert.match(src, /ORAHDEX_CONFIRM_GIT_PUSH/);
    assert.match(src, /PUSH TO ORIGIN MAIN/);
    assert.match(src, /git push origin Main/);
  }
  const ignore = await read(gitignorePath);
  assert.match(ignore, /backups\//);
  assert.match(ignore, /\*\.sql\.gz/);
});

test("internal admin metadata and authentication state have bounded capacity", async () => {
  const [adminSrc, adminChallengeSrc, rateLimitSrc, walletAuthSrc, boundedMapSrc] = await Promise.all([
    read(adminRoutesPath),
    read(path.join(__dirname, "..", "src", "lib", "adminWalletChallengeStore.ts")),
    read(adminAuthRateLimitPath),
    read(path.join(__dirname, "..", "src", "lib", "walletAuth.ts")),
    read(path.join(__dirname, "..", "src", "lib", "boundedMap.ts")),
  ]);
  assert.match(adminSrc, /new AdminWalletChallengeStore\(\)/);
  assert.match(adminSrc, /pendingNonces\.forWallet\(address, getClientIp\(req\)\)/);
  assert.match(adminSrc, /pendingNonces\.consume\(matchedNonce, address\)/);
  assert.match(adminChallengeSrc, /DEFAULT_MAX_ENTRIES = 10_000/);
  assert.match(adminChallengeSrc, /DEFAULT_MAX_PER_WALLET = 20/);
  assert.match(adminChallengeSrc, /this\.#entries\.size >= this\.#maxEntries/);
  assert.match(adminSrc, /adminAuthRateLimiter\.check/);
  assert.doesNotMatch(adminSrc, /AUTH_ACCOUNT_MAX_FAILURES|ADMIN_ACCOUNT_BUCKET/);
  assert.match(rateLimitSrc, /MAX_AUTH_BUCKETS/);
  assert.match(rateLimitSrc, /this\.buckets\.get\(ip\)/);
  assert.match(walletAuthSrc, /new BoundedMap<string, WithdrawNonce>\(10_000\)/);
  assert.match(walletAuthSrc, /new BoundedMap<string, TradeNonce>\(10_000\)/);
  assert.match(boundedMapSrc, /this\.size >= this\.maxEntries/);
});

test("public health reports real worker states and does not call an empty registry healthy", async () => {
  const [src, monitorSrc] = await Promise.all([read(healthHandlerPath), read(selfHealingPath)]);
  assert.match(src, /getHealthReport\(\)\.map/);
  assert.doesNotMatch(src, /getAiProviderHealth/);
  assert.match(src, /services\.length === 0[\s\S]*?"unknown"/);
  assert.match(src, /status,\s*build: buildIdentity\(process\.env\),\s*uptime:[\s\S]*services,\s*alerts/);
  assert.match(monitorSrc, /if \(!e\.lastRunAt\)[\s\S]*?status = "starting"/);
  assert.doesNotMatch(src, /anyCriticalDead/);
});

test("status page shows current checks without fabricated historical uptime", async () => {
  const src = await read(statusPagePath);
  assert.match(src, /historical uptime is not tracked/);
  assert.match(src, /health\.status === "unknown"/);
  assert.doesNotMatch(src, /generateBars|calcUptime|% uptime|< 30 DAYS AGO/);
});

test("candle caches are bounded and symbols/payloads are validated", async () => {
  const candleSrc = await read(candleFetcherPath);
  assert.match(candleSrc, /HISTORY_CACHE_MAX_ENTRIES = 24/);
  assert.match(candleSrc, /setHistoryCache\(cacheKey/);
  assert.match(candleSrc, /coingeckoOhlcCache = new BoundedMap/);
  assert.match(candleSrc, /candleRefreshBackoff = new BoundedMap/);
});

test("public chat storage is bounded and privileged channels require server auth", async () => {
  const [chatSrc, supportUi] = await Promise.all([read(chatRoutesPath), read(supportSettingsPath)]);
  assert.match(chatSrc, /new BoundedMap<ChannelId, ChatMessage\[\]>\(MAX_CHAT_CHANNELS\)/);
  assert.match(chatSrc, /normalizeChannel/);
  assert.match(chatSrc, /MAX_SSE_CLIENTS_TOTAL = 500/);
  assert.match(chatSrc, /role: "trader"/);
  assert.match(chatSrc, /router\.post\("\/system", requireAdminToken/);
  assert.doesNotMatch(chatSrc, /ADMIN_KEY.*admin-secret|expectedKey = .*admin-secret/);
  assert.match(supportUi, /adminFetch\(`\/api\/chat\/system`/);
  assert.doesNotMatch(supportUi, /adminKey/);
});

test("high-cardinality quote and withdrawal caches have fixed capacity", async () => {
  const [swapSrc, withdrawalSrc, lifiSrc] = await Promise.all([
    read(swapRoutesPath),
    read(withdrawalsRoutesPath),
    read(lifiClientPath),
  ]);
  // Shadowed reference-quote handler and its caches were deleted (N2);
  // no unbounded quote cache may return with it.
  assert.doesNotMatch(swapSrc, /_rateCache|_rateInFlight/);
  assert.match(withdrawalSrc, /_withdrawRateMap\s*=\s*new BoundedMap/);
  assert.match(lifiSrc, /tokensCache = new BoundedMap/);
});

test("public coin lookups cap retained data and reject oversized identifiers", async () => {
  const [dexSrc, priceUpdaterSrc] = await Promise.all([
    read(dexRoutesPath),
    read(priceUpdaterPath),
  ]);
  assert.match(dexSrc, /tickerCache = new BoundedMap/);
  assert.match(dexSrc, /detailCache = new BoundedMap/);
  assert.match(dexSrc, /cgCoinCache\s*=\s*new BoundedMap/);
  assert.match(dexSrc, /cgSearchCache\s*=\s*new BoundedMap/);
  assert.match(dexSrc, /contractLookupCache = new BoundedMap/);
  assert.match(dexSrc, /fullCache = new BoundedMap/);
  assert.match(dexSrc, /cgIdMap = new BoundedMap/);
  assert.match(dexSrc, /MAX_IN_FLIGHT_ENRICHMENTS/);
  assert.match(dexSrc, /Invalid coin symbol/);
  assert.match(dexSrc, /0x\[0-9a-f\]\{40\}/);
  assert.match(priceUpdaterSrc, /_cgIdMissCache = new BoundedMap/);
  assert.match(priceUpdaterSrc, /cgMarketCapCache = new BoundedMap/);
});

test("API heap usage is observable and its default heap budget is bounded", async () => {
  const [appSrc, packageSrc, watchdogSrc, startSrc] = await Promise.all([
    read(apiAppPath),
    read(apiPackagePath),
    read(apiWatchdogPath),
    read(apiStartPath),
  ]);
  assert.match(appSrc, /v8\.getHeapStatistics\(\)\.heap_size_limit/);
  assert.match(appSrc, /API request completed during memory pressure/);
  assert.match(appSrc, /\}, 30_000\)\.unref\(\)/);
  assert.match(packageSrc, /API_MAX_OLD_SPACE_MB:-1024/);
  assert.match(watchdogSrc, /API_MAX_OLD_SPACE_MB:-1024/);
  assert.match(startSrc, /API_MAX_OLD_SPACE_MB/);
  assert.match(startSrc, /max-old-space-size=\$\{API_HEAP_MB\}/);
  assert.doesNotMatch(startSrc, /max-old-space-size=4096/);
});

test("admin user and dashboard endpoints keep database result sets bounded", async () => {
  const src = await read(adminRoutesPath);
  const userRoute = src.match(/router\.get\("\/users"[\s\S]*?\n\}\);/)?.[0];
  const statsRoute = src.match(/router\.get\("\/stats"[\s\S]*?\n\}\);/)?.[0];
  const marketsRoute = src.match(/router\.get\("\/markets"[\s\S]*?\n\}\);/)?.[0];
  const userPageBuilder = src.match(/async function buildRealUserPage[\s\S]*?\n\}/)?.[0];
  const boundedIntParser = src.match(/function boundedQueryInt[\s\S]*?\n\}/)?.[0];

  assert.ok(userRoute, "admin users endpoint exists");
  assert.ok(statsRoute, "admin stats endpoint exists");
  assert.ok(marketsRoute, "admin markets endpoint exists");
  assert.ok(userPageBuilder, "bounded admin user query exists");
  assert.ok(boundedIntParser, "admin pagination inputs are bounded");
  assert.match(userRoute, /buildRealUserPage/);
  assert.doesNotMatch(userRoute, /buildRealUserList/);
  assert.match(userPageBuilder, /\.limit\(limit\)/);
  assert.match(userPageBuilder, /\.offset\(offset\)/);
  assert.match(userPageBuilder, /inArray\(ordersTable\.walletAddress, addresses\)/);
  assert.match(boundedIntParser, /Math\.min\(parsed, max\)/);
  assert.match(statsRoute, /count\(\*\)/);
  assert.doesNotMatch(statsRoute, /db\.select\(\)\.from\(marketsTable\)|buildRealUserList/);
  assert.match(marketsRoute, /\.limit\(limit\)/);
  assert.match(marketsRoute, /\.offset\(offset\)/);
  assert.doesNotMatch(marketsRoute, /let markets = await db\.select\(\)\.from\(marketsTable\)/);
});
