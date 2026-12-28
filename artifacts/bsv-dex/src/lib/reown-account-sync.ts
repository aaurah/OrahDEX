export interface ReownAccountSyncInput {
  provider: string | null;
  storedAddress: string | null;
  incomingAddress: string;
  incomingChainId: number;
  storedChainPreference: number | null;
  handCashLinkedAlongsideEvm: boolean;
}

/**
 * Parse an AppKit CAIP-10 EVM account (`eip155:<chainId>:<address>`).
 * AppKit may report only `caipAddress` (no plain `address`/`chainId`) when a
 * session was restored before subscription, so this is the chain/address
 * fallback that keeps a live Reown session from being dropped silently.
 */
export function parseReownCaipAddress(value: unknown): {
  address: string;
  chainId: number;
} | null {
  if (typeof value !== "string") return null;
  const match = /^eip155:([1-9]\d*):(0x[0-9a-fA-F]{40})$/.exec(value.trim());
  if (!match) return null;
  const chainId = Number(match[1]);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
  return { chainId, address: match[2] };
}

/**
 * AppKit's connected EVM account is the active signer. Accept any account it
 * reports for a Reown session; keep other wallet providers isolated when they
 * actually hold an address. A stale provider label with no stored address is
 * what left the header on "Connect" while Reown showed connected — the live
 * AppKit session wins in that case.
 */
export function resolveReownAccountSync(input: ReownAccountSyncInput): {
  address: string;
  chainId: number;
} | null {
  const canSync =
    !input.provider ||
    input.provider === "reown" ||
    input.handCashLinkedAlongsideEvm ||
    !input.storedAddress;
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
