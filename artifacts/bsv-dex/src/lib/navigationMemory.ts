import { getLastTradeRoute, rememberTradeRoute } from "./lastTradeRoute";

const defaults: Record<string, string> = {
  swap: "/swap", trade: "/trade/BSV-USDT", futures: "/futures/BSV-USDT-PERP",
  markets: "/markets", explorer: "/explorer", dex: "/dex", wallet: "/wallet",
  portfolio: "/portfolio", settings: "/settings", staking: "/staking",
  liquidity: "/liquidity", genesis: "/genesis", nft: "/nft", p2p: "/p2p",
  copy: "/copy", prediction: "/prediction", keeper: "/keeper", fees: "/fees",
  sovereign: "/sovereign", tutorials: "/tutorials",
};
const pages = new Map<string, string>();
const views = new Map<string, string | null>();
const queryKeys = new Set(["tab", "view", "section", "category", "sort", "network", "chain", "quote", "from", "to"]);

function section(path: string): string | null {
  const root = path.split("/")[1] ?? "";
  return Object.hasOwn(defaults, root) ? root : null;
}

function safePage(path: string, search = ""): { section: string; path: string } | null {
  const [pathname = "", inlineSearch = ""] = path.split("?", 2);
  if (!/^\/[a-z0-9/_$.-]+$/i.test(pathname) || pathname.includes("..") || pathname.length > 220) return null;
  const root = section(pathname);
  if (!root) return null;
  // These two paths are redirects, not actual pair selections.
  if ((root === "trade" || root === "futures") && pathname === `/${root}`) return null;
  const params = new URLSearchParams(search || inlineSearch);
  const clean = new URLSearchParams();
  for (const [key, value] of params) {
    if (queryKeys.has(key) && /^[a-z0-9_$., -]{1,80}$/i.test(value)) clean.set(key, value);
  }
  const query = clean.toString();
  return { section: root, path: pathname + (query ? `?${query}` : "") };
}

/** Remember only navigation, never amounts, recipients, quotes or auth data. */
export function rememberAppPage(path: string, search = ""): void {
  rememberTradeRoute(path);
  const page = safePage(path, search);
  if (!page) return;
  const keys = page.section === "wallet" || page.section === "portfolio"
    ? [page.section, "wallet-workspace"] : [page.section];
  for (const key of keys) {
    pages.set(key, page.path);
    try { window.localStorage.setItem(`orahdex:last-page:${key}`, page.path); }
    catch { /* In-session memory still works if storage is blocked. */ }
  }
}

/** Use only for generic navigation tabs, not explicit coin/pair/detail links. */
export function getNavigationDestination(defaultPath: string, combinedWallet = false): string {
  const root = section(defaultPath);
  if (!root) return defaultPath;
  const walletWorkspace = combinedWallet && (root === "wallet" || root === "portfolio");
  const key = walletWorkspace ? "wallet-workspace" : root;
  const belongs = (page: { section: string } | null) => Boolean(page &&
    (walletWorkspace ? page.section === "wallet" || page.section === "portfolio" : page.section === root));
  // Rendered links must not point at an older page before the route effect runs.
  const current = typeof window !== "undefined"
    ? safePage(window.location?.pathname ?? "", window.location?.search ?? "")
    : null;
  if (belongs(current)) return current!.path;
  if (root === "trade") return getLastTradeRoute();
  let stored = pages.get(key);
  if (!stored) {
    try { stored = window.localStorage.getItem(`orahdex:last-page:${key}`) ?? undefined; }
    catch { /* Use this section's normal landing page. */ }
  }
  const valid = stored ? safePage(stored) : null;
  return belongs(valid) ? valid!.path : defaults[defaultPath.slice(1)] ?? defaultPath;
}

export function readViewChoice<T extends string | null>(key: string, initial: T, allowed: readonly T[]): T {
  let stored = views.get(key);
  if (stored === undefined) {
    try { stored = window.localStorage.getItem(`orahdex:view:${key}`) ?? undefined; }
    catch { /* Use the normal view on first visit. */ }
  }
  return stored !== undefined && allowed.includes(stored as T) ? stored as T : initial;
}

export function rememberViewChoice(key: string, value: string | null): void {
  views.set(key, value);
  try {
    if (value === null) window.localStorage.removeItem(`orahdex:view:${key}`);
    else window.localStorage.setItem(`orahdex:view:${key}`, value);
  }
  catch { /* Keep view choices in memory without persisting any trading state. */ }
}
