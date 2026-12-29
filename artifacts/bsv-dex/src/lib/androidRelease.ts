/**
 * Public release metadata only. A private Actions artifact is not a download.
 * Every value below is verified against the published GitHub release asset: the
 * APK at apkUrl reports package com.orahdex.app, versionName 1.5.0, versionCode 4,
 * is signed by certificateSha256 and its bytes hash to sha256 (also published as
 * OrahDEX-Native-v1.5.apk.sha256 on the same release).
 */
export type AndroidRelease = {
  version: string;
  versionCode: number;
  delivery: string;
  packageName: string;
  certificateSha256: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  releaseUrl: string;
  apkUrl: string | null;
  downloadStatus: "pending" | "published";
};

/**
 * The published download is v1.5 (versionCode 4) only. A v1.5.1 build is
 * prepared in the separate Android repo but is NOT released: do not claim a
 * signed v1.5.1 is available until its APK URL, hash and signing-certificate
 * fingerprint are verified and recorded here. Download UI must gate on
 * isAndroidDownloadAvailable() (lib/mobileA11y.mjs).
 */
export const ANDROID_RELEASE: AndroidRelease = Object.freeze({
  version: "1.5",
  versionCode: 4,
  delivery: "WebView app (not a TWA)",
  packageName: "com.orahdex.app",
  certificateSha256: "F9:4B:09:7D:8C:E3:DD:47:5A:9B:DF:FE:CE:86:2A:C6:C9:54:CC:1F:05:05:1A:B0:22:95:F4:7D:BE:89:B6:4C",
  sha256: "fa3e9d990a0711a58d7f2d303fe5035bfd8776bd52fb78d034bd1d7563f1c47f",
  sizeBytes: 915359,
  releaseUrl: "https://github.com/aaurah/OrahDEX/releases/tag/v1.5.0",
  apkUrl: "https://github.com/aaurah/OrahDEX/releases/download/v1.5.0/OrahDEX-Native-v1.5.apk",
  downloadStatus: "published",
});
