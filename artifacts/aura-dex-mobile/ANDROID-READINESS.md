# Android native upgrade

## Implemented
- Six-digit app PIN protected by Android Keystore-backed SecureStore. New PINs use PBKDF2-SHA256; old PIN hashes are migrated only after a successful unlock.
- Opt-in strong biometric unlock, PIN fallback, persisted retry limits, startup hydration gate, and background locking. Disconnecting a wallet does not disable the lock.
- CSV balance downloads through Android's native share sheet. Reports include the snapshot timestamp and exclude private keys, recovery phrases, and credentials.
- Network reachability banner, bounded request timeouts, read refresh on foreground/reconnect, and a bounded public market snapshot cache. Failed balance reads are visible.
- Wallet universal-link handoff for MetaMask, Trust Wallet and Coinbase; other providers open the secure website. Opening a provider never marks a native account as connected.
- Passkey wallet access in the system website browser at the existing relying-party origin. The web wallet retains its current WebAuthn PRF flow; no credential or recovery phrase is returned through a deep link.

## Important limitations
- This is **not a compiled or signed APK**. No Android SDK/Java toolchain or supported native Android build pipeline was available in the workspace. The original uploaded Chrome WebAPK is unchanged.
- 8–15 MB is a target, not a measured result. React Native runtime, native modules and supported CPU architectures determine release size; no padding was added. Measure the signed release APK before distribution.
- Passkey support here is browser handoff, **not native Android Credential Manager integration**. A passkey browser session does not import a native wallet session. A physical device must verify enrollment, unlock, PRF support, provider sync and recovery with its existing passkey.
- Existing native trading screens contain preview data; they are marked as previews and open the secure website for real signed trading. This upgrade does not enable unverified native settlement or cross-chain contracts.
- The app lock restricts access to this application's UI; it is not a replacement for passkey-backed wallet encryption or transaction authorization.
- Wallet balances requiring signed API ownership proof may remain unavailable until a genuine native signed session is integrated. No authorization bypass was added.

## Release gates
1. Validate a release native build on physical Android devices: cold-start lock, wrong PINs/restart, cancellation and biometric enrollment changes.
2. Verify wallet universal links and passkey creation/recovery on the configured website origin. Confirm cancellation never creates a fake connection.
3. Verify airplane mode, reconnection, stale balance labels, file sharing and save-to-files with small token amounts.
4. Compile and sign through an authorized Android build pipeline, retain the signing key securely, record APK size and test installation. This native app uses `com.orahdex.app`; it does not update the Chrome-generated WebAPK package.
5. Do not distribute as production-ready until device and native-build checks pass.

## Verification evidence and gaps
- TypeScript and 11 automated tests passed. Both Android and iOS JavaScript/Hermes exports succeeded; neither is a native binary build.
- Android JavaScript/Hermes export succeeded. Direct font/icon imports reduced the exported JavaScript-and-assets footprint from approximately 21 MB to 13 MB. This excludes the native runtime and is not an APK size measurement.
- A frozen-lockfile install succeeded.
- Preview startup reported pre-existing Expo 55 compatibility warnings, including React Native 0.84.1 versus the SDK's expected 0.83.10 and AsyncStorage 3 versus the expected 2.2. These require scoped dependency alignment before claiming Expo Go/device compatibility. Shared workspace dependencies were not broadly changed to hide these warnings.
- Browser preview verification did not establish a rendered settings screen; the capture remained blank during initialization. The browser testing helper was unavailable. This is unresolved, not a UI test pass.
- Android native authentication, passkey creation/recovery, and the native file share sheet were not exercised on a physical device.
