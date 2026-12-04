export interface ReownAccountSyncInput {
  provider: string | null;
  storedAddress: string | null;
  incomingAddress: string;
  incomingChainId: number;
  storedChainPreference: number | null;
  handCashLinkedAlongsideEvm: boolean;
}

/**
 * AppKit's connected EVM account is the active signer. Accept any account it
 * reports for a Reown session; keep other wallet providers isolated.
 */
export function resolveReownAccountSync(input: ReownAccountSyncInput): {
  address: string;
  chainId: number;
} | null {
  const canSync =
    !input.provider ||
    input.provider === "reown" ||
    input.handCashLinkedAlongsideEvm;
  if (!canSync) return null;

  const sameAddress =
    !!input.storedAddress &&
    input.storedAddress.toLowerCase() === input.incomingAddress.toLowerCase();
  return {
    address: input.incomingAddress,
    chainId:
      input.provider === "reown" && sameAddress && input.storedChainPreference
        ? input.storedChainPreference
        : input.incomingChainId,
  };
}
