/**
 * Public release metadata only. A private Actions artifact is not a download.
 * Keep pending until an authorized public APK has had its package, version,
 * signing certificate and checksum independently verified.
 */
export const ANDROID_RELEASE = Object.freeze({
  version: "1.2",
  delivery: "TWA",
  packageName: "com.orahdex.app",
  certificateSha256: "F9:4B:09:7D:8C:E3:DD:47:5A:9B:DF:FE:CE:86:2A:C6:C9:54:CC:1F:05:05:1A:B0:22:95:F4:7D:BE:89:B6:4C",
  downloadStatus: "pending",
  apkUrl: null,
} as const);
