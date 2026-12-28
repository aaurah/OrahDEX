import { API_BASE } from "./api";
import { getWalletReadProof } from "./walletReadProof";

export const ORDER_PAGE_SIZE = 200;
export type WalletOrder = {
  id: string; symbol: string; status: string; walletAddress?: string;
  ownerWalletAddress?: string; createdAt?: string; [key: string]: any;
};
export function walletKey(wallet: string): string {
  return /^0x[a-f\d]{40}$/i.test(wallet) ? wallet.toLowerCase() : wallet;
}
export function orderWallets(wallets: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  return wallets.filter((wallet): wallet is string => {
    if (!wallet || seen.has(walletKey(wallet))) return false;
    seen.add(walletKey(wallet)); return true;
  });
}
export function isActiveOrder(order: { status: string }): boolean {
  return ["open", "partial", "pending", "processing", "settlement_pending"].includes(order.status);
}
export function selectedPairFirst(rows: WalletOrder[], symbol: string): WalletOrder[] {
  const unique = new Map<string, WalletOrder>();
  for (const row of rows) if (!unique.has(String(row.id))) unique.set(String(row.id), row);
  return [...unique.values()].sort((a, b) =>
    Number(b.symbol === symbol) - Number(a.symbol === symbol) ||
    (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0));
}
export async function fetchWalletOrderPage(
  wallets: string[],
  symbol: string,
  offset: number,
  signal?: AbortSignal,
  signMessage?: (message: string) => Promise<string>,
  options?: { allowSign?: boolean },
) {
  const pages = await Promise.all(wallets.map(async wallet => {
    if (!signMessage) throw new Error("Sign a wallet ownership message to view order history.");
    // Background polls/page-load queries pass allowSign:false so a refresh
    // never pops the wallet; only an explicit sign-once action may sign.
    const proof = await getWalletReadProof(wallet, "orders", signMessage, signal, options);
    const params = new URLSearchParams({ walletAddress: wallet, prioritizeSymbol: symbol,
      offset: String(offset), limit: String(ORDER_PAGE_SIZE), includeTotals: "true",
      sig: proof.sig, nonce: proof.nonce, expiresAt: String(proof.expiresAt) });
    const response = await fetch(`${API_BASE}/orders?${params}`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`Orders unavailable (${response.status}). Please retry.`);
    const counts = ["X-Orders-Total", "X-Orders-Active", "X-Orders-Selected-Pair"].map(name => {
      const value = response.headers.get(name);
      if (value === null || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new Error("Order totals are unavailable. Please retry after the API reconnects.");
      }
      return Number(value);
    });
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== "string" ||
        typeof row.symbol !== "string" || typeof row.status !== "string" ||
        (row.walletAddress && walletKey(row.walletAddress) !== walletKey(wallet)))) {
      throw new Error("The API returned an invalid wallet order page.");
    }
    return { orders: rows.map(row => ({ ...row, ownerWalletAddress: row.walletAddress || wallet })) as WalletOrder[],
      total: counts[0], active: counts[1], selected: counts[2], more: offset + rows.length < counts[0] };
  }));
  return { orders: pages.flatMap(page => page.orders), offset,
    total: pages.reduce((sum, page) => sum + page.total, 0),
    active: pages.reduce((sum, page) => sum + page.active, 0),
    selected: pages.reduce((sum, page) => sum + page.selected, 0),
    more: pages.some(page => page.more) };
}
