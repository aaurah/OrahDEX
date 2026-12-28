/**
 * Explicit internal EVM provisioning for BSV-wallet users.
 *
 * This used to run automatically in an effect on every page load whenever a
 * BSV wallet was connected, popping a signature prompt on refresh. It now
 * runs ONLY from an explicit user action via provisionInternalEvmWallet.
 * The custodial EVM address is bound to the BSV owner that signed for it
 * (internalEvmWalletOwner); a different owner connecting clears it in the
 * wallet store. Seed-derived internalEvmAddress values (owner null) are
 * never overwritten — one seed, one profile.
 */

import { useWalletStore } from "@/store/useWalletStore";
import { API_BASE } from "@/lib/api";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";

function declinedKey(owner: string): string {
  return `orah-internal-evm-declined:${owner}`;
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
    // ignore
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
 * Provision (or fetch) the custodial EVM address for the connected BSV
 * wallet. Signs exactly once, through the single sign queue. Returns the
 * known address without signing when one is already bound/derived.
 */
export async function provisionInternalEvmWallet(
  options?: { force?: boolean },
): Promise<{ evmAddress: string; isNew: boolean }> {
  const state = useWalletStore.getState();
  const { address, network, provider } = state;
  if (!address || (network !== "bsv" && network !== "bsv-test")) {
    throw new Error("Connect a BSV wallet to load your EVM address.");
  }
  if (state.internalEvmAddress &&
      (state.internalEvmWalletOwner === null || state.internalEvmWalletOwner === address)) {
    return { evmAddress: state.internalEvmAddress, isNew: false };
  }
  if (!options?.force && wasDeclined(address)) {
    throw new Error("Signature declined earlier this session. Tap retry to sign.");
  }

  try {
    // AUTH-04: provisioning requires a signed ownership proof for the BSV address.
    const authHeaders = await walletRequestAuthHeaders({
      address,
      network,
      provider: provider ?? undefined,
      resource: "internal-wallet",
      method: "POST",
      resourceId: "evm",
    });
    const response = await fetch(`${API_BASE}/user/evm-wallet`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ bsvAddress: address }),
    });
    if (!response.ok) throw new Error(`Could not load EVM address (${response.status}).`);
    const data = await response.json() as { evmAddress: string; isNew: boolean };

    const current = useWalletStore.getState();
    if (current.address !== address || (current.network !== "bsv" && current.network !== "bsv-test")) {
      throw new Error("Connected wallet changed. Try again.");
    }
    current.setInternalEvmAddress(data.evmAddress);
    current.setInternalEvmWalletOwner(address);
    clearDeclined(address);
    return data;
  } catch (error) {
    rememberDeclined(address);
    throw error;
  }
}
