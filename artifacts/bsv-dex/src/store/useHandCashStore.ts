import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { API_BASE } from '@/lib/api';

export interface HandCashProfile {
  handle:      string;
  displayName: string;
  avatarUrl:   string | null;
  paymail:     string | null;
}

interface HandCashState {
  authToken: string | null;
  profile:   HandCashProfile | null;
  balance:   number | null;

  setAuth:     (authToken: string, profile: HandCashProfile) => void;
  setBalance:  (balance: number) => void;
  disconnect:  () => void;
  isConnected: () => boolean;

  /** Fetch and cache spendable BSV balance from the API */
  fetchBalance: () => Promise<void>;
}

export const useHandCashStore = create<HandCashState>()(
  persist(
    (set, get) => ({
      authToken: null,
      profile:   null,
      balance:   null,

      setAuth:     (authToken, profile) => set({ authToken, profile }),
      setBalance:  (balance)            => set({ balance }),
      disconnect:  ()                   => set({ authToken: null, profile: null, balance: null }),
      isConnected: ()                   => !!get().authToken,

      fetchBalance: async () => {
        const { authToken } = get();
        if (!authToken) return;
        try {
          const res = await fetch(`${API_BASE}/handcash/balance`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ authToken }),
          });
          if (!res.ok) {
            if (get().authToken !== authToken) return;
            // A rejected token is dead: drop it instead of restoring a
            // stale HandCash session on every load.
            if (res.status === 401 || res.status === 403) get().disconnect();
            else set({ balance: null });
            return;
          }
          const data = await res.json();
          if (get().authToken === authToken) {
            set({ balance: typeof data.bsv === "number" && Number.isFinite(data.bsv) ? data.bsv : null });
          }
        } catch { if (get().authToken === authToken) set({ balance: null }); }
      },
    }),
    { name: "orahdex-handcash-v1" },
  ),
);
