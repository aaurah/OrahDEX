/**
 * Explicit internal BSV/BTC/BCH provisioning.
 *
 * This used to run automatically in an effect on every page load whenever an
 * EVM wallet was connected, which popped a wallet signature (and a Rabby
 * universal-link prompt on iOS) on every refresh. Provisioning now happens
 * ONLY from an explicit user action (e.g. expanding the wallet settlement
 * addresses card / opening a deposit surface) via provisionInternalBsvWallet.
 *
 * The provisioned custodial addresses are bound to the EVM owner that signed
 * for them (internalBsvWalletOwner); a different owner connecting clears
 * them in the wallet store. A declined signature is remembered for the
 * browser session so re-rendering the surface does not re-prompt — only an
 * explicit retry (force) signs again.
 */

import { useWalletStore } from "@/store/useWalletStore";
import { API_BASE } from "@/lib/api";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";

export interface InternalBsvAddresses {
  bsvAddress: string;
  btcAddress: string;
  bchAddress: string;
  isNew: boolean;
}

function declinedKey(owner: string): string {
  return `orah-internal-bsv-declined:${owner.toLowerCase()}`;
}

function wasDeclined(owner: string): boolean {
  try {
    return sessionStorage.getItem(declinedKey(owner)) === "1";
  } catch {
    return false;
  }
}

function rememberDeclined(owner: string): void {
  try {
    sessionStorage.setItem(declinedKey(owner), "1");
  } catch {
    // Session storage unavailable — the in-flight dedupe still prevents loops.
  }
}

function clearDeclined(owner: string): void {
  try {
    sessionStorage.removeItem(declinedKey(owner));
  } catch {
    // ignore
  }
}

/**
 * Provision (or fetch) the custodial BSV/BTC/BCH addresses for the connected
 * EVM wallet. Signs exactly once, through the single sign queue. Returns the
 * cached owner-bound addresses without signing when they are already known.
 * Throws on decline/failure; callers show an explicit retry.
 */
export async function provisionInternalBsvWallet(
  options?: { force?: boolean },
): Promise<InternalBsvAddresses> {
  const state = useWalletStore.getState();
  const { address, network, provider } = state;
  if (!address || network !== "evm") {
    throw new Error("Connect an EVM wallet to load your BSV/BTC/BCH addresses.");
  }

  const ownerMatches = state.internalBsvWalletOwner?.toLowerCase() === address.toLowerCase();
  if (ownerMatches && state.internalBsvAddress && state.internalBtcAddress && state.internalBchAddress) {
    return {
      bsvAddress: state.internalBsvAddress,
      btcAddress: state.internalBtcAddress,
      bchAddress: state.internalBchAddress,
      isNew: false,
    };
  }

  if (!options?.force && wasDeclined(address)) {
    throw new Error("Signature declined earlier this session. Tap retry to sign.");
  }

  try {
    // AUTH-04: provisioning requires a signed ownership proof for the EVM address.
    const authHeaders = await walletRequestAuthHeaders({
      address,
      network: "evm",
      provider: provider ?? undefined,
      resource: "internal-wallet",
      method: "POST",
      resourceId: "bsv",
    });
    const response = await fetch(`${API_BASE}/user/bsv-wallet`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ evmAddress: address }),
    });
    if (!response.ok) throw new Error(`Could not load BSV/BTC/BCH addresses (${response.status}).`);
    const data = await response.json() as InternalBsvAddresses;

    // The connected wallet may have changed while signing; never bind the
    // provisioned addresses to a different owner than the one that signed.
    const current = useWalletStore.getState();
    if (current.address?.toLowerCase() !== address.toLowerCase() || current.network !== "evm") {
      throw new Error("Connected wallet changed. Try again.");
    }
    current.setInternalBsvAddress(data.bsvAddress);
    current.setInternalBtcAddress(data.btcAddress);
    current.setInternalBchAddress(data.bchAddress);
    current.setInternalBsvWalletOwner(address);
    clearDeclined(address);
    return data;
  } catch (error) {
    rememberDeclined(address);
    throw error;
  }
}
