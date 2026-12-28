import { Router } from "express";
import rateLimit from "express-rate-limit";
import { getRouteCatalog, sameRouteAsset } from "../lib/pairRouteCatalog.js";
import { atomicAmount, slippageBasisPoints } from "../lib/routeQuoteSafety.js";
import { atomicToDecimal, getProviderQuoteDepth } from "../lib/universalLiquidity.js";
import {
  getDeployedOrderbookEscrowConfig, getEvmOrderbookEscrowConfig,
  getVerifiedEthereumOrderbookAsset, verifyEthereumMainnetRpc,
} from "../lib/evmOrderbookEscrow.js";
import { createPublicEvmReadClient } from "../lib/publicRpc.js";
import { quoteNativeEthereumAmm, type AmmReadClient } from "../lib/verifiedAmmRoute.js";
import { getActiveEthereumOrderbookPairs } from "../lib/ethereumOrderbookMarkets.js";
import { evaluateEthereumOrderbookReadiness } from "../lib/tradingReadinessPolicy.js";
import { getLifiQuote, LIFI_CHAINS, resolveLifiToken } from "../lib/lifi.js";

const router = Router();
const limiter = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: true, legacyHeaders: false });

router.get("/trading/routes/assets", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    assets: getRouteCatalog().map(({ providerIds: _providers, providerNetworks: _networks, ...asset }) => asset),
    note: "Select two exact asset identities. Listing does not imply liquidity, wallet compatibility or settlement support.",
  });
});

/** Read-only discovery. Does not reserve funds, sign, send or enable a route.
 * Wallet capabilities supplied here are hints; the existing order endpoint and
 * wallet submission flow remain the authorization and funding boundary. */
router.post("/trading/routes", limiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const input = req.body ?? {};
    const catalog = getRouteCatalog();
    const from = catalog.find(asset => asset.id === input.fromAssetId);
    const to = catalog.find(asset => asset.id === input.toAssetId);
    if (!from || !to || from.id === to.id) throw new Error("Choose two different exact chain-qualified assets");
    atomicAmount(input.amountInAtomic);
    const slippageBps = slippageBasisPoints(input.slippageBps ?? 50);
    const chainId = input.walletChainId;
    if (chainId != null && (!Number.isSafeInteger(chainId) || chainId <= 0)) throw new Error("Invalid wallet chain ID");
    const wallet = typeof input.walletAddress === "string" ? input.walletAddress : "";
    if (wallet && (!/^0x[0-9a-f]{40}$/i.test(wallet) || /^0x0{40}$/i.test(wallet))) throw new Error("Invalid wallet address");
    const routes: Array<Record<string, unknown>> = [];
    const sameChain = from.chainRef === to.chainRef;
    // RPC-09: public discovery reads run on the isolated public RPC
    // pool through the shared cascade (attestation, circuits,
    // concurrency, streamed size bound), under one per-request weighted
    // budget/deadline — never on the settlement endpoint client.
    // Settlement itself re-verifies with the settlement client at order
    // submission; nothing here authorises a trade.
    const publicClient = createPublicEvmReadClient(1);
    if (from.chainRef === "eip155:1" && to.chainRef === "eip155:1") {
      try {
      const [pairs, deployed, runtime, rpc, fromIdentity, toIdentity] = await Promise.all([
        getActiveEthereumOrderbookPairs(publicClient),
        getDeployedOrderbookEscrowConfig(publicClient),
        getEvmOrderbookEscrowConfig(publicClient),
        verifyEthereumMainnetRpc(publicClient),
        getVerifiedEthereumOrderbookAsset(from.symbol, publicClient),
        getVerifiedEthereumOrderbookAsset(to.symbol, publicClient),
      ]);
      const forward = `${from.symbol}/${to.symbol}`;
      const reverse = `${to.symbol}/${from.symbol}`;
      const symbol = pairs.includes(forward) ? forward : pairs.includes(reverse) ? reverse : null;
      const decision = evaluateEthereumOrderbookReadiness({
        walletChainId: chainId, counterpartyChainId: 1,
        activePricedPair: symbol !== null, ethereumRpcVerified: rpc,
        escrowInterfaceVerified: deployed.available,
        canonicalAssetsVerified: sameRouteAsset(from, fromIdentity) && sameRouteAsset(to, toIdentity),
        confirmedWalletLockSupported: runtime.available,
        signedLimitProtectionSupported: deployed.available,
        feeReadAndBounded: deployed.available && Number.isFinite(deployed.feeBps) && (deployed.feeBps ?? Infinity) <= 200,
        makerRefundRecoverySupported: deployed.available,
      });
      routes.push({
        id: "ethereum-orderbook", kind: "funded-limit", ...decision,
        eligible: decision.available && decision.walletCompatible && Boolean(wallet),
        requiresFreshWalletVerification: true,
        href: symbol ? `/trade/${symbol.replace("/", "-")}` : null,
        reason: !wallet && decision.available ? "Connect a signing wallet on Ethereum mainnet." : decision.reason,
        immediateFillVerified: false,
        funding: "wallet-escrow",
      });
      } catch {
        routes.push({ id: "ethereum-orderbook", kind: "funded-limit", eligible: false,
          reason: "Ethereum orderbook readiness could not be verified. Other provider checks remain separate." });
      }
    } else {
      routes.push({
        id: "native-orderbook", kind: "funded-limit", eligible: false,
        reason: sameChain
          ? "No verified funded orderbook, recipient-bound settlement and cancel/refund adapter is enabled for this chain."
          : "Cross-chain limit orders require a verified atomic two-leg settlement and refund adapter; none is enabled.",
      });
    }
    // Use only an exact catalog match in the legacy LI.FI registry. A symbol
    // fallback to another chain or another contract is never a route.
    const chainKey = (ref: string) => Object.values(LIFI_CHAINS).find(c => `eip155:${c.id}` === ref)?.key;
    const fromKey = chainKey(from.chainRef);
    const toKey = chainKey(to.chainRef);
    const lifiFrom = fromKey ? resolveLifiToken(from.symbol, fromKey) : null;
    const lifiTo = toKey ? resolveLifiToken(to.symbol, toKey) : null;
    const matches = (asset: typeof from, token: typeof lifiFrom) => Boolean(token
      && token.decimals === asset.decimals
      && token.address.toLowerCase() === (asset.tokenAddress ?? "0x0000000000000000000000000000000000000000").toLowerCase());
    if (matches(from, lifiFrom) && matches(to, lifiTo) && wallet && `eip155:${chainId}` === from.chainRef) {
      const quote = await getLifiQuote({
        fromSymbol: from.symbol, toSymbol: to.symbol, fromChain: fromKey, toChain: toKey,
        fromAmount: atomicToDecimal(input.amountInAtomic, from.decimals),
        fromAddress: wallet, toAddress: wallet, slippage: slippageBps / 10_000,
      }).catch(() => null);
      routes.push({
        id: "lifi", kind: sameChain ? "same-chain-market" : "cross-chain-market",
        eligible: false, termsVerified: Boolean(quote?.termsVerified),
        reason: quote?.executionReason ?? "No live wallet-bound quote passed exact asset, amount, recipient and slippage checks.",
        quote: quote ? {
          providerQuoteId: quote.id, fromAmountAtomic: quote.fromAmountAtomic,
          toAmountAtomic: quote.toAmountAtomic, toAmountMinAtomic: quote.toAmountMinAtomic,
          provider: quote.tool, quotedAt: new Date().toISOString(),
          executionReady: false, expiryVerified: false,
        } : null,
      });
    } else {
      routes.push({ id: "lifi", kind: "market", eligible: false,
        reason: !wallet ? "Connect a signing wallet before requesting a wallet-bound quote."
          : `eip155:${chainId}` !== from.chainRef ? "The connected wallet network does not match the exact source asset."
          : "This exact chain and contract combination has no verified LI.FI adapter." });
    }
    if (sameChain && from.id === "eip155:1/slip44:60" && wallet && chainId === 1) {
      try {
        const quote = await quoteNativeEthereumAmm(publicClient as AmmReadClient, {
          from, to, amountInAtomic: input.amountInAtomic, recipient: wallet, slippageBps,
        });
        routes.push({ id: "same-chain-amm", kind: "same-chain-market", eligible: true,
          reason: "A live direct Ethereum pool quoted this exact input. The router binds minimum output, recipient and deadline; balance, gas and signer checks still run before signing.",
          quote });
      } catch {
        routes.push({ id: "same-chain-amm", kind: "same-chain-market", eligible: false,
          reason: "No direct Ethereum AMM quote passed current chain, pool, token-behavior, precision and protected-output checks." });
      }
    } else {
      routes.push({
        id: "same-chain-amm", kind: "same-chain-market", eligible: false,
        reason: sameChain
          ? "This AMM adapter currently supports native Ethereum input to approved standard ERC-20 outputs only, with a matching Ethereum signing wallet."
          : "An AMM pool cannot directly settle two different chains. Use only a separately verified cross-chain adapter.",
      });
    }
    if (input.includeProviderSamples === true) {
      try {
        const result = await getProviderQuoteDepth({
          fromAssetId: from.id, toAssetId: to.id, amountInAtomic: input.amountInAtomic,
        });
        routes.push({ id: "provider-comparison", kind: "provider-deposit", eligible: false,
          reason: "Provider deposit quotes are separate from wallet escrow; funded settlement and recovery are not verified.",
          quotes: result.quotes, failures: result.failures });
      } catch {
        // One provider failure must not hide an independently verified orderbook.
        routes.push({ id: "provider-comparison", kind: "provider-deposit", eligible: false,
          reason: "No provider sample is verified for these exact assets and amount. Other route checks remain independent." });
      }
    }
    res.json({
      fromAssetId: from.id, toAssetId: to.id, amountInAtomic: input.amountInAtomic,
      checkedAt: new Date().toISOString(), sameChain, routes,
      eligibleRouteIds: routes.filter(route => route.eligible === true).map(route => route.id),
      transactionSent: false, orderCreated: false,
      note: "Discovery is not authorization. Recheck signer, live chain, balances, gas and slippage in the selected execution flow.",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Route verification unavailable";
    const invalid = /Choose|Amount|amount|Slippage|Invalid wallet/.test(message);
    res.status(invalid ? 400 : 503).json({ error: invalid ? message : "Route verification unavailable; no route was enabled.", transactionSent: false });
  }
});

export default router;
