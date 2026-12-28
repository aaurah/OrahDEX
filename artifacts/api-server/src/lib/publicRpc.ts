/**
 * Shared public RPC pool + cascade (residual RPC-09).
 *
 * Every public-traffic RPC consumer — the /api/rpc proxy, the QuickNode
 * swap-price add-on, and pair-route discovery (orderbook readiness +
 * AMM quote) — goes through this one pool and this one cascade instance,
 * so pool isolation (never the settlement <CHAIN>_RPC_URL / SOLANA_RPC_URL
 * endpoint, by endpoint identity), chain attestation, circuit breakers,
 * concurrency, deadline, attempts and the streamed response-size bound
 * cannot be bypassed by a sibling route constructing its own client
 * against settlement infrastructure.
 */
import { decodeFunctionResult, encodeFunctionData, type Abi, type Address, type Hex } from "viem";
import { logger } from "./logger.js";
import {
  createRpcCascade, withPublicProvider, withPublicSolanaProvider,
  SOLANA_MAINNET_GENESIS_HASH, type RpcProvider,
} from "./rpcCascade.mjs";
import { rpcProxyDecision } from "./rpcProxyPolicy.mjs";

export { SOLANA_MAINNET_GENESIS_HASH, type RpcProvider };

function gbUrl(urlEnv: string, tokenEnv: string): string | undefined {
  const full = process.env[urlEnv];
  const token = process.env[tokenEnv];
  if (full) return full;
  if (token) return `https://go.getblock.io/${token}/`;
  return undefined;
}

const ALCHEMY_HOSTS: Record<number, string> = {
  1: "eth-mainnet.g.alchemy.com",
  56: "bnb-mainnet.g.alchemy.com",
  137: "polygon-mainnet.g.alchemy.com",
  8453: "base-mainnet.g.alchemy.com",
  42161: "arb-mainnet.g.alchemy.com",
  10: "opt-mainnet.g.alchemy.com",
  43114: "avax-mainnet.g.alchemy.com",
};

const PUBLIC_RPCS: Record<number, string> = {
  1: "https://ethereum.publicnode.com",
  56: "https://bsc-dataseed.binance.org",
  137: "https://polygon-bor.publicnode.com",
  8453: "https://base.publicnode.com",
  42161: "https://arbitrum-one.publicnode.com",
  10: "https://optimism.publicnode.com",
  43114: "https://api.avax.network/ext/bc/C/rpc",
};

/**
 * Ordered public-pool providers for an EVM chain:
 * PUBLIC_<CHAIN>_RPC_URL → QuickNode → Alchemy → GetBlock → public RPC,
 * with any entry identical to the settlement endpoint removed.
 */
export function evmPublicProviders(chainId: number): RpcProvider[] {
  const list: RpcProvider[] = [];
  const qnMap: Record<number, string | undefined> = {
    1: process.env["QN_ETH_ENDPOINT"],
    56: process.env["QN_BSC_ENDPOINT"],
    137: process.env["QN_MATIC_ENDPOINT"],
    8453: process.env["QN_BASE_ENDPOINT"],
    42161: process.env["QN_ARB_ENDPOINT"],
    10: process.env["QN_OP_ENDPOINT"],
    43114: process.env["QN_AVAX_ENDPOINT"],
  };
  const qn = qnMap[chainId];
  if (qn) list.push({ name: "quicknode", url: qn });

  const alchemyKey = process.env["ALCHEMY_API_KEY"];
  const alchemyHost = ALCHEMY_HOSTS[chainId];
  if (alchemyKey && alchemyHost) {
    list.push({ name: "alchemy", url: `https://${alchemyHost}/v2/${alchemyKey}` });
  }

  const gbMap: Record<number, [string, string]> = {
    1: ["GB_ETH_URL", "GB_ETH_TOKEN"],
    56: ["GB_BSC_URL", "GB_BSC_TOKEN"],
    137: ["GB_MATIC_URL", "GB_MATIC_TOKEN"],
    8453: ["GB_BASE_URL", "GB_BASE_TOKEN"],
    42161: ["GB_ARB_URL", "GB_ARB_TOKEN"],
    10: ["GB_OP_URL", "GB_OP_TOKEN"],
    43114: ["GB_AVAX_URL", "GB_AVAX_TOKEN"],
  };
  const gbPair = gbMap[chainId];
  if (gbPair) {
    const gb = gbUrl(gbPair[0], gbPair[1]);
    if (gb) list.push({ name: "getblock", url: gb });
  }

  const pub = PUBLIC_RPCS[chainId];
  if (pub) list.push({ name: "public", url: pub });

  return withPublicProvider(chainId, list);
}

/**
 * Ordered public-pool providers for Solana. The settlement Solana
 * endpoint identity (SOLANA_RPC_URL / QN_SOL_ENDPOINT, which the
 * settlement wallet prefers) is excluded; PUBLIC_SOLANA_RPC_URL may be
 * provisioned for this pool.
 */
export function solanaPublicProviders(): RpcProvider[] {
  const list: RpcProvider[] = [];
  if (process.env["QN_SOL_ENDPOINT"]) {
    list.push({ name: "quicknode", url: process.env["QN_SOL_ENDPOINT"]! });
  }
  if (process.env["ALCHEMY_API_KEY"]) {
    list.push({
      name: "alchemy",
      url: `https://solana-mainnet.g.alchemy.com/v2/${process.env["ALCHEMY_API_KEY"]}`,
    });
  }
  const gb = gbUrl("GB_SOL_URL", "GB_SOL_TOKEN");
  if (gb) list.push({ name: "getblock", url: gb });
  list.push({ name: "public", url: "https://api.mainnet-beta.solana.com" });
  return withPublicSolanaProvider(list);
}

/** The one shared cascade: circuits/concurrency/attestation are global. */
export const publicRpcCascade = createRpcCascade({
  onEvent: (event) => {
    logger.warn(event, "RPC provider event — trying next");
  },
});

/**
 * Read-only EVM client surface used by pair-route discovery. It is a
 * structural subset of the viem public client so readiness/AMM helpers
 * can accept either the settlement client (internal callers) or this
 * public-pool client (public-traffic callers) explicitly.
 */
export interface EvmReadClient {
  getChainId(): Promise<number>;
  getBytecode(args: { address: Address }): Promise<Hex | undefined>;
  getBlock(): Promise<{ number: bigint | null; timestamp: bigint }>;
  getBalance(args: { address: Address }): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
  readContract(args: {
    address: Address; abi: readonly unknown[]; functionName: string;
    args?: readonly unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }): Promise<any>;
}

const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;
function parseQuantity(value: unknown): bigint {
  if (typeof value !== "string" || !QUANTITY.test(value)) {
    throw new Error("Public RPC returned a malformed quantity");
  }
  return BigInt(value);
}

/**
 * Public-pool EVM read client for one discovery request. Every read is
 * policy-checked (RPC-07 schemas/cost), charged against a per-request
 * weighted budget and deadline, and executed through the shared cascade
 * with chain attestation — public traffic never touches the settlement
 * endpoint and cannot amplify provider work without bound.
 */
export function createPublicEvmReadClient(chainId = 1, {
  maxCost = 400,
  deadlineMs = 15_000,
}: { maxCost?: number; deadlineMs?: number } = {}): EvmReadClient {
  const deadline = Date.now() + deadlineMs;
  let spent = 0;
  let seq = 0;

  async function call(method: string, params: unknown[]): Promise<unknown> {
    if (Date.now() >= deadline) throw new Error("Public RPC discovery deadline exceeded");
    const body = { jsonrpc: "2.0", id: ++seq, method, params };
    const decision = rpcProxyDecision(String(chainId), body);
    if (!decision.allowed) throw new Error(`Public RPC read refused by policy: ${method}`);
    spent += decision.cost;
    if (spent > maxCost) throw new Error("Public RPC discovery cost budget exceeded");
    const providers = evmPublicProviders(chainId);
    if (!providers.length) throw new Error("No public RPC provider configured");
    const result = await publicRpcCascade.cascadeRpc(String(chainId), providers, body, {
      expectedChainId: chainId,
    });
    const data = result.body as { result?: unknown; error?: { message?: string } } | null;
    if (!data || typeof data !== "object" || data.error || !("result" in data)) {
      throw new Error(`Public RPC ${method} failed`);
    }
    return data.result;
  }

  return {
    async getChainId() {
      return Number(parseQuantity(await call("eth_chainId", [])));
    },
    async getBytecode({ address }) {
      const code = await call("eth_getCode", [address, "latest"]);
      if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) {
        throw new Error("Public RPC returned malformed bytecode");
      }
      return code === "0x" ? undefined : (code as Hex);
    },
    async getBlock() {
      const block = await call("eth_getBlockByNumber", ["latest", false]) as
        { number?: unknown; timestamp?: unknown } | null;
      if (!block || typeof block !== "object") throw new Error("Public RPC returned no block");
      return {
        number: block.number === null ? null : parseQuantity(block.number),
        timestamp: parseQuantity(block.timestamp),
      };
    },
    async getBalance({ address }) {
      return parseQuantity(await call("eth_getBalance", [address, "latest"]));
    },
    async getGasPrice() {
      return parseQuantity(await call("eth_gasPrice", []));
    },
    async readContract({ address, abi, functionName, args }) {
      const data = encodeFunctionData({
        abi: abi as Abi, functionName, args: args as readonly unknown[],
      });
      const result = await call("eth_call", [{ to: address, data }, "latest"]);
      if (typeof result !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(result)) {
        throw new Error("Public RPC returned malformed eth_call result");
      }
      return decodeFunctionResult({
        abi: abi as Abi, functionName, data: result as Hex,
      });
    },
  };
}
