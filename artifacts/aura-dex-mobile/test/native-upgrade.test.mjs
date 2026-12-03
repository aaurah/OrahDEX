import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = path => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const pinSource = source("lib/pin-crypto.ts").replace(
  /from "(@noble\/hashes\/[^"]+)"/g,
  (_, name) => `from "${pathToFileURL(require.resolve(name)).href}"`,
);
const pin = await import(`data:text/javascript;base64,${Buffer.from(ts.transpile(pinSource, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })).toString("base64")}`);

function toolsHarness(platform = "android") {
  const calls = [];
  const exports = {};
  const modules = {
    "react-native": {
      Platform: { OS: platform },
      Linking: { openURL: async url => calls.push(["link", url]) },
      Share: { share: async value => calls.push(["text-share", value]) },
    },
    "expo-web-browser": { openBrowserAsync: async (...args) => calls.push(["browser", ...args]) },
    "expo-file-system/legacy": {
      cacheDirectory: "file:///cache/",
      writeAsStringAsync: async (...args) => calls.push(["write", ...args]),
    },
    "expo-sharing": {
      isAvailableAsync: async () => true,
      shareAsync: async (...args) => calls.push(["share", ...args]),
    },
    "./query-client": { getWebsiteUrl: () => "https://orahdex.com" },
  };
  const code = ts.transpile(source("lib/native-tools.ts"), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS });
  vm.runInNewContext(code, { exports, require: name => {
    assert.ok(name in modules, `Unexpected dependency: ${name}`);
    return modules[name];
  }, URL, Date, Blob, setTimeout });
  return { tools: exports, calls };
}

test("PIN derivation is salted, reproducible and rejects non-six-digit values", async () => {
  const first = await pin.derivePin("123456", "random-salt-a");
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, await pin.derivePin("123456", "random-salt-a"));
  assert.notEqual(first, await pin.derivePin("123456", "random-salt-b"));
  assert.notEqual(first, await pin.derivePin("654321", "random-salt-a"));
  await assert.rejects(pin.derivePin("1234", "salt"));
  await assert.rejects(pin.derivePin("abcdef", "salt"));
  assert.equal(pin.equalHash(first, first), true);
  assert.equal(pin.equalHash(first, "a".repeat(64)), false);
});

test("wallet handoff sends the existing HTTPS origin, never an invented account", async () => {
  const { tools, calls } = toolsHarness();
  await tools.openWalletHandoff("metamask");
  assert.equal(calls[0][1], "https://metamask.app.link/dapp/orahdex.com/wallet");
  assert.match(tools.walletHandoffUrl("https://orahdex.com", "trust"), /url=https%3A%2F%2Forahdex.com%2Fwallet/);
  assert.throws(() => tools.walletHandoffUrl("javascript:alert(1)", "metamask"));
  assert.throws(() => tools.walletHandoffUrl("https://user:password@orahdex.com", "metamask"));
  assert.equal(tools.walletHandoffUrl("https://orahdex.com", "other"), "https://orahdex.com/wallet");
  assert.doesNotMatch(source("app/wallet.tsx"), /generateAddress|setTimeout\(\(\) => \{\s*connect/);
});

test("passkeys stay in the existing system-browser relying party without credential callbacks", async () => {
  const { tools, calls } = toolsHarness();
  await tools.openPasskeyWallet();
  assert.equal(calls[0][0], "browser");
  assert.equal(calls[0][1], "https://orahdex.com/wallet");
  assert.equal(calls[0][2].createTask, false);
  assert.doesNotMatch(calls[0][1], /credential|token|secret|mnemonic/);
});

test("CSV cells escape quotes and spreadsheet formulas", () => {
  const { tools } = toolsHarness();
  assert.equal(tools.csvCell('A"8'), '"A""8"');
  assert.equal(tools.csvCell("=HYPERLINK(\"evil\")"), "\"'=HYPERLINK(\"\"evil\"\")\"");
  assert.equal(tools.csvCell(0.0000051), '"0.0000051"');
  assert.match(tools.csvCell("  +cmd"), /^"'/);
});

test("Android report uses app-private cache and the native file share sheet", async () => {
  const { tools, calls } = toolsHarness();
  await tools.saveAndShareReport('"Asset","Total"\r\n"BNB","0.0000051"');
  assert.equal(calls[0][0], "write");
  assert.match(calls[0][1], /^file:\/\/\/cache\/orahdex-balances-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.equal(calls[1][0], "share");
  assert.equal(calls[1][2].mimeType, "text/csv");
  assert.equal(calls[0][1], calls[1][1]);
});

test("app lock keeps PIN hashes in protected storage and persists failed attempts", () => {
  const context = source("context/WalletContext.tsx");
  assert.match(context, /SecureStore\.setItemAsync/);
  assert.doesNotMatch(context, /AsyncStorage\.setItem\(STORAGE_KEYS\.PIN_HASH/);
  assert.match(context, /await writeProtected\(SECURE_ATTEMPTS/);
  assert.match(context, /failedAttempts\.current\.until > Date\.now\(\)/);
  assert.match(context, /record\.algorithm === "legacy"/);
  assert.match(context, /AppState\.currentState === "active"/);
  const disconnect = context.slice(context.indexOf("const disconnect"), context.indexOf("const setPin"));
  assert.doesNotMatch(disconnect, /setPinEnabled\(false\)|deleteProtected/);
  const root = source("app/_layout.tsx");
  assert.match(root, /if \(!securityReady\)/);
  assert.match(root, /if \(isLocked\) return <PinLock/);
});

test("network recovery retries reads but never replays transactions", () => {
  const query = source("lib/query-client.ts");
  assert.match(query, /mutations: \{ retry: false, networkMode: "always" \}/);
  assert.match(query, /if \(!onlineManager\.isOnline\(\)\) throw/);
  assert.match(query, /controller\.abort\(\)/);
  assert.match(source("context/ConnectionContext.tsx"), /queryClient\.refetchQueries/);
  assert.doesNotMatch(source("app/trade/[symbol].tsx"), /"Order Placed"/);
});

test("Android identity remains unchanged and sensitive OS backups are disabled", () => {
  const config = JSON.parse(source("app.json")).expo;
  assert.equal(config.android.package, "com.orahdex.app");
  assert.equal(config.android.allowBackup, false);
  assert.equal(config.extra.websiteOrigin, "https://orahdex.com");
  assert.ok(config.android.permissions.includes("USE_BIOMETRIC"));
  assert.equal(config.version, "1.1.0");
});

test("Android download profile builds an internal APK without a development client", () => {
  const profile = JSON.parse(source("eas.json")).build["android-apk"];
  assert.equal(profile.distribution, "internal");
  assert.equal(profile.android.buildType, "apk");
  assert.equal(profile.developmentClient, false);
  assert.equal(profile.autoSubmit, undefined);
  const app = JSON.parse(source("package.json"));
  assert.equal(app.devDependencies.react, "19.2.0");
  assert.equal(app.devDependencies["react-native"], "0.83.10");
  assert.equal(app.devDependencies["@react-native-async-storage/async-storage"], "2.2.0");
});
