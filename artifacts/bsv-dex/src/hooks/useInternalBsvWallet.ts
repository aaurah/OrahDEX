/**
 * useInternalBsvWallet
 *
 * When an EVM wallet is connected, provisions BTC/BSV/BCH addresses:
 *
 * 1. If Phantom's Bitcoin provider (window.phantom.bitcoin) is available in the
 *    browser, requests the user's real Bitcoin address — regardless of whether
 *    the EVM connection is via Phantom, MetaMask, or any other wallet.
 *    All three forks (BTC/BSV/BCH) use this Phantom-sourced BTC address.
 *
 * 2. If Phantom's Bitcoin provider is NOT available, falls back to a
 *    server-generated custodial sub-account.
 */

import { useEffect, useRef } from "react";
import { useWalletStore } from "@/store/useWalletStore";
import { API_BASE } from "@/lib/api";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";

async function persistToServer(evmAddress: string, provider?: string) {
  // AUTH-04: provisioning requires a signed ownership proof for the EVM address.
  const authHeaders = await walletRequestAuthHeaders({
    address: evmAddress,
    network: "evm",
    provider,
    resource: "internal-wallet",
    method: "POST",
    resourceId: "bsv",
  });
  const r = await fetch(`${API_BASE}/user/bsv-wallet`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({ evmAddress }),
  });
  if (!r.ok) throw r.status;
  return r.json() as Promise<{ bsvAddress: string; btcAddress: string; bchAddress: string; isNew: boolean }>;
}

export function useInternalBsvWallet() {
  const address            = useWalletStore(s => s.address);
  const network            = useWalletStore(s => s.network);
  const provider           = useWalletStore(s => s.provider);
  const setInternalBsv     = useWalletStore(s => s.setInternalBsvAddress);
  const setInternalBch     = useWalletStore(s => s.setInternalBchAddress);
  const setInternalBtc     = useWalletStore(s => s.setInternalBtcAddress);
  const internalBsvAddress = useWalletStore(s => s.internalBsvAddress);
  const internalBtcAddress = useWalletStore(s => s.internalBtcAddress);
  const internalBchAddress = useWalletStore(s => s.internalBchAddress);

  const provisionedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!address || network !== "evm") {
      if (!address) { setInternalBsv(null); setInternalBch(null); setInternalBtc(null); }
      return;
    }

    const refKey = `${address}:custodial`;
    if (provisionedFor.current === refKey) return;
    provisionedFor.current = refKey;

    let cancelled = false;

    (async () => {
      const allPresent = !!internalBsvAddress && !!internalBtcAddress && !!internalBchAddress;
      if (allPresent) return;

      try {
        const data = await persistToServer(address, provider ?? undefined);
        if (cancelled) return;
        setInternalBsv(data.bsvAddress);
        setInternalBtc(data.btcAddress);
        setInternalBch(data.bchAddress);
      } catch (err) {
        console.warn("[OrahDEX] Could not provision internal BSV/BTC/BCH wallet:", err);
        provisionedFor.current = null;
      }
    })();

    return () => { cancelled = true; };
  }, [address, network, internalBsvAddress, internalBtcAddress, internalBchAddress]);
}
