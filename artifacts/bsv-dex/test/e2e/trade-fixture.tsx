import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider, createConfig, http } from "wagmi";
import { mainnet } from "viem/chains";
import { TooltipProvider } from "@/components/ui/tooltip";
import { OrderForm } from "@/components/trading/OrderForm";
import { MobileTrade } from "@/pages/mobile/MobileTrade";
import { useWalletStore } from "@/store/useWalletStore";
import "@/index.css";

const query = new URLSearchParams(window.location.search);
const address = "0x1111111111111111111111111111111111111111";
const chainId = Number(query.get("chain") ?? "1");
const view = query.get("view") ?? "desktop";
const provider = query.get("reown") === "1" ? "reown" : "e2e-mock-wallet";

useWalletStore.setState({
  address,
  provider,
  network: "evm",
  chainId,
  balance: null,
  isConnecting: false,
});

const wagmiConfig = createConfig({
  chains: [mainnet],
  transports: { [mainnet.id]: http(`${window.location.origin}/api/rpc/1`) },
  connectors: [],
});
const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false },
  },
});

function Fixture() {
  return view === "mobile"
    ? <MobileTrade symbol="A8-ETH" />
    : <div className="mx-auto max-w-md p-4">
        {/* Keep a one-unit order above the legacy USD minimum in the test fixture. */}
        <OrderForm symbol="A8/ETH" currentPrice={1} />
      </div>;
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <Fixture />
        </TooltipProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </React.StrictMode>,
);
