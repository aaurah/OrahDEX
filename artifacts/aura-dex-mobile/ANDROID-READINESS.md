# Android native upgrade

## Implemented
- Six-digit app PIN protected by Android Keystore-backed SecureStore. New PINs use PBKDF2-SHA256; old PIN hashes are migrated only after a successful unlock.
- Opt-in strong biometric unlock, PIN fallback, persisted retry limits, startup hydration gate, and background locking. Disconnecting a wallet does not disable the lock.
- CSV balance downloads through Android's native share sheet. Reports include the snapshot timestamp and exclude private keys, recovery phrases, and credentials.
- Network reachability banner, bounded request timeouts, read refresh on foreground/reconnect, and a bounded public market snapshot cache. Failed balance reads are visible.
- Wallet universal-link handoff for MetaMask, Trust Wallet and Coinbase; other providers open the secure website. Opening a provider never marks a native account as connected.
- Passkey wallet access in the system website browser at the existing relying-party origin. The web wallet retains its current WebAuthn PRF flow; no credential or recovery phrase is returned through a deep link.

## Important limitations
- This is **not a compiled or signed APK**. The Expo connector is available for a remote build, but the app still needs an identified Expo project, a connected source repository, and verified signing readiness. The original uploaded Chrome WebAPK is unchanged.
- APK size is unrestricted at the user's request. React Native runtime, native modules and supported CPU architectures determine release size; no padding was added. Measure the signed release APK before distribution.
- `eas.json` includes the `android-apk` internal-distribution profile with `buildType: apk`. This profile prepares a downloadable APK, not an App Store or Google Play submission. No build has been triggered.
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
- TypeScript and automated tests passed after SDK alignment. Both Android and iOS JavaScript/Hermes exports succeeded; neither is a native binary build.
- Android JavaScript/Hermes export succeeded. Direct font/icon imports reduced the exported JavaScript-and-assets footprint from approximately 21 MB to 13 MB. This excludes the native runtime and is not an APK size measurement.
- A frozen-lockfile install succeeded.
- The installed SDK's dependency validation passes after alignment with Expo 55: the native app now resolves React Native 0.83.10, React 19.2.0, and AsyncStorage 2.2. Shared web React catalog declarations were preserved. This dependency check does not prove physical-device compatibility.
- The broader latest-version Expo Doctor diagnostic timed out under the workspace's Node 20 runtime; its package requested Node 22 or newer. This diagnostic is unresolved, not passed.
- The mobile Settings browser preview rendered successfully after SDK alignment and bundle/font initialization. The PIN entry, passkey browser handoff, file report and connection-retry controls are visible. This screenshot check does not prove native-device interaction behavior.
- Android native authentication, passkey creation/recovery, and the native file share sheet were not exercised on a physical device.
