import { API_BASE } from "./api";

/** Check immediately before asking a wallet to lock more funds. */
export async function assertTradingApiReady(): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const response = await fetch(`${API_BASE}/ping`, { cache: "no-store", signal: controller.signal });
    if (response.status !== 204) throw new Error("API_NOT_READY");
  } catch {
    throw new Error("The trading API is recovering. No new escrow transaction was requested. Wait for it to reconnect; keep any existing transaction hash.");
  } finally { clearTimeout(timer); }
}
