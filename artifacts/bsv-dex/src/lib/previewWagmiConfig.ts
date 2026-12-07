import { createConfig } from "wagmi";
import { http } from "viem";
import {
  mainnet, polygon, arbitrum, optimism, base, bsc, avalanche,
  linea, zkSync, scroll, sepolia,
} from "viem/chains";

const previewChains = [
  mainnet, polygon, arbitrum, optimism, base, bsc, avalanche,
  linea, zkSync, scroll, sepolia,
] as const;

/** Public chain reads only; previews intentionally have zero wallet connectors. */
export const previewWagmiConfig = createConfig({
  chains: [...previewChains],
  connectors: [],
  transports: Object.fromEntries(previewChains.map(chain => [chain.id, http()])) as {
    [Chain in (typeof previewChains)[number] as Chain["id"]]: ReturnType<typeof http>
  },
});
