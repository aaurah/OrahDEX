import React from "react";
import { createRoot } from "react-dom/client";
import { PairRouteExplorer } from "@/components/trading/PairRouteExplorer";
import { useWalletStore } from "@/store/useWalletStore";
import "@/index.css";

useWalletStore.setState({
  address: "0x1111111111111111111111111111111111111111",
  provider: "e2e-mock-wallet", chainId: 1, network: "evm", balance: null,
});
createRoot(document.getElementById("root")!).render(<React.StrictMode>
  <main className="mx-auto max-w-3xl p-4"><PairRouteExplorer /></main>
</React.StrictMode>);
