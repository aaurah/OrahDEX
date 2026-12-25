/**
 * Minimal EIP-5792 helpers for the escrow approve + openOrder batch.
 * The wallet must advertise atomic batching for the exact chain and the
 * request sets atomicRequired, so a wallet can never silently turn the
 * exact approval and lock into two separately confirmed transactions.
 */

export function atomicBatchSupported(capabilities, chainId) {
  if (!capabilities || typeof capabilities !== "object") return false;
  const chainHex = `0x${Number(chainId).toString(16)}`;
  const chain = capabilities[chainHex] ?? capabilities[String(chainId)];
  if (!chain || typeof chain !== "object") return false;
  const status = chain.atomic?.status;
  return status === "supported" || status === "ready";
}

export function buildAtomicSendCallsParams({ from, chainId, calls }) {
  return [{
    version: "2.0.0",
    chainId: `0x${Number(chainId).toString(16)}`,
    from,
    atomicRequired: true,
    calls: calls.map((call) => ({
      to: call.to,
      value: `0x${(call.value ?? 0n).toString(16)}`,
      data: call.data,
    })),
  }];
}

export function extractCallsId(result) {
  if (typeof result === "string" && result.length > 0) return result;
  if (result && typeof result === "object" && typeof result.id === "string" && result.id.length > 0) {
    return result.id;
  }
  return null;
}

export function parseCallsStatus(result) {
  if (!result || typeof result !== "object") return { state: "pending", txHash: null };
  const status = Number(result.status);
  const receipts = Array.isArray(result.receipts) ? result.receipts : [];
  const hashes = receipts
    .map((receipt) => receipt?.transactionHash)
    .filter((hash) => typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash));
  const txHash = hashes.length > 0 ? hashes[hashes.length - 1] : null;
  if (status === 200) return { state: "success", txHash };
  if (status >= 400) return { state: "failed", txHash };
  return { state: "pending", txHash };
}

export function isUnsupportedBatchError(error) {
  const code = error?.code;
  if (code === 4200 || code === -32601) return true;
  const message = String(error?.message ?? "").toLowerCase();
  return message.includes("wallet_sendcalls") && (
    message.includes("not supported") ||
    message.includes("unsupported") ||
    message.includes("method not found")
  );
}

export function isWalletRejection(error) {
  const code = error?.code;
  const message = String(error?.message ?? "").toLowerCase();
  return code === 4001 || code === "ACTION_REJECTED" ||
    message.includes("rejected") || message.includes("denied") ||
    message.includes("user cancelled") || message.includes("user canceled");
}

export function trimOrderQuantity(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return text;
  const [whole, fraction = ""] = text.split(".");
  const trimmed = fraction.slice(0, 8).replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}
