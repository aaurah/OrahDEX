import { create } from 'zustand';

interface WalletModalState {
  isOpen: boolean;
  isOrahWalletOpen: boolean;
  initialTab: "choose" | "handcash";
  handCashLinkOnly: boolean;
  connectionPurpose: "general" | "trade";

  open: () => void;
  openForTrade: () => void;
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
  connectionPurpose: "general",

  open: () => useWalletModalStore.setState({ isOpen: true, initialTab: "choose", handCashLinkOnly: false, connectionPurpose: "general" }),
  openForTrade: () => useWalletModalStore.setState({ isOpen: true, initialTab: "choose", handCashLinkOnly: false, connectionPurpose: "trade" }),
  openHandCashForLink: () => useWalletModalStore.setState({ isOpen: true, initialTab: "handcash", handCashLinkOnly: true, connectionPurpose: "general" }),
  close: () => useWalletModalStore.setState({ isOpen: false, initialTab: "choose", handCashLinkOnly: false, connectionPurpose: "general" }),

  openOrahWallet: () => useWalletModalStore.setState({ isOrahWalletOpen: true }),
  closeOrahWallet: () => useWalletModalStore.setState({ isOrahWalletOpen: false }),
}));
