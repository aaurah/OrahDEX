export function canSubmitOrder(s) {
  if (!s.address || !(s.amount > 0) || s.isSubmitting) return false;
  if (s.externalUnavailable || s.pairNetworkBlocked || s.balanceUnavailable) return false;
  if (s.side === "sell" && s.walletOrderbookAvailable && !s.sellGasReady) return false;
  return true;
}
export function submitBlockReason(s) {
  if (!s.address) return "Connect wallet to trade.";
  if (!(s.amount > 0)) return "Enter an amount to continue.";
  if (s.isSubmitting) return "Order submission is already in progress.";
  if (s.pairNetworkBlocked) return "Pair-network verification is incomplete. Trading is disabled until it passes.";
  if (s.externalUnavailable) return "Verified settlement is unavailable for this pair or wallet. Trading is disabled.";
  if (s.balanceUnavailable) return "Trading balance unavailable. Your balance could not be verified. This does not mean your balance is zero.";
  if (s.side === "sell" && s.walletOrderbookAvailable && !s.sellGasReady) return "ETH gas readiness is not verified. Sell is disabled.";
  return null;
}
export const CROSS_CHAIN_ADDRESS_NOTICE =
  "Destination address entered. Network compatibility and settlement eligibility have not yet been verified.";
export const ORDER_REVIEW_NOTICE =
  "Review your order. Your wallet may request separate signature, token approval and escrow confirmations. No settlement is complete until independently verified.";
export const EXCHANGE_READ_ONLY_NOTICE =
  "Provider quotes are for comparison only. Creating exchanges is currently unavailable. Connecting a wallet does not enable trading.";
export function balanceReadState(result) {
  if (!result || result.ok !== true || !Number.isFinite(result.available)) return { status: "unavailable", available: null };
  return { status: "verified", available: result.available };
}
export function shouldShowForegroundAlert({ visibilityState, dndActive, muted }) {
  return visibilityState === "visible" && !dndActive && !muted;
}
