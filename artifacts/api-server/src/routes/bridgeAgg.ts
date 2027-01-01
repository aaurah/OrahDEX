/**
 * /api/bridge-agg — Rabby-style bridge quote aggregator
 *
 * POST /api/bridge-agg/quote     — fan-out to all providers, score & return
 * POST /api/bridge-agg/build-tx  — build tx payload for wallet to sign
 * GET  /api/bridge-agg/chains    — supported chains
 * GET  /api/bridge-agg/tokens    — tokens per chain
 */

import { Router, type Request, type Response } from "express";
import { getQuotesAcrossProviders } from "../services/quoteAggregator.js";
import type { BridgeQuoteParams } from "../bridges/IBridgeProvider.js";
import { isAddress } from "viem";
import { executionSurfaceUnavailable } from "../lib/executionSurfacePolicy.mjs";
import { publicRouteMeta } from "../bridges/socketRouteMeta.mjs";

const router = Router();

// ── Supported chains ──────────────────────────────────────────────────────────

export const BRIDGE_CHAINS = [
  { id: 1,     name: "Ethereum",  nativeSymbol: "ETH",  color: "#627EEA", logo: "ETH"  },
  { id: 8453,  name: "Base",      nativeSymbol: "ETH",  color: "#0052FF", logo: "ETH"  },
  { id: 42161, name: "Arbitrum",  nativeSymbol: "ETH",  color: "#28A0F0", logo: "ETH"  },
  { id: 10,    name: "Optimism",  nativeSymbol: "ETH",  color: "#FF0420", logo: "ETH"  },
  { id: 137,   name: "Polygon",   nativeSymbol: "POL",  color: "#8247E5", logo: "MATIC"},
  { id: 56,    name: "BNB Chain", nativeSymbol: "BNB",  color: "#F0B90B", logo: "BNB"  },
  { id: 43114, name: "Avalanche", nativeSymbol: "AVAX", color: "#E84142", logo: "AVAX" },
];

// ── Supported tokens per chain ────────────────────────────────────────────────

const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
export const BRIDGE_TOKENS: Record<number, { symbol: string; name: string; address: string; decimals: number; isNative?: boolean }[]> = {
  1: [
    { symbol: "ETH",  name: "Ethereum",   address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDC", name: "USD Coin",   address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
    { symbol: "USDT", name: "Tether",     address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
    { symbol: "WBTC", name: "Wrapped BTC",address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", decimals: 8 },
    { symbol: "DAI",  name: "Dai",        address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18},
  ],
  8453: [
    { symbol: "ETH",  name: "Ethereum",   address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDC", name: "USD Coin",   address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    { symbol: "USDT", name: "Tether",     address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6 },
  ],
  42161: [
    { symbol: "ETH",  name: "Ethereum",   address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDC", name: "USD Coin",   address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6 },
    { symbol: "USDT", name: "Tether",     address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6 },
    { symbol: "WBTC", name: "Wrapped BTC",address: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", decimals: 8 },
  ],
  10: [
    { symbol: "ETH",  name: "Ethereum",   address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDC", name: "USD Coin",   address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6 },
    { symbol: "USDT", name: "Tether",     address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", decimals: 6 },
  ],
  137: [
    { symbol: "POL",  name: "Polygon",    address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDC", name: "USD Coin",   address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6 },
    { symbol: "USDT", name: "Tether",     address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6 },
    { symbol: "WBTC", name: "Wrapped BTC",address: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6", decimals: 8 },
  ],
  56: [
    { symbol: "BNB",  name: "BNB",        address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDT", name: "Tether",     address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18},
    { symbol: "USDC", name: "USD Coin",   address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18},
  ],
  43114: [
    { symbol: "AVAX", name: "Avalanche",  address: NATIVE,                                     decimals: 18, isNative: true },
    { symbol: "USDC", name: "USD Coin",   address: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", decimals: 6 },
    { symbol: "USDT", name: "Tether",     address: "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", decimals: 6 },
  ],
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function toWei(amount: string, decimals: number): string | null {
  try {
    if (amount.length > 80) return null;
    if (!/^\d+(?:\.\d+)?$/.test(amount)) return null;
    const parts = amount.split(".");
    const whole = parts[0];
    const fraction = parts[1] ?? "";
    if (fraction.length > decimals) return null;
    const frac = fraction.padEnd(decimals, "0");
    const converted = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac || "0");
    return converted > 0n ? converted.toString() : null;
  } catch { return null; }
}

function fromWei(wei: string, decimals: number): string {
  try {
    const n = BigInt(wei);
    const d = 10n ** BigInt(decimals);
    const whole = (n / d).toString();
    let frac = (n % d).toString().padStart(decimals, "0");
    frac = frac.replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole;
  } catch { return "0"; }
}

// ── Routes ────────────────────────────────────────────────────────────────────

export function bridgeProviderStatus(env: NodeJS.ProcessEnv = process.env) {
  // Names/presence only — never the value. Missing key means Socket
  // quotes are unavailable; there is no bundled/demo fallback key.
  const configured = Boolean(env.SOCKET_API_KEY?.trim());
  return {
    provider: "socket",
    configured,
    quoteAvailable: configured,
    executionAvailable: false,
    executionStatus: "quote_only",
    reason: configured
      ? "Socket bridge quotes are display-only; transaction building and signing are disabled."
      : "Bridge quotes unavailable: SOCKET_API_KEY is not configured on the server.",
  };
}

router.get("/status", (_req: Request, res: Response) => {
  res.json(bridgeProviderStatus());
});

router.get("/chains", (_req: Request, res: Response) => {
  res.json({ chains: BRIDGE_CHAINS, providerStatus: bridgeProviderStatus() });
});

router.get("/tokens/:chainId", (req: Request, res: Response) => {
  const chainId = parseInt(String(req.params.chainId ?? ""), 10);
  const tokens = BRIDGE_TOKENS[chainId] ?? [];
  res.json({ tokens });
});

router.post("/quote", async (req: Request, res: Response) => {
  try {
    const { fromChainId, toChainId, fromTokenAddress, toTokenAddress, amountIn, userAddress } = req.body as {
      fromChainId?: number; toChainId?: number;
      fromTokenAddress?: string; toTokenAddress?: string;
      amountIn?: string; userAddress?: string;
    };
    const sourceChainId = typeof fromChainId === "number" ? fromChainId : Number.NaN;
    const destinationChainId = typeof toChainId === "number" ? toChainId : Number.NaN;

    if (!Number.isSafeInteger(sourceChainId) || !Number.isSafeInteger(destinationChainId) ||
        !fromTokenAddress || !toTokenAddress || typeof amountIn !== "string" ||
        typeof userAddress !== "string" || !isAddress(userAddress)) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }
    if (!BRIDGE_CHAINS.some((chain) => chain.id === sourceChainId) ||
        !BRIDGE_CHAINS.some((chain) => chain.id === destinationChainId)) {
      res.status(400).json({ error: "Unsupported bridge chain" });
      return;
    }
    if (sourceChainId === destinationChainId) {
      res.status(400).json({ error: "Source and destination chains must differ" });
      return;
    }

    const fromToken = BRIDGE_TOKENS[sourceChainId]?.find(t => t.address.toLowerCase() === fromTokenAddress.toLowerCase());
    const toToken   = BRIDGE_TOKENS[destinationChainId]?.find(t => t.address.toLowerCase() === toTokenAddress.toLowerCase());
    if (!fromToken || !toToken) {
      res.status(400).json({ error: "Unsupported bridge token" });
      return;
    }
    const decimals = fromToken.decimals;
    const toDecimals = toToken.decimals;
    const amountInWei = toWei(amountIn, decimals);
    if (!amountInWei) {
      res.status(400).json({ error: "Enter a positive amount with supported token precision" });
      return;
    }

    const params: BridgeQuoteParams = { fromChainId: sourceChainId, toChainId: destinationChainId, fromTokenAddress: fromToken.address, toTokenAddress: toToken.address, amountIn: amountInWei, userAddress };
    const { quotes, bestQuote, providerError } = await getQuotesAcrossProviders(params);

    // R30-T5: routeMeta is client-visible — allowlist display fields only
    // (publicRouteMeta), for every provider.
    // Annotate with human-readable amounts
    const readable = quotes.map(q => ({
      ...q,
      routeMeta: publicRouteMeta(q.routeMeta),
      canExecute: false,
      executionStatus: "quote_only",
      amountInHuman:  fromWei(q.amountIn, decimals),
      amountOutHuman: fromWei(q.amountOut, toDecimals),
      feeHuman:       fromWei(q.fee, decimals),
    }));

    res.json({
      providerStatus: bridgeProviderStatus(),
      providerError,
      quotes: readable,
      executionStatus: "quote_only",
      executionAvailable: false,
      executionReason: "Bridge transaction construction and signing are not enabled.",
      bestQuote: bestQuote
        ? { ...bestQuote, routeMeta: publicRouteMeta(bestQuote.routeMeta), canExecute: false, executionStatus: "quote_only", amountInHuman: fromWei(bestQuote.amountIn, decimals), amountOutHuman: fromWei(bestQuote.amountOut, toDecimals), feeHuman: fromWei(bestQuote.fee, toDecimals) }
        : null,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Internal server error";
    res.status(500).json({ error: msg });
  }
});

router.post("/build-tx", async (req: Request, res: Response) => {
  const decision = executionSurfaceUnavailable("bridgeTransactions");
  res.status(503).json({ code: decision.code, error: decision.error, transactionBuilt: false });
});

export default router;
