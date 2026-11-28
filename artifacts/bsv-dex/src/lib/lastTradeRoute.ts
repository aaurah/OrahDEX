const STORAGE_KEY = "orahdex:last-trade-route";
const DEFAULT_ROUTE = "/trade/BSV-USDT";
let lastRoute: string | null = null;

function tradeRoute(path: string): string | null {
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  const match = /^\/trade\/([a-z0-9$][a-z0-9$._-]{0,159})$/i.exec(pathname);
  if (!match || !/[-_]/.test(match[1]!) || /[-_]$/.test(match[1]!)) return null;
  return pathname;
}

/** Only pair routes update this memory; leaving Trade never resets it. */
export function rememberTradeRoute(path: string): void {
  const route = tradeRoute(path);
  if (!route) return;
  lastRoute = route;
  try { window.localStorage.setItem(STORAGE_KEY, route); }
  catch { /* Retain in-session navigation when browser storage is unavailable. */ }
}

export function getLastTradeRoute(): string {
  if (lastRoute) return lastRoute;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) lastRoute = tradeRoute(stored);
  } catch { /* First visit or unavailable browser storage uses the default. */ }
  return lastRoute ?? DEFAULT_ROUTE;
}
