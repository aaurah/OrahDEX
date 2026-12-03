import { createAppKit } from "@reown/appkit/react";
import { WagmiAdapter } from "@reown/appkit-adapter-wagmi";
import { SolanaAdapter } from "@reown/appkit-adapter-solana";
import { BitcoinAdapter } from "@reown/appkit-adapter-bitcoin";
import { BlockchainApiController } from "@reown/appkit-controllers";
import {
  mainnet, polygon, arbitrum, optimism, base, bsc, avalanche,
  linea, zkSync, scroll, sepolia,
  solana, solanaTestnet, solanaDevnet,
  bitcoin, bitcoinTestnet,
} from "@reown/appkit/networks";
import { useThemeStore } from "../store/useThemeStore";

const projectId =
  (import.meta.env.VITE_REOWN_PROJECT_ID as string | undefined) ||
  "04663615251cf13fb1b043d754e7a17f";

const networks = [
  // EVM
  mainnet, polygon, arbitrum, optimism, base, bsc, avalanche,
  linea, zkSync, scroll, sepolia,
  // Solana
  solana, solanaTestnet, solanaDevnet,
  // Bitcoin
  bitcoin, bitcoinTestnet,
] as const;

/**
 * localStorage key that persists the user's last chosen EVM chainId across sessions.
 * Read at module-load time so AppKit starts on the correct network instead of always
 * defaulting to mainnet, which would cause `subscribeAccount` to fire with chainId=1
 * and overwrite the user's Sepolia (or other testnet) selection on every refresh.
 */
const REOWN_CHAIN_KEY = "orah-reown-chain";

function readStoredChainId(): number {
  try { return parseInt(localStorage.getItem(REOWN_CHAIN_KEY) ?? "", 10) || 1; }
  catch { return 1; }
}

/** Persist the user's chosen EVM chainId so it survives page refresh. */
export function saveReownChain(chainId: number): void {
  try { localStorage.setItem(REOWN_CHAIN_KEY, String(chainId)); } catch {}
}

/** Read the stored OrahDEX theme so AppKit can open with the right themeMode. */
function readStoredOrahTheme(): "dark" | "light" | "amoled" | "system" {
  try {
    const raw = localStorage.getItem("aura-dex-theme");
    if (!raw) return "dark";
    const { state } = JSON.parse(raw);
    const t = state?.theme;
    if (t === "light" || t === "amoled" || t === "system") return t as "light" | "amoled" | "system";
    return "dark";
  } catch { return "dark"; }
}

const storedChainId = readStoredChainId();
const initialNetwork =
  (networks as readonly (typeof mainnet)[]).find((n) => n.id === storedChainId)
  ?? mainnet;

const _storedTheme = readStoredOrahTheme();
const _initialThemeMode: "dark" | "light" = _storedTheme === "light" ? "light" : "dark";

const evmNetworks = [
  mainnet, polygon, arbitrum, optimism, base, bsc, avalanche,
  linea, zkSync, scroll, sepolia,
] as const;

export const wagmiAdapter  = new WagmiAdapter({ projectId, networks: [...evmNetworks] });
export const solanaAdapter  = new SolanaAdapter();
export const bitcoinAdapter = new BitcoinAdapter();

const appKit = createAppKit({
  adapters: [wagmiAdapter, solanaAdapter, bitcoinAdapter],
  projectId,
  networks: [...networks],
  defaultNetwork: initialNetwork,
  metadata: {
    name: "OrahDEX",
    description: "OrahDEX — Multi-chain Exchange",
    url: typeof window !== "undefined" ? window.location.origin : "https://orahdex.io",
    icons: typeof window !== "undefined"
      ? [`${window.location.origin}${import.meta.env.BASE_URL}icon-512.png`]
      : ["https://orahdex.io/icon-512.png"],
    // Only advertise a native return URL inside the signed OrahDEX Android WebView.
    // Normal browser sessions keep browser-based WalletConnect redirect behavior.
    redirect: typeof window !== "undefined" && "OrahNativeNotifications" in window
      ? { native: "orahdex://" }
      : undefined,
  },
  features: {
    analytics:     false,
    email:         false,   // native social login handled in WalletChooserDialog
    socials:       false,   // native social login handled in WalletChooserDialog
    onramp:        true,
    swaps:         true,
    smartAccounts: true,
    reownBranding: false,
  } as any,
  // Universal links work more reliably than custom wallet URI schemes in
  // mobile browsers such as Brave, which can silently return without opening
  // the installed wallet app.
  experimental_preferUniversalLinks: true,
  enableWallets: true,
  themeMode: _initialThemeMode,
  themeVariables: {
    "--w3m-accent":               _storedTheme === "light" ? "#1fb757" : "#4ade80",
    "--w3m-color-mix-strength":   0,
    "--w3m-border-radius-master": "3px",
    "--w3m-font-family":          "Inter, system-ui, sans-serif",
    "--w3m-z-index":              9999,
  } as any,
});

/** Prevents the account subscription from re-connecting after intentional disconnect. */
let _suppressNextConnect = false;

/** Hides the Reown attribution element across AppKit's nested shadow roots. */
function hideReownBranding(): void {
  if (typeof window === "undefined") return;
  const styledRoots = new WeakSet<ShadowRoot>();
  const observedRoots = new WeakSet<ShadowRoot>();

  const scan = (root: Document | ShadowRoot) => {
    if (root instanceof ShadowRoot) {
      if (!styledRoots.has(root)) {
        const style = document.createElement("style");
        style.textContent = `
          wui-ux-by-reown, w3m-footer, w3m-legal-footer {
            display: none !important;
            height: 0 !important;
            visibility: hidden !important;
          }
        `;
        root.appendChild(style);
        styledRoots.add(root);
      }

      if (!observedRoots.has(root)) {
        const rootObserver = new MutationObserver(() => scan(root));
        rootObserver.observe(root, { childList: true, subtree: true });
        observedRoots.add(root);
      }
    }

    root.querySelectorAll("*").forEach((element) => {
      if (element.shadowRoot) scan(element.shadowRoot);
    });
  };

  const observer = new MutationObserver(() => scan(document));
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scan(document);
}

if (typeof window !== "undefined") {
  hideReownBranding();
}

/**
 * Converts HSL components to a #rrggbb hex string using the same algorithm
 * browsers use, so Reown token values exactly match OrahDEX's CSS variables.
 *
 * h: 0–360, s: 0–100, l: 0–100
 */
function hslToHex(h: number, s: number, l: number): string {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number): string => {
    const k = (n + h / 30) % 12;
    const val = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * val).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/**
 * Applies OrahDEX's exact theme colours directly to the AppKit CSS token variables.
 *
 * All HSL source values come directly from index.css so the Reown modal
 * always matches the app's rendered colours with zero drift.
 *
 *   DARK    — :root         background hsl(216 20%  5%)
 *   AMOLED  — html.amoled   background hsl(0   0%   0%)
 *   LIGHT   — html.light    background hsl(210 20% 98%)
 */
function applyTokenOverrides(
  theme: "dark" | "light" | "amoled" | "system",
  effective: "dark" | "light",
): void {
  if (typeof window === "undefined") return;
  const r = document.documentElement;
  const set = (k: string, v: string) => r.style.setProperty(k, v);

  if (theme === "amoled") {
    // ── html.amoled ──────────────────────────────────────────────────────────
    // Keep wallet modals aligned with the true-black app surfaces and brighter
    // green highlights used by the AMOLED palette.
    const bg      = hslToHex(0,   0,  0);
    const card    = hslToHex(0,   0,  2);
    const popover = hslToHex(0,   0,  4);
    const surface = hslToHex(0,   0,  6);
    const border  = hslToHex(0,   0, 12);
    const text    = hslToHex(210, 20, 96);
    const muted   = hslToHex(215, 18, 72);
    const accent  = hslToHex(142, 82, 66);

    set("--apkt-tokens-theme-backgroundPrimary",      bg);
    set("--apkt-tokens-theme-backgroundInvert",       "#e0e0e0");
    set("--apkt-tokens-theme-foregroundPrimary",      card);
    set("--apkt-tokens-theme-foregroundSecondary",    popover);
    set("--apkt-tokens-theme-foregroundTertiary",     surface);
    set("--apkt-tokens-theme-borderPrimary",          border);
    set("--apkt-tokens-theme-borderPrimaryDark",      hslToHex(0, 0, 15));
    set("--apkt-tokens-theme-borderSecondary",        hslToHex(0, 0, 18));
    set("--apkt-tokens-theme-overlay",                "rgba(0,0,0,0.75)");
    set("--apkt-tokens-theme-textPrimary",            text);
    set("--apkt-tokens-theme-textSecondary",          muted);
    set("--apkt-tokens-theme-textTertiary",           hslToHex(215, 18, 72));
    set("--apkt-tokens-theme-textInvert",             bg);
    set("--apkt-tokens-theme-iconDefault",            muted);
    set("--apkt-tokens-theme-iconInverse",            text);
    set("--apkt-tokens-core-backgroundAccentPrimary", accent);
    set("--apkt-tokens-core-textAccentPrimary",       accent);
    set("--apkt-tokens-core-iconAccentPrimary",       accent);
    set("--apkt-tokens-core-borderAccentPrimary",     accent);

  } else if (effective === "light") {
    // ── html.light ───────────────────────────────────────────────────────────
    // background 210 20% 98%   card/popover 0  0% 100%   secondary 210 16% 93%
    // border     210 16% 86%   foreground  216 20% 10%   muted-fg  215 16% 40%
    // primary    142 71% 42%
    const bg      = hslToHex(210, 20, 98);
    const card    = "#ffffff";
    const surface = hslToHex(210, 16, 93);
    const border  = hslToHex(210, 16, 86);
    const text    = hslToHex(216, 20, 10);
    const muted   = hslToHex(215, 16, 40);
    const accent  = hslToHex(142, 71, 42);

    set("--apkt-tokens-theme-backgroundPrimary",      bg);
    set("--apkt-tokens-theme-backgroundInvert",       text);
    set("--apkt-tokens-theme-foregroundPrimary",      card);
    set("--apkt-tokens-theme-foregroundSecondary",    card);
    set("--apkt-tokens-theme-foregroundTertiary",     surface);
    set("--apkt-tokens-theme-borderPrimary",          border);
    set("--apkt-tokens-theme-borderPrimaryDark",      hslToHex(210, 16, 78));
    set("--apkt-tokens-theme-borderSecondary",        hslToHex(210, 16, 68));
    set("--apkt-tokens-theme-overlay",                "rgba(190,205,218,0.55)");
    set("--apkt-tokens-theme-textPrimary",            text);
    set("--apkt-tokens-theme-textSecondary",          muted);
    set("--apkt-tokens-theme-textTertiary",           hslToHex(215, 16, 52));
    set("--apkt-tokens-theme-textInvert",             "#ffffff");
    set("--apkt-tokens-theme-iconDefault",            muted);
    set("--apkt-tokens-theme-iconInverse",            text);
    set("--apkt-tokens-core-backgroundAccentPrimary", accent);
    set("--apkt-tokens-core-textAccentPrimary",       accent);
    set("--apkt-tokens-core-iconAccentPrimary",       accent);
    set("--apkt-tokens-core-borderAccentPrimary",     accent);

  } else {
    // ── :root (dark) ─────────────────────────────────────────────────────────
    // background  216 20%  5%   card     216 15%  9%   popover   216 15% 12%
    // secondary   216 15% 16%   border   216 15% 16%   foreground 210 20% 90%
    // muted-fg    215 16% 55%   primary  142 71% 58%
    const bg      = hslToHex(216, 20,  5);
    const card    = hslToHex(216, 15,  9);
    const popover = hslToHex(216, 15, 12);
    const surface = hslToHex(216, 15, 16);
    const text    = hslToHex(210, 20, 90);
    const muted   = hslToHex(215, 16, 55);
    const accent  = hslToHex(142, 71, 58);

    set("--apkt-tokens-theme-backgroundPrimary",      bg);
    set("--apkt-tokens-theme-backgroundInvert",       text);
    set("--apkt-tokens-theme-foregroundPrimary",      card);
    set("--apkt-tokens-theme-foregroundSecondary",    popover);
    set("--apkt-tokens-theme-foregroundTertiary",     surface);
    set("--apkt-tokens-theme-borderPrimary",          surface);
    set("--apkt-tokens-theme-borderPrimaryDark",      hslToHex(216, 15, 20));
    set("--apkt-tokens-theme-borderSecondary",        hslToHex(216, 15, 26));
    set("--apkt-tokens-theme-overlay",                "rgba(0,0,0,0.6)");
    set("--apkt-tokens-theme-textPrimary",            text);
    set("--apkt-tokens-theme-textSecondary",          muted);
    set("--apkt-tokens-theme-textTertiary",           hslToHex(215, 16, 66));
    set("--apkt-tokens-theme-textInvert",             bg);
    set("--apkt-tokens-theme-iconDefault",            muted);
    set("--apkt-tokens-theme-iconInverse",            text);
    set("--apkt-tokens-core-backgroundAccentPrimary", accent);
    set("--apkt-tokens-core-textAccentPrimary",       accent);
    set("--apkt-tokens-core-iconAccentPrimary",       accent);
    set("--apkt-tokens-core-borderAccentPrimary",     accent);
  }
}

/**
 * Syncs AppKit's modal theme to match the active OrahDEX theme.
 * Call whenever the OrahDEX theme changes (dark / amoled / light / system).
 */
export function syncReownTheme(theme: "dark" | "light" | "amoled" | "system"): void {
  if (typeof window === "undefined") return;

  const effective: "dark" | "light" =
    theme === "light" ? "light"
    : theme === "system"
      ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : "dark";

  try {
    appKit.setThemeMode(effective);
    (appKit as any).setThemeVariables({
      "--w3m-accent":               effective === "light" ? hslToHex(142, 71, 42) : hslToHex(142, 71, 58),
      "--w3m-color-mix-strength":   0,
      "--w3m-border-radius-master": "3px",
      "--w3m-font-family":          "Inter, system-ui, sans-serif",
      "--w3m-z-index":              9999,
    });
  } catch { /* AppKit not ready */ }

  // Apply immediately, then again after AppKit's async style flush
  applyTokenOverrides(theme, effective);
  setTimeout(() => applyTokenOverrides(theme, effective), 80);
}

// Apply theme overrides immediately at module-load time so the very first
// open of the modal already reflects the stored OrahDEX theme.
if (typeof window !== "undefined") {
  const _eff: "dark" | "light" =
    _storedTheme === "light" ? "light"
    : _storedTheme === "system"
      ? (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : "dark";
  applyTokenOverrides(_storedTheme, _eff);
}

// ── Auto-sync: mirror OrahDEX theme changes into AppKit in real time ────────
// Uses a Zustand store subscription so the sync works regardless of which
// layout (desktop / mobile / any page) renders the theme switcher. No React
// useEffect needed — this subscription is active for the lifetime of the module.
if (typeof window !== "undefined") {
  useThemeStore.subscribe((state) => syncReownTheme(state.theme));
}

/**
 * Returns true when the connected account came from an email or social login
 * (i.e. Reown's embedded/smart-account wallet, not an external signer).
 * connectorType values in AppKit 1.x: "EMAIL" | "SOCIAL" | "WALLET_CONNECT" |
 * "INJECTED" | "COINBASE_SDK" | "EIP6963" | "ANNOUNCED"
 */
export function isReownSocialOrEmail(): boolean {
  try {
    const state = (appKit as any).getState?.() ?? {};
    const ct: string = (state.connectorType ?? state.connector?.type ?? "").toUpperCase();
    return ct === "EMAIL" || ct === "SOCIAL";
  } catch {
    return false;
  }
}

export function subscribeReownAccount(
  cb: (address: string | null, chainId: number, isSocialOrEmail: boolean) => void
): () => void {
  try {
    return appKit.subscribeAccount((acc: any) => {
      if (acc?.isConnected && acc?.address) {
        if (_suppressNextConnect) return;
        // acc.chainId may be a number (1) or a CAIP-2 string ("eip155:11155111").
        let chainId: number;
        if (typeof acc.chainId === "number") {
          chainId = acc.chainId;
        } else if (typeof acc.chainId === "string" && acc.chainId.includes(":")) {
          chainId = parseInt(acc.chainId.split(":")[1], 10) || 1;
        } else {
          chainId = 1;
        }
        // Detect social/email via the acc object itself (most reliable) or
        // fall back to reading appKit state.
        const ct: string = ((acc as any).connectorType ?? "").toUpperCase();
        const isSocialOrEmail = ct === "EMAIL" || ct === "SOCIAL" || isReownSocialOrEmail();
        cb(acc.address as string, chainId, isSocialOrEmail);
      } else {
        _suppressNextConnect = false;
        cb(null, 1, false);
      }
    }, "eip155");
  } catch {
    return () => {};
  }
}

/**
 * Returns the wagmi config managed by the AppKit WagmiAdapter.
 * This is the config that tracks the active WalletConnect / Reown session
 * and is DIFFERENT from the minimal wagmiConfig exported by reown.ts.
 */
export function getAppKitWagmiConfig() {
  return wagmiAdapter.wagmiConfig;
}

export async function openReownModal(namespace?: "eip155" | "solana" | "bip122"): Promise<boolean> {
  _suppressNextConnect = false;
  // Sync theme right before opening — guarantees the modal always opens in the
  // current OrahDEX theme even if the Zustand subscription hasn't fired yet
  // (e.g. the module just loaded for the first time after a theme change).
  try { syncReownTheme(readStoredOrahTheme()); } catch {}
  try {
    await appKit.open({ view: "Connect", ...(namespace ? { namespace } : {}) });
    return true;
  } catch (e) {
    console.error("[OrahDEX] Failed to open Reown modal:", e);
    return false;
  }
}

export async function openReownOnRamp(namespace: "eip155" | "solana"): Promise<boolean> {
  try { syncReownTheme(readStoredOrahTheme()); } catch {}
  try {
    await appKit.open({ view: "OnRampProviders", namespace });
    return true;
  } catch (e) {
    console.error("[OrahDEX] Failed to open Reown on-ramp:", e);
    return false;
  }
}

export interface ReownSwapCoin {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  logoUri: string | null;
  chainId: number;
  network: string;
  networkName: string;
}

const REOWN_SWAP_NETWORKS = [
  { chainId: 1, network: "ETH", networkName: "Ethereum" },
  { chainId: 137, network: "MATIC", networkName: "Polygon" },
  { chainId: 42161, network: "ARB", networkName: "Arbitrum" },
  { chainId: 10, network: "OP", networkName: "Optimism" },
  { chainId: 8453, network: "BASE", networkName: "Base" },
  { chainId: 56, network: "BSC", networkName: "BNB Chain" },
  { chainId: 43114, network: "AVAXC", networkName: "Avalanche" },
  { chainId: 59144, network: "LINEA", networkName: "Linea" },
  { chainId: 324, network: "ZKSYNC", networkName: "zkSync Era" },
  { chainId: 534352, network: "SCROLL", networkName: "Scroll" },
];

export async function fetchReownSwapCoins(chainIds?: readonly number[]): Promise<ReownSwapCoin[]> {
  const results: ReownSwapCoin[] = [];
  const networks = chainIds
    ? REOWN_SWAP_NETWORKS.filter(network => chainIds.includes(network.chainId))
    : REOWN_SWAP_NETWORKS;
  for (let offset = 0; offset < networks.length; offset += 3) {
    const batch = networks.slice(offset, offset + 3);
    const batches = await Promise.all(batch.map(async network => {
      try {
        const response = await BlockchainApiController.fetchSwapTokens({
          chainId: `eip155:${network.chainId}`,
        });
        return (response?.tokens ?? [])
          .filter(token =>
            typeof token.symbol === "string" &&
            token.symbol.trim().length > 0 &&
            typeof token.name === "string" &&
            typeof token.address === "string" &&
            token.address.toLowerCase().startsWith(`eip155:${network.chainId}:`),
          )
          .map(token => ({
            symbol: token.symbol.trim().toUpperCase(),
            name: token.name.trim(),
            address: token.address,
            decimals: token.decimals,
            logoUri: token.logoUri || null,
            chainId: network.chainId,
            network: network.network,
            networkName: network.networkName,
          }));
      } catch (error) {
        console.warn(`[OrahDEX] Reown token list unavailable for ${network.networkName}:`, error);
        return [];
      }
    }));
    results.push(...batches.flat());
  }
  return [...new Map(results.map(token => [token.address.toLowerCase(), token])).values()];
}

export function disconnectReown(): void {
  _suppressNextConnect = true;
  try {
    appKit.disconnect();
  } catch { /* */ }
}
