import type { WalletNetwork } from "@/store/useWalletStore";

export const WALLET_NETWORK_ORDER: readonly WalletNetwork[] = [
  "evm", "bsv", "btc", "bch", "sol", "tron", "xrp", "ltc", "doge",
];

export type WalletNetworkAddresses = Partial<Record<WalletNetwork, string | null>>;

export interface WalletNetworkOption {
  network: WalletNetwork;
  address: string | null;
  active: boolean;
}

export function getWalletNetworkOptions(
  activeNetwork: WalletNetwork | null,
  activeAddress: string | null,
  linkedAddresses: WalletNetworkAddresses,
): WalletNetworkOption[] {
  return WALLET_NETWORK_ORDER.map((network) => {
    const active = activeNetwork === network ||
      (network === "bsv" && activeNetwork === "bsv-test");
    return {
      network,
      active,
      // The current connector account is authoritative for its active network.
      address: active ? activeAddress : linkedAddresses[network] ?? null,
    };
  });
}
