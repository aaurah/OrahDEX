/**
 * useEscrowLocks — funds locked in the escrow contract for this wallet's open
 * orders, per asset.
 *
 * Escrow-locked coins and tokens have already left the wallet, so they are not
 * part of the free balance the order form shows as "Available". Reading them
 * separately keeps the available-for-trade number honest: what is shown as
 * available can be spent, and what is shown as escrow is already reserved for
 * an open order.
 *
 * Fails closed: an unreadable escrow balance is reported as `unavailable`
 * rather than as zero, so the trade form never presents locked funds as free.
 */

import { useEffect, useState } from "react";
import { API_BASE } from "@/lib/api";
import { cachedWalletReadHeaders } from "@/lib/walletReadProof";

export interface EscrowLocks {
  /** Escrow-locked amount per asset symbol, e.g. { ETH: 0.5, USDT: 1200 }. */
  totals: Record<string, number>;
  /** True when the escrow balances could not be read (never silently 0). */
  unavailable: boolean;
  loading: boolean;
}

const EMPTY: EscrowLocks = { totals: {}, unavailable: false, loading: false };

export function useEscrowLocks(
  walletAddress: string | null,
  refreshMs = 30_000,
): EscrowLocks {
  const [state, setState] = useState<EscrowLocks>(EMPTY);

  useEffect(() => {
    if (!walletAddress) {
      setState(EMPTY);
      return;
    }
    let alive = true;
    const load = async () => {
      setState((s) => ({ ...s, loading: true }));
      try {
        const res = await fetch(
          `${API_BASE}/orders/escrow-locked?walletAddress=${encodeURIComponent(walletAddress)}`,
          { cache: "no-store", headers: cachedWalletReadHeaders(walletAddress, "orders") },
        );
        // A static build has no API behind it: an absent route is "no escrow",
        // not an unreadable balance. Only a server error is unreadable.
        if (res.status === 404) {
          if (alive) setState({ totals: {}, unavailable: false, loading: false });
          return;
        }
        if (!res.ok) throw new Error(`escrow-locked ${res.status}`);
        const data = await res.json() as {
          totals?: Record<string, number>;
        };
        const totals: Record<string, number> = {};
        for (const [asset, amount] of Object.entries(data.totals ?? {})) {
          const value = Number(amount);
          if (Number.isFinite(value) && value > 0) totals[asset.toUpperCase()] = value;
        }
        if (!alive) return;
        setState({ totals, unavailable: false, loading: false });
      } catch {
        if (!alive) return;
        // Fail closed: keep the last known totals but mark the read as failed
        // so the UI can say the escrow figure is unavailable instead of 0.
        setState((s) => ({ ...s, unavailable: true, loading: false }));
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), refreshMs);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [walletAddress, refreshMs]);

  return state;
}
