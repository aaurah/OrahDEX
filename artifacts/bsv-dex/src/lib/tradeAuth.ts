import { getViemAccountForAddress } from "@/lib/walletSigner";
import { runWalletSignExclusive, type WalletSignWaitOptions } from "@/lib/walletSignQueue";

export interface OrderIntentMessageParams {
  walletAddress: string;
  symbol: string;
  side: string;
  quantity: string;
  type: string;
  price?: string;
  stopPrice?: string;
  chainId?: string;
  timeInForce?: string;
  nonce: string;
  expiry: string;
}

export function buildOrderIntentMessage(params: OrderIntentMessageParams): string {
  return [
    "Authorize OrahDEX order",
    `Wallet: ${params.walletAddress}`,
    `Symbol: ${params.symbol}`,
    `Side: ${params.side}`,
    `Quantity: ${params.quantity}`,
    `Type: ${params.type}`,
    `Price: ${params.price ?? ""}`,
    `Stop price: ${params.stopPrice ?? ""}`,
    `Chain ID: ${params.chainId ?? ""}`,
    `Time in force: ${params.timeInForce ?? "GTC"}`,
    `Nonce: ${params.nonce}`,
    `Expiry: ${params.expiry}`,
  ].join("\n");
}

export function buildOrderActionMessage(params: {
  walletAddress: string;
  action: string;
  orderId: string;
  nonce: string;
  expiry: string;
}): string {
  return [
    "Authorize OrahDEX order action",
    `Wallet: ${params.walletAddress}`,
    `Action: ${params.action}`,
    `Order ID: ${params.orderId}`,
    `Nonce: ${params.nonce}`,
    `Expiry: ${params.expiry}`,
  ].join("\n");
}

export async function signWalletMessage(
  address: string,
  provider: string | undefined,
  message: string,
  wagmiSign?: (args: { message: string }) => Promise<string>,
  waitOptions: WalletSignWaitOptions = {},
): Promise<string> {
  // Every EVM signature prompt serialises through the single sign queue so
  // concurrent requests never stack wallet popups. The wait is bounded
  // inside the queue slot: cancelling in the wallet app does not always
  // reject, and an unbounded wait would leave Buy/Sell loading forever
  // and block every later signature behind the hung request.
  return runWalletSignExclusive(
    () => signWalletMessageNow(address, provider, message, wagmiSign),
    waitOptions,
  );
}

async function signWalletMessageNow(
  address: string,
  provider: string | undefined,
  message: string,
  wagmiSign?: (args: { message: string }) => Promise<string>,
): Promise<string> {
  if (provider === "orah-wallet") {
    const account = await getViemAccountForAddress(address, {
      title: "Authorize trade action",
      subtitle: "Sign this wallet-specific request.",
    });
    return account.signMessage!({ message });
  }

  const hexMessage = `0x${Array.from(new TextEncoder().encode(message))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;

  if (provider === "reown") {
    const { wagmiAdapter } = await import("@/lib/reown-appkit");
    const { getConnections } = await import("@wagmi/core");
    const connection = getConnections(wagmiAdapter.wagmiConfig).find(
      (item) => item.accounts.some((account) => account.toLowerCase() === address.toLowerCase()),
    );
    if (!connection) throw new Error("The selected wallet connection does not contain this account.");
    const eip1193 = await connection.connector.getProvider() as any;
    if (!eip1193?.request) throw new Error("The selected wallet provider is unavailable. Reconnect and try again.");
    const accounts = await eip1193.request({ method: "eth_accounts" });
    if (!Array.isArray(accounts) || !accounts.some(
      (account) => typeof account === "string" && account.toLowerCase() === address.toLowerCase(),
    )) {
      throw new Error("The selected wallet account changed. Reconnect and try again.");
    }
    return await eip1193.request({ method: "personal_sign", params: [hexMessage, address] });
  }

  if (wagmiSign) {
    try {
      return await wagmiSign({ message });
    } catch (error: any) {
      const text = String(error?.message ?? "").toLowerCase();
      if (error?.code === 4001 || error?.code === "ACTION_REJECTED" ||
          text.includes("rejected") || text.includes("denied") || text.includes("cancel")) {
        throw error;
      }
      // The native provider is a fallback for wallets connected outside wagmi.
    }
  }

  const ethereum = (window as any).ethereum;
  if (!ethereum?.request) throw new Error("No EVM wallet signing provider is available.");
  const accounts = await ethereum.request({ method: "eth_accounts" });
  if (!Array.isArray(accounts) || !accounts.some(
    (account) => typeof account === "string" && account.toLowerCase() === address.toLowerCase(),
  )) {
    throw new Error("The injected wallet account does not match the selected account.");
  }
  return await ethereum.request({ method: "personal_sign", params: [hexMessage, address] });
}
