const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const active = new Set<string>();
export type RetryPlan = {
  chainId: number; escrowAddress: string; settlementId: `0x${string}`;
  buyOrderKey: `0x${string}`; sellOrderKey: `0x${string}`;
  baseAmountRaw: string; quoteAmountRaw: string;
  baseAmount: string; quoteAmount: string; feeAmount: string; sellerReceives: string;
  buyer: string; seller: string; symbol: string; orderId: string; counterOrderId: string;
};
type PendingRetry = { txHash?: string; settlementId: string };
function key(orderId: string, wallet: string) {
  return `orahdex:order-retry:v1:${wallet.toLowerCase()}:${orderId}`;
}
export function pendingRetry(orderId: string, wallet: string): PendingRetry | null {
  const text = localStorage.getItem(key(orderId, wallet));
  if (!text) return null;
  const record = JSON.parse(text);
  if (!/^0x[a-f\d]{64}$/i.test(record.settlementId) ||
      (record.txHash && !/^0x[a-f\d]{64}$/i.test(record.txHash))) {
    throw new Error("Saved settlement proof is unreadable. Check your wallet history before retrying.");
  }
  return record;
}
async function request(path: string, body: Record<string, unknown>, authHeaders: Record<string, string> = {}) {
  const response = await fetch(`${BASE}/api/orders/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Settlement verification failed.");
  return result;
}
export async function prepareOrderRetry(orderId: string, walletAddress: string, fundingRef: string): Promise<RetryPlan> {
  const plan = await request(`${encodeURIComponent(orderId)}/retry-prepare`, { walletAddress }) as RetryPlan;
  const [, chain, address, orderKey] = fundingRef.split(":");
  if (chain !== "1" || plan.chainId !== 1 ||
      plan.orderId !== orderId || plan.escrowAddress.toLowerCase() !== address?.toLowerCase() ||
      ![plan.buyOrderKey, plan.sellOrderKey].some(value => value.toLowerCase() === orderKey?.toLowerCase()) ||
      ![plan.buyer, plan.seller].some(value => value.toLowerCase() === walletAddress.toLowerCase())) {
    throw new Error("Prepared match does not belong to this wallet and escrow order.");
  }
  return plan;
}
export async function syncOrderRetry(orderId: string, walletAddress: string, txHash: string, authHeaders: Record<string, string> = {}) {
  if (!/^0x[a-f\d]{64}$/i.test(txHash)) throw new Error("Enter the public Ethereum settlement transaction hash.");
  const saved = pendingRetry(orderId, walletAddress);
  if (saved?.txHash && saved.txHash.toLowerCase() !== txHash.toLowerCase()) {
    throw new Error("Sync the saved transaction first. A different hash must not replace a submitted proof.");
  }
  // Retain even a manually supplied proof if verification temporarily fails.
  localStorage.setItem(key(orderId, walletAddress), JSON.stringify({
    settlementId: saved?.settlementId ?? `0x${"0".repeat(64)}`, txHash,
  }));
  const result = await request(`${encodeURIComponent(orderId)}/retry-sync`, { walletAddress, txHash }, authHeaders);
  if (result.confirmed !== true) throw new Error("Settlement confirmation is still pending.");
  localStorage.removeItem(key(orderId, walletAddress));
  return result;
}
export async function confirmOrderRetry(params: {
  plan: RetryPlan; walletAddress: string; isOrahWallet: boolean;
  onSubmitted?: (hash: string) => void;
  authHeaders?: Record<string, string>;
}) {
  const { plan, walletAddress } = params;
  const storageKey = key(plan.orderId, walletAddress);
  if (active.has(storageKey)) throw new Error("A settlement request is already running.");
  active.add(storageKey);
  try {
    const saved = pendingRetry(plan.orderId, walletAddress);
    if (saved?.txHash) return await syncOrderRetry(plan.orderId, walletAddress, saved.txHash, params.authHeaders);
    if (saved) throw new Error("Check your wallet for the earlier request. Paste its transaction hash to sync; do not send another.");
    // Relayer-only settlement: never open the wallet or write a submission
    // marker for a settle the user cannot execute on-chain.
    throw new Error(
      "Ethereum escrow settlement is relayer-only. No wallet transaction was sent; " +
      "the authorised relayer settles matched orders, and cancellation remains available.",
    );
  } finally { active.delete(storageKey); }
}
export function clearUnsentRetry(orderId: string, walletAddress: string) {
  if (active.has(key(orderId, walletAddress))) throw new Error("Wait for the active wallet request to finish.");
  if (pendingRetry(orderId, walletAddress)?.txHash) throw new Error("A submitted transaction must be synced, not resent.");
  localStorage.removeItem(key(orderId, walletAddress));
}
