import { Linking, Platform, Share } from "react-native";
import * as WebBrowser from "expo-web-browser";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { getWebsiteUrl } from "./query-client";

export function walletHandoffUrl(origin: string, provider: string): string {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("HTTPS is required.");
  const target = `${url.origin}/wallet`;
  switch (provider) {
    case "metamask": return `https://metamask.app.link/dapp/${target.slice(8)}`;
    case "trust": return `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(target)}`;
    case "coinbase": return `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(target)}`;
    default: return target;
  }
}

export async function openWalletHandoff(provider: string): Promise<void> {
  const target = walletHandoffUrl(getWebsiteUrl(), provider);
  // Verified universal links let the OS choose an installed wallet. No keys or
  // credentials are passed through deep links, and opening is NOT connection.
  await Linking.openURL(target);
}

export async function openPasskeyWallet(): Promise<void> {
  // WebAuthn/PRF belongs to the existing HTTPS relying party. Do not substitute
  // a local fingerprint prompt or send a credential/seed back in a callback URL.
  await WebBrowser.openBrowserAsync(`${getWebsiteUrl()}/wallet`, {
    createTask: false,
  });
}

export async function openTrading(pair?: string): Promise<void> {
  const path = pair ? `/trade/${encodeURIComponent(pair.replace("/", "-"))}` : "/trade";
  await WebBrowser.openBrowserAsync(getWebsiteUrl() + path);
}

export function csvCell(value: unknown): string {
  let text = String(value ?? "");
  // Prevent spreadsheet formula execution in exported, server-provided fields.
  if (/^[\s]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export async function saveAndShareReport(contents: string): Promise<void> {
  const name = `orahdex-balances-${new Date().toISOString().slice(0, 10)}.csv`;
  if (Platform.OS === "web") {
    const blob = new Blob(["\uFEFF", contents], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (!FileSystem.cacheDirectory) throw new Error("Device file storage is unavailable.");
  const uri = FileSystem.cacheDirectory + name;
  await FileSystem.writeAsStringAsync(uri, "\uFEFF" + contents);
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(uri, { mimeType: "text/csv", dialogTitle: "Save or share balance report", UTI: "public.comma-separated-values-text" });
  } else {
    await Share.share({ message: contents, title: name });
  }
}
