import "./index.css";
import "./polyfills";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { WagmiProvider } from "wagmi";
import App from "./App";
import { previewWagmiConfig } from "./lib/previewWagmiConfig";
import { installReadOnlyPreviewGuards } from "./lib/readOnlyPreview";
import { applyStoredTheme } from "./store/useThemeStore";

installReadOnlyPreviewGuards();
applyStoredTheme();

const element = document.getElementById("root");
if (!element) throw new Error("OrahDEX preview root is missing.");

createRoot(element).render(
  createElement(WagmiProvider, { config: previewWagmiConfig }, createElement(App)),
);
