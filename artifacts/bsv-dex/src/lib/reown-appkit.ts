import { createAppKit } from "@reown/appkit/react";
import { ConnectionController, StorageUtil } from "@reown/appkit-controllers";
import { createReownConnectionFlow } from "./reownConnectionFlow";
import { parseReownCaipAddress } from "./reown-account-sync";
import { restoreWalletSession, type WalletRestoreStatus } from "./walletSessionRestore";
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
      : ["https://orahdex.com/icon-512.png"],
  },
  // AppKit is connect/account-management only. Its built-in Swap, Send,
  // Fund/onramp and Activity/history surfaces bypass OrahDEX provider-swap
  // gates, caps, allowlists and fees, so every money feature stays off and
  // swapping happens only in the Exchange tab's own gated panel. The Reown
  // dashboard project toggles must match (swaps/onramp/activity off) — remote
  // config can re-show a surface this code disables.
  features: {
    analytics:     false,
    email:         false,   // native social login handled in WalletChooserDialog
    socials:       false,   // native social login handled in WalletChooserDialog
    onramp:        false,
    swaps:         false,
    send:          false,
    receive:       false,
    history:       false,
    activity:      false,
    smartAccounts: false,
    reownBranding: false,
  } as any,
  // Universal links work more reliably than custom wallet URI schemes in
  // mobile browsers such as Brave, which can silently return without opening
  // the installed wallet app.
  experimental_preferUniversalLinks: true,
  // Keep AppKit session persistence enabled. In @reown/appkit 1.8.x,
  // enableReconnect:false actively disconnects and DELETES the stored
  // WalletConnect session on every page load (unSyncExistingConnection +
  // universalProvider.disconnect), which left the wallet disconnected after
  // every refresh. AppKit's sync path only reads stored session accounts —
  // it does not navigate via a wallet universal link. The iOS
  // "Open this page in 'Rabby Wallet'?" popup came from the duplicate wagmi
  // reconnect-on-mount path, which stays disabled (reconnectOnMount:false
  // in production-main.tsx). The wallet app opens only from an explicit
  // Connect/trade tap via openReownModal.
  enableReconnect: true,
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

const connectionFlow = createReownConnectionFlow({
  getAccount: namespace => appKit.getAccount(namespace),
  // Read the same session map that disables AppKit's wallet list. The SDK's
  // getConnections() public helper is remote-multiWallet-feature gated and can
  // return [] even when a WalletConnect session is blocking the Connect screen.
  getConnections: () => ConnectionController.state.connections,
  ready: () => appKit.ready(),
  beforeOpen: () => { _suppressNextConnect = false; },
  confirmRecovery: () => window.confirm(
    "An inactive WalletConnect connection is blocking the wallet picker. Remove saved inactive connection records and try again? This does not delete your wallet, keys, balances or orders.",
  ),
  clearWalletConnect: namespace => {
    const connections = ConnectionController.state.connections.get(namespace) ?? [];
    for (const connection of connections) {
      if (connection.connectorId !== "walletConnect") continue;
      for (const account of connection.accounts) {
        // Only SDK connection-history metadata; never clear wallet/key storage.
        StorageUtil.deleteAddressFromConnection({
          connectorId: connection.connectorId, address: account.address, namespace,
        });
      }
    }
    ConnectionController.setConnections(
      connections.filter(connection => connection.connectorId !== "walletConnect"), namespace,
    );
    ConnectionController.resetWcConnection();
  },
  open: target => appKit.open(target),
  disconnect: () => appKit.disconnect(),
});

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

function parseReownChainId(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string") {
    const input = value.trim();
    const caip = /^eip155:([1-9]\d*)$/i.exec(input);
    if (caip) {
      const id = Number(caip[1]);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    }
    if (/^0x[0-9a-f]+$/i.test(input)) {
      try {
        const id = Number(BigInt(input));
        return Number.isSafeInteger(id) && id > 0 ? id : null;
      } catch { return null; }
    }
    if (/^[1-9]\d*$/.test(input)) {
      const id = Number(input);
      return Number.isSafeInteger(id) && id > 0 ? id : null;
    }
  }
  return null;
}

/** Resolve the chain from the active signer first; AppKit's namespace chain can
 * describe the original session rather than the wallet's current network. */
async function resolveLiveReownChainId(address: string, appKitChainId: unknown): Promise<number | null> {
  try {
    const { getAccount } = await import("wagmi/actions");
    const account = getAccount(wagmiAdapter.wagmiConfig);
    if (account.isConnected && account.address?.toLowerCase() === address.toLowerCase()) {
      const provider = await account.connector?.getProvider();
      if (provider && typeof (provider as { request?: unknown }).request === "function") {
        const live = await (provider as { request(args: { method: string }): Promise<unknown> })
          .request({ method: "eth_chainId" });
        const parsed = parseReownChainId(live);
        if (parsed) return parsed;
      }
    }
  } catch {
    // The callback's AppKit chain is a fallback only when the live signer is not ready.
  }
  return parseReownChainId(appKitChainId);
}

export function subscribeReownAccount(
  cb: (address: string | null, chainId: number, isSocialOrEmail: boolean) => void
): () => void {
  const handleAccount = (acc: any) => {
    // Restored sessions may carry only caipAddress; derive address+chain from
    // it instead of dropping a live connection (header stuck on "Connect"
    // while Reown showed the account connected).
    const caip = parseReownCaipAddress(acc?.caipAddress);
    const address: string | null =
      (typeof acc?.address === "string" && acc.address) || caip?.address || null;
    if (acc?.isConnected && address) {
      if (_suppressNextConnect) return;
      const ct: string = ((acc as any).connectorType ?? "").toUpperCase();
      const isSocialOrEmail = ct === "EMAIL" || ct === "SOCIAL" || isReownSocialOrEmail();
      const fallbackChain =
        parseReownChainId(acc.chainId) ?? caip?.chainId ??
        parseReownChainId((appKit as any).getNetwork?.()?.id) ??
        parseReownChainId((appKit as any).getNetwork?.()?.chainId);
      void resolveLiveReownChainId(address, fallbackChain).then((chainId) => {
        // Ignore a late result if the user disconnected or changed accounts while
        // the provider request was pending. Never invent Ethereum Mainnet (1).
        if (_suppressNextConnect) return;
        const current = (appKit as any).getAccount?.("eip155") ?? (appKit as any).getAccount?.();
        if (current?.isConnected === false) return;
        const currentAddress =
          current?.address ?? parseReownCaipAddress(current?.caipAddress)?.address;
        if (currentAddress && currentAddress.toLowerCase() !== address.toLowerCase()) return;
        if (chainId === null) {
          console.warn("[OrahDEX] Reown connected, but the wallet did not provide a verifiable EVM chain ID.");
          return;
        }
        cb(address, chainId, isSocialOrEmail);
      }).catch(() => {
        console.warn("[OrahDEX] Could not read the active Reown wallet chain ID.");
      });
    } else if (acc && acc.isConnected === false) {
      _suppressNextConnect = false;
      cb(null, 1, false);
    }
    // Undefined/not-yet-initialized account state is not a disconnect.
  };
  try {
    const unsub = appKit.subscribeAccount(handleAccount, "eip155");
    // subscribeAccount only fires on change: a session restored before this
    // subscription (refresh, return from wallet app) would never sync.
    // Emit the current account once, silently — no modal, no popup.
    try {
      const current = (appKit as any).getAccount?.("eip155");
      if (current?.isConnected) handleAccount(current);
    } catch { /* subscription will deliver the next change */ }
    return unsub;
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

let _silentRestore: Promise<WalletRestoreStatus> | undefined;

/**
 * Restore a still-valid wallet session after refresh WITHOUT opening the
 * wallet app. Waits for AppKit ready first (connectors register async during
 * init), then only reconnects already-authorized connectors — no new pairing
 * URI, no deeplink/universal-link navigation, no popup. The restored
 * address must match the persisted address when one is known. Expired or
 * revoked sessions report "no-session"; connected state is never faked.
 * See walletSessionRestore.ts for the full rationale.
 */
export function restoreWalletSessionSilently(
  expectedAddress?: string | null,
): Promise<WalletRestoreStatus> {
  if (_silentRestore) return _silentRestore;
  _silentRestore = (async () => {
    try {
      const { getAccount, reconnect } = await import("wagmi/actions");
      const config = wagmiAdapter.wagmiConfig;
      return await restoreWalletSession({
        ready: () => appKit.ready(),
        getConnectedAddress: () => {
          const account = getAccount(config);
          return account.isConnected ? account.address : null;
        },
        connectors: () => config.connectors,
        reconnect: (connectors) => reconnect(config, { connectors }),
        expectedAddress: expectedAddress ?? null,
      });
    } catch {
      return "unavailable" as const;
    } finally {
      // Allow a later explicit retry (e.g. after Connect) to re-check.
      setTimeout(() => { _silentRestore = undefined; }, 0);
    }
  })();
  return _silentRestore;
}

export async function openReownModal(namespace?: "eip155" | "solana" | "bip122"): Promise<boolean> {
  // Sync theme right before opening — guarantees the modal always opens in the
  // current OrahDEX theme even if the Zustand subscription hasn't fired yet
  // (e.g. the module just loaded for the first time after a theme change).
  try { syncReownTheme(readStoredOrahTheme()); } catch {}
  try {
    return await connectionFlow.open(namespace);
  } catch (e) {
    console.error("[OrahDEX] Failed to open Reown modal:", e);
    return false;
  }
}

export async function openReownOnRamp(_namespace: "eip155" | "solana"): Promise<boolean> {
  return false;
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
            Number.isInteger(token.decimals) &&
            token.decimals >= 0 && token.decimals <= 36 &&
            token.address.startsWith(`eip155:${network.chainId}:0x`) &&
            /^0x[0-9a-fA-F]{40}$/.test(token.address.slice(`eip155:${network.chainId}:`.length)),
          )
          .map(token => ({
            symbol: token.symbol.trim().toUpperCase(),
            name: token.name.trim(),
            // Bare contract address; chainId carries the chain identity.
            address: token.address.slice(`eip155:${network.chainId}:`.length),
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
  return [...new Map(results.map(token => [`eip155:${token.chainId}:${token.address.toLowerCase()}`, token])).values()];
}

export function disconnectReown(): Promise<void> {
  _suppressNextConnect = true;
  const operation = connectionFlow.disconnect();
  // Legacy fire-and-forget callers must not create an unhandled rejection.
  // Callers that await this promise still receive the failure.
  void operation.catch(() => {
    console.warn("[OrahDEX] Wallet disconnect did not complete. Reopen wallet management to retry.");
  });
  return operation;
}
