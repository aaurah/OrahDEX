type Order = { status?: string; fundingRef?: string | null; txid?: string | null };
export function isPendingEvmOrder(order: Order) {
  return (order.status === "pending" || order.status === "processing") &&
    String(order.fundingRef ?? "").startsWith("evm-order:1:");
}
export function SettlementPendingNotice({ order }: { order: Order }) {
  if (!isPendingEvmOrder(order)) return null;
  const hash = /^0x[a-f\d]{64}$/i.test(order.txid ?? "") ? order.txid : null;
  return <div className="max-w-48 text-[10px] text-amber-300 leading-relaxed" role="status">
    {hash ? "Checking Ethereum settlement. Do not resend." : "Matching is being checked. Do not resubmit."}
    {hash && <a className="block underline" href={`https://etherscan.io/tx/${hash}`}
      target="_blank" rel="noopener noreferrer">View saved transaction</a>}
  </div>;
}
