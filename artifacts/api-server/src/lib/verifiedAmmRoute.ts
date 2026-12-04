import { encodeFunctionData, parseAbi, type Address } from "viem";
import { atomicAmount, slippageBasisPoints } from "./routeQuoteSafety.js";
import type { RouteCatalogAsset } from "./pairRouteCatalog.js";

// Official Ethereum deployment, independently checked against
// https://developers.uniswap.org/docs/protocols/v2/deployments .
// Do not inherit legacy chainConfig router fallbacks on other networks.
export const ETHEREUM_V2_ROUTER = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d";
const ETHEREUM_V2_FACTORY = "0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f";
export const ETHEREUM_WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
// Deliberately narrow, standard-transfer assets already registered in OrahDEX.
// Registry expansion must not automatically enable fee-on-transfer/rebasing tokens.
const STANDARD_OUTPUTS = new Set([
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0xdac17f958d2ee523a2206206994597c13d831ec7",
  "0x6b175474e89094c44da98b954eedeac495271d0f",
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",
]);
const ROUTER_ABI = parseAbi([
  "function WETH() view returns (address)",
  "function factory() view returns (address)",
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
  "function swapExactETHForTokens(uint256 amountOutMin,address[] path,address to,uint256 deadline) payable returns (uint256[])",
]);
const FACTORY_ABI = parseAbi(["function getPair(address,address) view returns (address)"]);
const TOKEN_ABI = parseAbi(["function decimals() view returns (uint8)"]);
const PAIR_ABI = parseAbi([
  "function token0() view returns (address)", "function token1() view returns (address)",
  "function getReserves() view returns (uint112,uint112,uint32)",
]);

export interface AmmReadClient {
  getChainId(): Promise<number>;
  getBytecode(args: { address: Address }): Promise<string | undefined>;
  getBlock(): Promise<{ number: bigint | null; timestamp: bigint }>;
  readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown>;
}

/** Native-input only: no approvals, custody ledger or opaque provider calldata.
 * The router atomically enforces input, minimum output, recipient and deadline. */
export async function quoteNativeEthereumAmm(client: AmmReadClient, args: {
  from: RouteCatalogAsset;
  to: RouteCatalogAsset;
  amountInAtomic: string;
  recipient: string;
  slippageBps: number;
}) {
  if (args.from.id !== "eip155:1/slip44:60" || args.from.tokenAddress
    || args.to.chainRef !== "eip155:1" || !args.to.tokenAddress
    || args.to.tokenAddress.toLowerCase() === ETHEREUM_WETH) {
    throw new Error("This adapter supports native Ethereum to a direct Ethereum ERC-20 pool only.");
  }
  if (!STANDARD_OUTPUTS.has(args.to.tokenAddress.toLowerCase())) {
    throw new Error("Output token transfer behavior is not approved for this AMM adapter.");
  }
  if (!/^0x[0-9a-f]{40}$/i.test(args.recipient) || /^0x0{40}$/i.test(args.recipient)) {
    throw new Error("A nonzero recipient is required.");
  }
  const amount = atomicAmount(args.amountInAtomic);
  const bps = slippageBasisPoints(args.slippageBps);
  if (await client.getChainId() !== 1) throw new Error("AMM RPC returned the wrong chain.");
  const target = args.to.tokenAddress.toLowerCase() as Address;
  const router = ETHEREUM_V2_ROUTER as Address;
  const weth = ETHEREUM_WETH as Address;
  const [code, tokenCode, factory, wrapped, decimals, block] = await Promise.all([
    client.getBytecode({ address: router }), client.getBytecode({ address: target }),
    client.readContract({ address: router, abi: ROUTER_ABI, functionName: "factory" }),
    client.readContract({ address: router, abi: ROUTER_ABI, functionName: "WETH" }),
    client.readContract({ address: target, abi: TOKEN_ABI, functionName: "decimals" }),
    client.getBlock(),
  ]);
  if (!code || code === "0x" || !tokenCode || tokenCode === "0x"
    || String(wrapped).toLowerCase() !== weth
    || Number(decimals) !== args.to.decimals
    || typeof factory !== "string" || !/^0x[0-9a-f]{40}$/i.test(factory) || /^0x0{40}$/i.test(factory)
    || factory.toLowerCase() !== ETHEREUM_V2_FACTORY
    || block.number == null || block.timestamp > BigInt(Math.floor(Date.now() / 1000) + 30)
    || block.timestamp < BigInt(Math.floor(Date.now() / 1000) - 90)) {
    throw new Error("AMM deployment, asset identity or block freshness was not verified.");
  }
  const pair = await client.readContract({
    address: factory as Address, abi: FACTORY_ABI, functionName: "getPair", args: [weth, target],
  });
  if (typeof pair !== "string" || !/^0x[0-9a-f]{40}$/i.test(pair) || /^0x0{40}$/i.test(pair)) {
    throw new Error("No direct native/ERC-20 liquidity pool exists.");
  }
  const [token0, token1, reserves, amounts] = await Promise.all([
    client.readContract({ address: pair as Address, abi: PAIR_ABI, functionName: "token0" }),
    client.readContract({ address: pair as Address, abi: PAIR_ABI, functionName: "token1" }),
    client.readContract({ address: pair as Address, abi: PAIR_ABI, functionName: "getReserves" }),
    client.readContract({ address: router, abi: ROUTER_ABI, functionName: "getAmountsOut", args: [amount, [weth, target]] }),
  ]);
  const members = [String(token0).toLowerCase(), String(token1).toLowerCase()].sort().join(",");
  if (members !== [weth, target].sort().join(",") || !Array.isArray(reserves)
    || typeof reserves[0] !== "bigint" || typeof reserves[1] !== "bigint" || reserves[0] <= 0n || reserves[1] <= 0n
    || !Array.isArray(amounts) || amounts.length !== 2 || amounts[0] !== amount || typeof amounts[1] !== "bigint") {
    throw new Error("Pool identities, reserves or exact output quote failed verification.");
  }
  const output = atomicAmount(amounts[1].toString());
  const minimum = (output * BigInt(10_000 - bps) + 9_999n) / 10_000n;
  if (minimum <= 0n) throw new Error("The protected output is below one token unit.");
  const deadline = block.timestamp + 120n;
  return {
    adapter: "ethereum-v2-native" as const,
    chainId: 1, router, recipient: args.recipient.toLowerCase(),
    fromAssetId: args.from.id, toAssetId: args.to.id, outputToken: target,
    outputDecimals: args.to.decimals,
    fromAmountAtomic: amount.toString(), toAmountAtomic: output.toString(), toAmountMinAtomic: minimum.toString(),
    path: [weth, target], deadline: deadline.toString(), quotedBlock: block.number.toString(),
    slippageBps: bps, expiresAt: new Date(Number(deadline) * 1000).toISOString(),
    data: encodeFunctionData({
      abi: ROUTER_ABI, functionName: "swapExactETHForTokens",
      args: [minimum, [weth, target], args.recipient as Address, deadline],
    }),
    executionReady: true, provider: "Uniswap V2",
  };
}
