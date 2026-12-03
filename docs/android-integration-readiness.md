# Android web integration: isolated patch and release gates

## Scope

This patch prepares (but does not publish) the public Digital Asset Links endpoint
and an **Android App** tab in both existing Settings layouts. It does not modify
trading, settlement, wallet cryptography, recovery, database, DNS, credentials, or
the separate Android app repository.

The association preserves the existing credential-sharing statement prepared in
the Android repository and adds the requested TWA relation:

- Package: `com.orahdex.app`
- Relations: `delegate_permission/common.get_login_creds`,
  `delegate_permission/common.handle_all_urls`
- Public signing certificate SHA-256:
  `F9:4B:09:7D:8C:E3:DD:47:5A:9B:DF:FE:CE:86:2A:C6:C9:54:CC:1F:05:05:1A:B0:22:95:F4:7D:BE:89:B6:4C`

The canonical statement is in
`artifacts/bsv-dex/public/.well-known/assetlinks.json`. Vite copies this to its
output. The API uses an exact public route with dotfile access limited to this
one file; the standalone frontend server also serves it. Both use a five-minute
cache lifetime, not the immutable one-year asset policy. No general dotfile
access or other URL-routing change is enabled.

## APK distribution: deliberately pending

The Settings panel describes the **target 1.2 TWA release**, not an available,
verified APK. The download is disabled with no URL. At inspection, the Android
repository was private and had no releases. A private Actions artifact is not an
authorized public distribution mechanism.

Before enabling a download, obtain authorization for the public distribution
location and independently verify:

1. Unauthenticated HTTPS download succeeds without credentials or expiring
   private artifact URLs.
2. The actual binary is a release APK for `com.orahdex.app`, version 1.2, with
   the expected signing certificate and a recorded APK SHA-256 checksum.
3. The installed APK uses the same signing identity as the installation being
   updated, or a separately approved recovery-safe migration exists.
4. The TWA launcher, origin verification, passkey creation/recovery and updates
   work on real devices. Do not uninstall or clear app/browser data as a
   workaround for a signing conflict.

No keystore, signing password, GitHub token, recovery phrase or private key
belongs in public release metadata or this patch.

## Compatibility audit

### TWA fullscreen

`common.handle_all_urls` is the website-side trust required by a TWA. It does not
convert a WebView wrapper into a TWA. The inspected Android source still used
`WebView`, a launcher-only activity and version 1.1. Release-signing configuration
and a signed-build workflow existed, but no 1.2 TWA binary was verified.
Fullscreen therefore remains **unverified**, not enabled by this web patch alone.

### Passkeys

The live wallet bundle and current wallet source require WebAuthn **PRF** support
and actual PRF output, discoverable platform credentials and user verification.
PRF output protects new wallet secrets via HKDF/AES-GCM and is required to unlock
PRF-encrypted backups. An association file and basic WebAuthn availability do not
prove that a particular WebView/browser/provider supports PRF.

A TWA uses its supporting browser, but PRF creation, authentication, synced
recovery and updates still require real-device verification. No wallet encryption
or recovery fallback was weakened.

### Browser notifications

The current web notification path uses `new Notification(...)`, catching errors.
No service-worker `showNotification` or push-subscription path was found. MDN
documents that the constructor throws in nearly all mobile browsers; Android
browser notifications therefore must not be advertised as working merely because
permission can be requested. Browser/Android permission, service-worker delivery
and any background push remain separate work. This patch reports that limitation
instead of changing notification behavior.

References:

- https://developer.chrome.com/docs/android/trusted-web-activity/android-for-web-devs
- https://developer.android.com/identity/sign-in/credential-manager-webview
- https://developer.mozilla.org/en-US/docs/Web/API/Notification/Notification

## Production isolation gate: BLOCKED

The patch starts from local source
`3b2af82818d7a70ef2c051837b77f5bb6f9ebc79`, **not a verified production baseline**.
The working tree was clean before this request.

The latest successful production build observed was
`3c203db6-573b-45bf-91c3-514ae4029b2e`, created 2026-12-02 at 10:09:58 UTC and
updated at 10:14:59 UTC. The available deployment metadata did not identify a
source commit or recoverable source snapshot. GitHub Main was
`6ce19fcdb829edf5a6274d05e211568515a4acdc`; it must not be assumed to be the live
production source.

Three unrelated local commits dated 13:17, 14:15 and 15:15 UTC include orderbook,
admin contract management, mobile and dependency changes. A normal publish
rebuilds the current API and frontend snapshot and could deploy those changes.
An isolated diff relative to the local starting point does not establish a
production-safe release.

**Do not publish this workspace.** First obtain the exact production source
snapshot, apply only this patch in a clean release context, review its full diff,
re-test, and use the approved publishing process. No per-file Reserved VM update,
separate static deployment on the same hostname/path, routing overlay, or live
filesystem modification was performed.

## Verification commands

Focused endpoint, UI-rendering, static-path and existing encryption/RP-ID tests:

```sh
node --test \
  artifacts/api-server/test/android-asset-links.test.mjs \
  artifacts/bsv-dex/test/android-settings.test.mjs \
  artifacts/bsv-dex/test/static-path.test.mjs \
  artifacts/bsv-dex/test/passkey-crypto.test.mjs \
  artifacts/bsv-dex/test/passkey-rp-id.test.mjs
```

Public requests must be checked without cookies, authentication or following
redirects. After an authorized isolated release, verify HTTP 200 JSON containing
both exact relations and the release certificate at
`https://orahdex.com/.well-known/assetlinks.json`, and recheck `/api/health`.
Local success is not proof of a deployed association or device compatibility.

### Results from this preparation

- 19 focused tests passed, including real HTTP GET/HEAD, missing-file behavior,
  standalone static serving, Settings rendering and existing passkey recovery
  cryptography/RP-ID regression tests.
- Strict TypeScript check of the new association handler passed.
- API build and frontend production build passed. The built association JSON
  matched the canonical public file byte-for-byte.
- The whole-webapp TypeScript check was stopped after more than four minutes
  without a result. It is **not recorded as passed**.
- Restarted the development API and frontend once after the build. Development
  GET returned HTTP 200 `application/json`, no redirect, both requested relations
  and the exact certificate; development `/api/health` returned HTTP 200 JSON.
- Desktop and phone screenshots of `/settings?tab=android-app` showed the new
  panel, recovery warning and disabled pending download.
- Final public production checks still returned association HTTP 404 and
  `/api/health` HTTP 200 JSON. Nothing was published.
- No physical-device TWA, PRF recovery, browser-notification delivery or signed-APK
  install/upgrade test was performed.
