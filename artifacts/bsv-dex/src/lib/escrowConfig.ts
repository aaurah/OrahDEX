import { parseAbi } from "viem";

// MUST use parseAbi() — viem's encodeFunctionData throws silently on raw strings.
export const ESCROW_ABI = parseAbi([
  "function lockETH(bytes32 orderId) external payable",
  "function lockERC20(bytes32 orderId, address token, uint256 amount) external",
  "function release(bytes32 orderId, address recipient) external",
  "function cancel(bytes32 orderId) external",
  "function getDeposit(bytes32 orderId) external view returns (address depositor, address token, uint256 amount, uint64 lockedAt, bool released)",
  "function getDepositorOrders(address depositor) external view returns (bytes32[])",
  "event OrderLocked(bytes32 indexed orderId, address indexed depositor, address indexed token, uint256 amount)",
  "event OrderReleased(bytes32 indexed orderId, address indexed recipient, address token, uint256 amount)",
  "event OrderCancelled(bytes32 indexed orderId, address indexed depositor, address token, uint256 amount)",
]);

export const ORDERBOOK_ESCROW_ABI = parseAbi([
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function isRelayer(address) view returns (bool)",
  "function deriveOrderId(address maker,bytes32 nonce) view returns (bytes32)",
  "function settledFills(bytes32) view returns (bool)",
  "function settledFillHashes(bytes32) view returns (bytes32)",
  "function openOrder(bytes32 nonce,uint8 side,address baseToken,address quoteToken,uint256 baseAmount,uint256 quoteAmount,uint256 limitPriceX18,uint64 expiresAt) payable",
  "function settle(bytes32 settlementId,bytes32 buyOrderId,bytes32 sellOrderId,uint256 baseAmount,uint256 grossQuoteAmount)",
  "function cancel(bytes32 orderId)",
  "function setRelayer(address relayer,bool authorised)",
  "function pause()",
  "function unpause()",
  "function orders(bytes32) view returns (address maker,address baseToken,address quoteToken,uint256 originalBaseAmount,uint256 remainingBaseAmount,uint256 remainingEscrowAmount,uint256 limitPriceX18,uint64 expiresAt,uint8 side,bool active)",
]);

/**
 * Escrow contract address per EVM chainId.
 *
 * Addresses remain available only for reading legacy deposits and user-initiated
 * cancellation. New generic escrow locks are disabled: the legacy deployed
 * contract lets its relayer choose an arbitrary release recipient. The listed
 * Sepolia address is a recovery lookup hint, not independent deployment proof.
 */
export const ESCROW_ADDRESSES: Record<number, string> = {
  11155111: "0x4deb6023abD9E1C640aDa35201be8ff591d21cF2",  // legacy Sepolia; read/cancel only
};
/** Historical relayer address; not used for new releases. */
export const RELAYER_ADDRESS = "0x5A391a3A2d6d885C412FE24be624126694de08dA";
/** Default chainId for legacy escrow recovery only. */
export const ESCROW_CHAIN_ID = 11155111;
/** New locks through the legacy generic escrow are disabled on every chain. */
export function isEscrowSupported(chainId: number): boolean {
  void chainId;
  return false;
}
