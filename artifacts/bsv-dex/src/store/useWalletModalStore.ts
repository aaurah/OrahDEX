import { create } from 'zustand';
import { trackEvent } from '@/lib/analytics';

interface WalletModalState {
  isOpen: boolean;
  isOrahWalletOpen: boolean;
  initialTab: "choose" | "handcash";
  handCashLinkOnly: boolean;

  open: () => void;
  openHandCashForLink: () => void;
  close: () => void;

  openOrahWallet: () => void;
  closeOrahWallet: () => void;
}

export const useWalletModalStore = create<WalletModalState>(() => ({
  isOpen: false,
  isOrahWalletOpen: false,
  initialTab: "choose",
  handCashLinkOnly: false,

  open: () => {
    if (!useWalletModalStore.getState().isOpen) {
      trackEvent("wallet_connect_prompt_opened", { flow: "standard" });
    }
    useWalletModalStore.setState({ isOpen: true, initialTab: "choose", handCashLinkOnly: false });
  },
  openHandCashForLink: () => {
    if (!useWalletModalStore.getState().isOpen) {
      trackEvent("wallet_connect_prompt_opened", { flow: "handcash_link" });
    }
    useWalletModalStore.setState({ isOpen: true, initialTab: "handcash", handCashLinkOnly: true });
  },
  close: () => useWalletModalStore.setState({ isOpen: false, initialTab: "choose", handCashLinkOnly: false }),

  openOrahWallet: () => {
    if (!useWalletModalStore.getState().isOrahWalletOpen) {
      trackEvent("wallet_connect_prompt_opened", { flow: "orah_wallet" });
    }
    useWalletModalStore.setState({ isOrahWalletOpen: true });
  },
  closeOrahWallet: () => useWalletModalStore.setState({ isOrahWalletOpen: false }),
}));
