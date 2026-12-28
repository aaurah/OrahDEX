import { create } from "zustand";
import { persist } from "zustand/middleware";
import { playNotificationFx, showDesktopNotification } from "@/lib/notificationFx";
import { useSettingsStore } from "@/store/useSettingsStore";
import { toast } from "@/hooks/use-toast";
import { CATEGORY_OF } from "@/lib/notificationCategories";
import { shouldShowForegroundAlert } from "@/lib/mobileTradeUx.mjs";

export type NotifType =
  | "order_placed"
  | "order_filled"
  | "order_cancelled"
  | "trade"
  | "bridge"
  | "price_alert"
  | "wallet_connected"
  | "wallet_disconnected"
  | "withdrawal"
  | "liquidity"
  | "support"
  | "support_reply"
  | "info"
  | "warning"
  | "success"
  | "error"
  | "deposit";

export interface AppNotification {
  id: string;
  type: NotifType;
  title: string;
  body: string;
  timestamp: number;
  read: boolean;
  txid?: string;
  pair?: string;
  amount?: string;
  side?: "buy" | "sell";
  href?: string;
}

interface NotificationState {
  notifications: AppNotification[];
  addNotification: (n: Omit<AppNotification, "id" | "timestamp" | "read">) => void;
  markAllRead: () => void;
  markRead: (id: string) => void;
  clearAll: () => void;
  unreadCount: () => number;
}

let _idCounter = 0;
let _lastForegroundKey = "";
let _lastForegroundAt = 0;
function genId() {
  return `notif_${Date.now()}_${++_idCounter}`;
}

export const useNotificationStore = create<NotificationState>()(
  persist(
    (set, get) => ({
      notifications: [],

      addNotification: (n) => {
        const entry: AppNotification = {
          ...n,
          id: genId(),
          timestamp: Date.now(),
          read: false,
        };
        set((s) => ({
          notifications: [entry, ...s.notifications].slice(0, 100),
        }));
        // Fire sound + vibration + desktop push based on user prefs.
        // Honours DND, per-category mute, and master toggles. Silently no-ops if
        // disabled or the browser/OS doesn't support the API.
        try {
          const s = useSettingsStore.getState();
          const prefs = {
            sound:           s.soundEnabled,
            haptics:         s.hapticsEnabled,
            desktop:         s.desktopEnabled,
            dndUntil:        s.dndUntil,
            mutedCategories: s.mutedCategories,
          };
          playNotificationFx(entry.type, prefs);
          showDesktopNotification(entry, prefs);
          const foregroundKey = `${entry.type}:${entry.title}:${entry.body}`;
          if (shouldShowForegroundAlert({ visibilityState: typeof document !== "undefined" ? document.visibilityState : "hidden", dndActive: prefs.dndUntil !== null && Date.now() < prefs.dndUntil, muted: prefs.mutedCategories.includes(CATEGORY_OF[entry.type]) }) && !(foregroundKey === _lastForegroundKey && Date.now() - _lastForegroundAt < 2000)) {
            _lastForegroundKey = foregroundKey; _lastForegroundAt = Date.now();
            toast({ title: entry.title, description: entry.body, variant: entry.type === "error" || entry.type === "warning" ? "destructive" : undefined });
          }
        } catch { /* never let FX break the store */ }
      },

      markRead: (id) => {
        set((s) => ({
          notifications: s.notifications.map((n) =>
            n.id === id ? { ...n, read: true } : n,
          ),
        }));
      },

      markAllRead: () => {
        set((s) => ({
          notifications: s.notifications.map((n) => ({ ...n, read: true })),
        }));
      },

      clearAll: () => set({ notifications: [] }),

      unreadCount: () => get().notifications.filter((n) => !n.read).length,
    }),
    {
      name: "orahdex_notifs_v4",
      partialize: (s) => ({ notifications: s.notifications.slice(0, 50) }),
    },
  ),
);
