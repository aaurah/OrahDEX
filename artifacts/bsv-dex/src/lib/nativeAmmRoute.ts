import {
  createPublicClient, createWalletClient, custom, decodeEventLog, encodeFunctionData,
  erc20Abi, http, parseAbi, type Address, type EIP1193Provider, type Hex,
} from "viem";
import { mainnet } from "viem/chains";
import { useWalletStore } from "@/store/useWalletStore";
import { CHAIN_RPC_URLS } from "./reown";

const ROUTER = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d" as Address;
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const OUTPUTS = new Set([
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  "0xdac17f958d2ee523a2206206994597c13d831ec7",
  "0x6b175474e89094c44da98b954eedeac495271d0f",
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599",
]);
const ABI = parseAbi(["function swapExactETHForTokens(uint256 amountOutMin,address[] path,address to,uint256 deadline) payable returns (uint256[])"]);

export interface NativeAmmQuote {
  adapter: "ethereum-v2-native";
  chainId: number;
  router: string;
  recipient: string;
  fromAssetId: string;
  toAssetId: string;
  outputToken: string;
  outputDecimals: number;
  fromAmountAtomic: string;
  toAmountAtomic: string;
  toAmountMinAtomic: string;
  path: string[];
  deadline: string;
  slippageBps: number;
  data: string;
}

function integer(value: string): bigint {
  if (typeof value !== "string" || !/^[1-9]\d{0,77}$/.test(value)) throw new Error("Invalid exact AMM amount");
  const raw = BigInt(value);
  if (raw >= 2n ** 256n) throw new Error("AMM amount is out of range");
  return raw;
}

/** Rebuild all calldata locally; never send provider-supplied opaque bytes. */
export function validateNativeAmmQuote(q: NativeAmmQuote, expected: {
  sender: string; fromAssetId: string; toAssetId: string; amountAtomic: string; slippageBps: number;
}, nowSeconds = Math.floor(Date.now() / 1000)): Hex {
  const amount = integer(q.fromAmountAtomic);
  const output = integer(q.toAmountAtomic);
  const minimum = integer(q.toAmountMinAtomic);
  const deadline = integer(q.deadline);
  if (q.adapter !== "ethereum-v2-native" || q.chainId !== 1 || q.router.toLowerCase() !== ROUTER
    || q.fromAssetId !== "eip155:1/slip44:60" || q.fromAssetId !== expected.fromAssetId
    || q.toAssetId !== expected.toAssetId || q.fromAmountAtomic !== expected.amountAtomic
    || q.recipient.toLowerCase() !== expected.sender.toLowerCase()
    || !/^0x[0-9a-f]{40}$/i.test(expected.sender) || /^0x0{40}$/i.test(expected.sender)
    || !OUTPUTS.has(q.outputToken.toLowerCase())
    || q.toAssetId !== `eip155:1/erc20:${q.outputToken.toLowerCase()}`
    || !Number.isInteger(expected.slippageBps) || expected.slippageBps < 0 || expected.slippageBps > 500
    || q.slippageBps !== expected.slippageBps
    || minimum !== (output * BigInt(10_000 - expected.slippageBps) + 9_999n) / 10_000n
    || amount <= 0n || deadline < BigInt(nowSeconds + 15) || deadline > BigInt(nowSeconds + 150)
    || q.path.length !== 2 || q.path[0].toLowerCase() !== WETH || q.path[1].toLowerCase() !== q.outputToken.toLowerCase()) {
    throw new Error("AMM quote does not match the selected assets, recipient, amount, slippage or deadline.");
  }
  const data = encodeFunctionData({ abi: ABI, functionName: "swapExactETHForTokens",
    args: [minimum, [WETH as Address, q.outputToken as Address], expected.sender as Address, deadline] });
  if (data.toLowerCase() !== q.data.toLowerCase()) throw new Error("AMM calldata differs from the authorized trade.");
  return data;
}

export async function executeNativeAmmQuote(
  quote: NativeAmmQuote,
  expected: Parameters<typeof validateNativeAmmQuote>[1],
  onSubmitted: (hash: string) => void,
  onWalletRequest?: () => void,
  selectionCurrent: () => boolean = () => true,
): Promise<string> {
  const initial = useWalletStore.getState();
  const assertCurrent = () => {
    const current = useWalletStore.getState();
    if (!selectionCurrent() || current.address?.toLowerCase() !== expected.sender.toLowerCase()
      || current.provider !== initial.provider || current.network !== "evm" || current.chainId !== 1) {
      throw new Error("Wallet account, connection or network changed. No automatic wallet switch is allowed.");
    }
  };
  assertCurrent();
  const data = validateNativeAmmQuote(quote, expected);
  const rpc = CHAIN_RPC_URLS[1];
  if (!rpc) throw new Error("Ethereum RPC is unavailable.");
  const publicClient = createPublicClient({ chain: mainnet, transport: http(rpc, { timeout: 12_000, retryCount: 0 }) });
  if (await publicClient.getChainId() !== 1) throw new Error("Ethereum RPC chain could not be verified.");
  const value = integer(quote.fromAmountAtomic);
  const estimatedGas = await publicClient.estimateGas({ account: expected.sender as Address, to: ROUTER, data, value });
  const gas = (estimatedGas * 120n + 99n) / 100n;
  const fees = await publicClient.estimateFeesPerGas();
  if (!fees.maxFeePerGas || fees.maxFeePerGas <= 0n || fees.maxPriorityFeePerGas == null) {
    throw new Error("A bounded Ethereum gas estimate is required.");
  }
  const balance = await publicClient.getBalance({ address: expected.sender as Address });
  if (balance < value + gas * fees.maxFeePerGas) throw new Error("Insufficient ETH for the exact swap and maximum network fee.");
  const finalPreflight = async () => {
    assertCurrent();
    validateNativeAmmQuote(quote, expected);
    if (await publicClient.getChainId() !== 1
      || await publicClient.getBalance({ address: expected.sender as Address }) < value + gas * fees.maxFeePerGas!) {
      throw new Error("Network or available ETH changed before signing.");
    }
    assertCurrent();
  };
  assertCurrent();
  if (!window.confirm([
    "Approve a wallet-funded Ethereum AMM swap?",
    `Input: ${quote.fromAmountAtomic} wei`,
    `Minimum output: ${quote.toAmountMinAtomic} atomic token units`,
    `Output token: ${quote.outputToken}`,
    `Recipient: ${expected.sender}`,
    `Router: ${ROUTER}`,
    `Maximum network fee: ${gas * fees.maxFeePerGas} wei`,
    "Funds move only if you also approve the wallet transaction. No resting limit order is created.",
  ].join("\n"))) throw new Error("Swap cancelled before wallet authorization.");
  assertCurrent();
  validateNativeAmmQuote(quote, expected);
  let hash: Hex;
  if (initial.provider === "orah-wallet") {
    const { getViemAccountForAddress } = await import("./walletSigner");
    const account = await getViemAccountForAddress(expected.sender, { title: "Authorize AMM swap", subtitle: "Unlock the selected OrahDEX wallet." });
    assertCurrent();
    if (account.address.toLowerCase() !== expected.sender.toLowerCase()) throw new Error("Unlocked wallet does not match the trade sender.");
    validateNativeAmmQuote(quote, expected);
    const wallet = createWalletClient({ chain: mainnet, account, transport: http(rpc, { retryCount: 0 }) });
    await finalPreflight();
    onWalletRequest?.();
    hash = await wallet.sendTransaction({ to: ROUTER, data, value, gas, ...fees });
  } else {
    const [{ getAppKitWagmiConfig }, { getAccount }] = await Promise.all([import("./reown-appkit"), import("@wagmi/core")]);
    const config = getAppKitWagmiConfig();
    const active = getAccount(config);
    if (!active.isConnected || active.address?.toLowerCase() !== expected.sender.toLowerCase() || !active.connector) {
      throw new Error("The selected Reown signer is not connected.");
    }
    const provider = await active.connector.getProvider() as EIP1193Provider;
    const liveChain = await provider.request({ method: "eth_chainId" });
    if (BigInt(liveChain) !== 1n) throw new Error("The live signing wallet is not on Ethereum mainnet.");
    assertCurrent();
    const current = getAccount(config);
    if (current.connector?.uid !== active.connector.uid || current.address?.toLowerCase() !== expected.sender.toLowerCase()) {
      throw new Error("The active signer changed before submission.");
    }
    validateNativeAmmQuote(quote, expected);
    const wallet = createWalletClient({ chain: mainnet, account: expected.sender as Address, transport: custom(provider, { retryCount: 0 }) });
    // One connector, one request. Never fall back to another wallet on error.
    await finalPreflight();
    // Re-read the selected signer and live wallet network after RPC awaits.
    const lastAccount = getAccount(config);
    if (lastAccount.connector?.uid !== active.connector.uid || lastAccount.address?.toLowerCase() !== expected.sender.toLowerCase()
      || BigInt(await provider.request({ method: "eth_chainId" })) !== 1n) {
      throw new Error("The signing wallet changed during final gas/balance checks.");
    }
    assertCurrent();
    onWalletRequest?.();
    hash = await wallet.sendTransaction({ to: ROUTER, data, value, gas, ...fees });
  }
  useWalletStore.getState().addPendingTx({
    hash, chainId: 1, label: `Native Ethereum AMM swap (${expected.sender.toLowerCase()})`, status: "pending",
    confirmations: 0, requiredConfirmations: 2, timestamp: Date.now(),
    explorerUrl: `https://etherscan.io/tx/${hash}`,
  });
  onSubmitted(hash);
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 120_000 });
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
    || receipt.to?.toLowerCase() !== ROUTER || receipt.from.toLowerCase() !== expected.sender.toLowerCase()) {
    throw new Error("Receipt identity differs from the submitted AMM transaction. Inspect the saved proof; do not resend.");
  }
  if (receipt.status !== "success") {
    useWalletStore.getState().updateTx(hash, { status: "failed" });
    throw new Error("AMM swap reverted on-chain.");
  }
  let received = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== quote.outputToken.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({ abi: erc20Abi, data: log.data, topics: log.topics });
      if (decoded.eventName === "Transfer" && decoded.args.to.toLowerCase() === expected.sender.toLowerCase()) received += decoded.args.value;
    } catch { /* Non-Transfer logs are not settlement evidence. */ }
  }
  if (received < integer(quote.toAmountMinAtomic)) {
    throw new Error("Transaction confirmed, but the recipient's protected token output was not verified. Do not resend; inspect the saved transaction.");
  }
  useWalletStore.getState().updateTx(hash, {
    status: "confirmed", confirmations: 2, blockNumber: Number(receipt.blockNumber),
  });
  return hash;
}
