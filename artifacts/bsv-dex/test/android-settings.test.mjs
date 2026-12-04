import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const apiRequire = createRequire(new URL("../../api-server/package.json", import.meta.url));
const { build } = apiRequire("esbuild");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const root = fileURLToPath(new URL("..", import.meta.url));
const result = await build({
  entryPoints: [path.join(root, "src/components/settings/AndroidAppSettings.tsx")],
  absWorkingDir: root,
  alias: { "@": path.join(root, "src") },
  bundle: true, platform: "node", format: "cjs", jsx: "automatic", write: false,
  external: ["react", "react/jsx-runtime", "lucide-react", "clsx", "tailwind-merge"],
});
const module = { exports: {} };
new Function("require", "exports", "module", result.outputFiles[0].text)(require, module.exports, module);
const { AndroidAppSettings, SettingsTabs, readInitialSettingsTab } = module.exports;

test("Android release links to the verified public GitHub APK", () => {
  const html = renderToStaticMarkup(React.createElement(AndroidAppSettings));
  assert.match(html, /OrahDEX for Android v1\.5</);
  assert.match(html, /WebView app \(not a TWA\)/);
  assert.match(html, /Download APK v1\.5</);
  assert.match(html, /href="https:\/\/github\.com\/aaurah\/OrahDEX\/releases\/download\/v1\.5\.0\/OrahDEX-Native-v1\.5\.apk"/);
  assert.match(html, /href="https:\/\/github\.com\/aaurah\/OrahDEX\/releases\/tag\/v1\.5\.0"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /fa3e9d990a0711a58d7f2d303fe5035bfd8776bd52fb78d034bd1d7563f1c47f/);
  assert.doesNotMatch(html, /Download pending/);
  assert.doesNotMatch(html, /api\.github\.com|Bearer |access_token|\/artifacts\//);
});

test("instructions preserve recovery, signing continuity and encryption", () => {
  const html = renderToStaticMarkup(React.createElement(AndroidAppSettings, { compact: true }));
  assert.match(html, /Do not uninstall the app or clear app or browser data/);
  assert.match(html, /Never share your recovery phrase or private key/);
  assert.match(html, /same signing key/);
  assert.match(html, /WebAuthn PRF/);
  assert.match(html, /no encryption downgrade/);
  assert.match(html, /service-worker notification support/);
  assert.match(html, /Background push is not implemented/);
  assert.match(html, /com\.orahdex\.app/);
  assert.match(html, /F9:4B:09:7D:8C:E3:DD:47/);
});

test("Settings tabs expose accessible controls and the Android deep link", () => {
  const html = renderToStaticMarkup(React.createElement(SettingsTabs, {
    value: "android-app", onChange() {},
  }));
  assert.match(html, /role="tablist"/);
  assert.match(html, /id="settings-tab-android-app" aria-selected="true"/);
  assert.match(html, /aria-controls="settings-panel-android-app"/);
  const original = globalThis.window;
  try {
    globalThis.window = { location: { search: "?tab=android-app" } };
    assert.equal(readInitialSettingsTab(), "android-app");
    window.location.search = "?tab=untrusted";
    assert.equal(readInitialSettingsTab(), "general");
  } finally {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
});

test("both existing Settings pages include General and Android panels", async () => {
  for (const page of ["Settings.tsx", "mobile/MobileSettings.tsx"]) {
    const source = await readFile(path.join(root, "src/pages", page), "utf8");
    assert.match(source, /<SettingsTabs value=\{settingsTab\}/);
    assert.match(source, /<AndroidAppSettings/);
    assert.match(source, /data-testid="panel-settings-general"/);
    assert.match(source, /<RevealSecretSheet/);
  }
});
