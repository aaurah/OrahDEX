import {
  NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE,
} from "../lib/nftPaidActionSafety";

export {
  NFT_PAID_ACTIONS_AVAILABLE,
  NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE,
} from "../lib/nftPaidActionSafety";

export function NftPaidActionsUnavailableNotice({ surface }: { surface: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={`status-nft-paid-actions-unavailable-${surface}`}
      className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
    >
      {NFT_PAID_ACTIONS_UNAVAILABLE_MESSAGE}
    </div>
  );
}
