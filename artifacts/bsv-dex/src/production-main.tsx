import "./polyfills";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import App from "./App";
import "./lib/fetchRetry";
import { applyStoredTheme } from "./store/useThemeStore";
import { migrateStaleDerivedAddresses } from "./lib/walletPin";
import { wagmiAdapter } from "./lib/reown-appkit";
import { setBaseUrl } from "@workspace/api-client-react";
import { API_BASE } from "./lib/api";

// Generated API hooks use /api paths. GitHub Pages serves only static files,
// so route those hooks to the same configured API as direct fetch calls.
if (/^https?:\/\//.test(API_BASE)) setBaseUrl(new URL(API_BASE).origin);

applyStoredTheme();
migrateStaleDerivedAddresses();

const root = createRoot(document.getElementById("root")!);

root.render(
  // reconnectOnMount false: no silent wallet session restore on refresh,
  // which on iOS triggers the wallet app universal-link popup untapped.
  createElement(WagmiProvider, { config: wagmiAdapter.wagmiConfig, reconnectOnMount: false },
    createElement(App)
  )
);

window.addEventListener("error", (e) => {
  if (e.message === "ResizeObserver loop limit exceeded" || e.message === "") {
    e.stopImmediatePropagation();
    e.preventDefault();
  }
});
