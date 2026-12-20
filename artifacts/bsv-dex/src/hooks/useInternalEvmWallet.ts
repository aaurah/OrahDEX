/**
 * useInternalEvmWallet
 *
 * When a BSV wallet is connected, automatically provisions a custodial EVM
 * sub-account on OrahDEX. The private key never leaves the server; only the
 * EVM address is returned and stored in the wallet store so UI components
 * can use it for display and order routing.
 *
 * IMPORTANT: If an EVM address is already known (e.g. the user was on EVM and
 * switched to BSV, so internalEvmAddress was saved by switchNetworkType), this
 * hook is a no-op — it never overwrites an existing address with a new
 * custodial keypair.
 */

import { useEffect, useRef } from "react";
import { useWalletStore } from "@/store/useWalletStore";
import { API_BASE } from "@/lib/api";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";

export function useInternalEvmWallet() {
  const address            = useWalletStore(s => s.address);
  const network            = useWalletStore(s => s.network);
  const provider           = useWalletStore(s => s.provider);
  const setInternalEvm     = useWalletStore(s => s.setInternalEvmAddress);
  const internalEvmAddress = useWalletStore(s => s.internalEvmAddress);

  const provisionedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!address || (network !== "bsv" && network !== "bsv-test")) {
      // Do NOT clear internalEvmAddress here — it belongs to the user's seed phrase
      // and must survive disconnects / network switches so the NFT profile stays
      // on the same address ("one seed, one profile").  It is only cleared by
      // connect() when a genuinely new Orah seed phrase is detected.
      return;
    }

    if (internalEvmAddress) return;

    if (provisionedFor.current === address) return;
    provisionedFor.current = address;

    // AUTH-04: provisioning requires a signed ownership proof for the BSV address.
    walletRequestAuthHeaders({
      address,
      network,
      provider: provider ?? undefined,
      resource: "internal-wallet",
      method: "POST",
      resourceId: "evm",
    }).then(authHeaders => fetch(`${API_BASE}/user/evm-wallet`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders },
      body: JSON.stringify({ bsvAddress: address }),
    }))
      .then(r => r.ok ? r.json() : Promise.reject(r.status))
      .then((data: { evmAddress: string; isNew: boolean }) => {
        setInternalEvm(data.evmAddress);
      })
      .catch(err => {
        console.warn("[OrahDEX] Could not provision internal EVM wallet:", err);
        provisionedFor.current = null;
      });
  }, [address, network, internalEvmAddress]);
}
