/**
 * zoraSwap.mjs — gated, non-custodial Zora (Uniswap V4) swap intent
 * builder for the official Base coins, with trade-referral hookData.
 *
 * HARD-GATED OFF: ZORA_SWAP_ROUTING_ENABLED is a hardcoded false, not an
 * env flag. The API route refuses with 503 and the UI renders a disabled
 * control. Enabling requires its own reviewed change (Universal Router
 * calldata encoding + simulation + re-audit), not a config flip.
 *
 * When enabled later, the user signs from their own wallet; the server
 * holds no keys, credits no ledger balance and takes no custody. The
 * swap's hookData is abi.encode(tradeReferralAddress) — exactly 32
 * bytes — so the Zora hook pays the trade referral (4% of total fees on
 * creator/content coins at protocol v2.2.0+, per Zora docs) to
 * Parminder's fresh wallet on every routed swap.
 *
 * Eligibility checked on Base 2026-12-24 via getPoolKey()/hooks():
 *  - $auragroup: fee 10000 (1%), hook 0xC8d0…9040 — current-style pool.
 *  - $orahdex creator/content/tag + MTOD: fee 8388608 (dynamic-fee
 *    flag), hook 0x0469…450c — older hook; trade-referral payout on
 *    these is UNVERIFIED and must not be promised.
 * Pool keys are read from the coin contract at build time by the
 * caller and validated here against the allowlisted coin; nothing is
 * hardcoded per coin beyond the registry.
 */
import { OFFICIAL_ORAHDEX_COINS } from "./officialCoins.mjs";

export const ZORA_SWAP_ROUTING_ENABLED = false;
export const ZORA_SWAP_CHAIN_ID = 8453;
/** Parminder's fresh wallet (2026-12-20 rotation). Never the compromised one. */
export const ZORA_TRADE_REFERRAL_ADDRESS =
  "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
export const ZORA_SWAP_MAX_SLIPPAGE_BPS = 1000; // 10%
export const ZORA_SWAP_MIN_SLIPPAGE_BPS = 10; // 0.1%
export const ZORA_SWAP_MAX_DEADLINE_SECONDS = 1200; // 20 min
/** Pilot caps: 0.1 ETH-equivalent in, 1,000,000 coin units out-side. */
export const ZORA_SWAP_MAX_AMOUNT_IN_WEI = 100_000_000_000_000_000n;
export const ZORA_SWAP_MAX_AMOUNT_IN_COIN = 1_000_000n * 10n ** 18n;

const BASE_COINS = OFFICIAL_ORAHDEX_COINS.filter(
  (c) => c.chain === "base" && c.chainId === ZORA_SWAP_CHAIN_ID,
);
export const ZORA_SWAP_ALLOWLIST = Object.freeze(
  BASE_COINS.map((c) => c.address.toLowerCase()),
);

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** abi.encode(address): 12 zero bytes + 20 address bytes = 32 bytes. */
export function encodeTradeReferralHookData(address = ZORA_TRADE_REFERRAL_ADDRESS) {
  if (!ADDRESS_RE.test(address)) throw new Error("invalid referral address");
  return "0x" + "0".repeat(24) + address.slice(2).toLowerCase();
}

export function isAllowlistedZoraCoin(address) {
  return (
    typeof address === "string" &&
    ZORA_SWAP_ALLOWLIST.includes(address.toLowerCase())
  );
}

function toBigInt(value, field) {
  try {
    const v = BigInt(value);
    if (v <= 0n) throw new Error("not positive");
    return v;
  } catch {
    throw new Error(`invalid ${field}`);
  }
}

/**
 * Validate a swap request and build the V4 swap intent. Pure function:
 * no network, no keys, no ledger. Throws Error with a stable message on
 * any refusal. `poolKey` must come from the coin's getPoolKey() and
 * contain the allowlisted coin as one currency.
 */
export function buildZoraSwapIntent(input, nowSeconds = Math.floor(Date.now() / 1000)) {
  const {
    chainId,
    coinAddress,
    direction, // "buy" (backing -> coin) | "sell" (coin -> backing)
    amountIn,
    quotedAmountOut,
    slippageBps = 500,
    deadlineSeconds,
    recipient,
    poolKey,
  } = input ?? {};

  if (chainId !== ZORA_SWAP_CHAIN_ID) throw new Error("wrong chain");
  if (!isAllowlistedZoraCoin(coinAddress)) throw new Error("coin not allowlisted");
  if (direction !== "buy" && direction !== "sell") throw new Error("invalid direction");
  if (!ADDRESS_RE.test(recipient ?? "")) throw new Error("invalid recipient");
  if (
    !Number.isInteger(slippageBps) ||
    slippageBps < ZORA_SWAP_MIN_SLIPPAGE_BPS ||
    slippageBps > ZORA_SWAP_MAX_SLIPPAGE_BPS
  ) {
    throw new Error("slippage out of bounds");
  }
  const deadline = deadlineSeconds ?? nowSeconds + 600;
  if (
    !Number.isInteger(deadline) ||
    deadline <= nowSeconds ||
    deadline > nowSeconds + ZORA_SWAP_MAX_DEADLINE_SECONDS
  ) {
    throw new Error("deadline out of bounds");
  }

  const amountInWei = toBigInt(amountIn, "amountIn");
  const cap = direction === "buy" ? ZORA_SWAP_MAX_AMOUNT_IN_WEI : ZORA_SWAP_MAX_AMOUNT_IN_COIN;
  if (amountInWei > cap) throw new Error("amountIn exceeds pilot cap");
  const quoted = toBigInt(quotedAmountOut, "quotedAmountOut");
  const minAmountOut = (quoted * BigInt(10_000 - slippageBps)) / 10_000n;
  if (minAmountOut <= 0n) throw new Error("minAmountOut is zero");

  const coin = coinAddress.toLowerCase();
  const c0 = poolKey?.currency0?.toLowerCase?.();
  const c1 = poolKey?.currency1?.toLowerCase?.();
  if (!ADDRESS_RE.test(c0 ?? "") || !ADDRESS_RE.test(c1 ?? "") || (c0 !== coin && c1 !== coin)) {
    throw new Error("poolKey does not contain allowlisted coin");
  }
  if (!ADDRESS_RE.test(poolKey?.hooks ?? "")) throw new Error("poolKey hooks invalid");
  const coinIsCurrency0 = c0 === coin;
  const zeroForOne = direction === "buy" ? !coinIsCurrency0 : coinIsCurrency0;

  return Object.freeze({
    chainId: ZORA_SWAP_CHAIN_ID,
    coinAddress: coin,
    direction,
    recipient,
    poolKey: {
      currency0: c0,
      currency1: c1,
      fee: poolKey.fee,
      tickSpacing: poolKey.tickSpacing,
      hooks: poolKey.hooks.toLowerCase(),
    },
    zeroForOne,
    amountSpecified: (-amountInWei).toString(), // exact-input
    minAmountOut: minAmountOut.toString(),
    slippageBps,
    deadline,
    hookData: encodeTradeReferralHookData(),
    tradeReferralAddress: ZORA_TRADE_REFERRAL_ADDRESS,
    nonCustodial: true,
    ledgerAsset: false,
    depositCrediting: false,
  });
}
