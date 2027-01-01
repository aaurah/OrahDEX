import { Router } from "express";
import { and, eq, gt, like, ne, or } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { marketsTable, ordersTable } from "@workspace/db/schema";
import { BOT_ADDRESS } from "../lib/liquidityBot.js";
import { EVM_CHAINS } from "../lib/evmHtlc.js";
import {
  getDeployedOrderbookEscrowConfig,
  getEvmOrderbookEscrowConfig,
  getOrderbookRelayerAddresses,
  getVerifiedEthereumOrderbookAsset,
  verifyEthereumMainnetRpc,
} from "../lib/evmOrderbookEscrow.js";
import { getActiveEthereumOrderbookPairs } from "../lib/ethereumOrderbookMarkets.js";
import {
  classifyOrderbookObservation,
  evaluateEthereumOrderbookReadiness,
  resolvePairNetworkIdentity,
} from "../lib/tradingReadinessPolicy.js";
import { spotReadinessStatus, spotPilotDecision, pilotReadinessEligibility, parseSpotLimitConfig } from "../lib/spotTradingFlags.mjs";
import { unverifiedMoneyPathStatus } from "../lib/unverifiedMoneyPaths.mjs";
import { isMatchableQuantity } from "../lib/orderMatchingAmounts.js";

const router = Router();

const NON_EVM_NETWORKS = [
  {
    id: "bsv",
    name: "Bitcoin SV",
    reason: "External BSV orders do not yet pass a spendable UTXO into the wallet-order route, and the matcher does not settle that UTXO atomically.",
  },
  {
    id: "bsv-test",
    name: "Bitcoin SV Testnet",
    reason: "No testnet wallet-orderbook escrow and complete order lifecycle is enabled.",
  },
  {
    id: "btc",
    name: "Bitcoin",
    reason: "No verified Bitcoin wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "bch",
    name: "Bitcoin Cash",
    reason: "No verified Bitcoin Cash wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "ltc",
    name: "Litecoin",
    reason: "No verified Litecoin wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "doge",
    name: "Dogecoin",
    reason: "No verified Dogecoin wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "sol",
    name: "Solana",
    reason: "Wallet signing exists, but this order book has no verified Solana escrow settlement and refund/recovery path.",
  },
  {
    id: "tron",
    name: "TRON",
    reason: "No verified TRON wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "xrp",
    name: "XRP Ledger",
    reason: "No verified XRP Ledger wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "ton",
    name: "TON",
    reason: "No verified TON wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "near",
    name: "NEAR",
    reason: "No verified NEAR wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "sui",
    name: "Sui",
    reason: "No verified Sui wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "apt",
    name: "Aptos",
    reason: "No verified Aptos wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "ada",
    name: "Cardano",
    reason: "No verified Cardano wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "xlm",
    name: "Stellar",
    reason: "No verified Stellar wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "atom",
    name: "Cosmos",
    reason: "No verified Cosmos wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "dot",
    name: "Polkadot",
    reason: "No verified Polkadot wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "algo",
    name: "Algorand",
    reason: "No verified Algorand wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
  {
    id: "xmr",
    name: "Monero",
    reason: "No verified Monero wallet-funding, order escrow, settlement, and refund adapter is wired to this order book.",
  },
] as const;

function normalizeSymbol(raw: unknown): string | null {
  const upper = String(raw ?? "").trim().toUpperCase();
  const symbol = upper.includes("/") ? upper : upper.replace("-", "/");
  if (!/^[A-Z0-9][A-Z0-9._-]{0,23}\/[A-Z0-9][A-Z0-9._-]{0,23}$/.test(symbol)) return null;
  return symbol;
}

router.get(["/trading/readiness", "/order-engine/status"], async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const symbol = normalizeSymbol(req.query.symbol);
  if (!symbol) {
    res.status(400).json({ error: "A valid symbol such as BSV/USDT is required." });
    return;
  }

  const rawWalletChainId = req.query.walletChainId;
  const walletChainId = rawWalletChainId == null || rawWalletChainId === ""
    ? null
    : Number(rawWalletChainId);
  if (walletChainId != null && (!Number.isSafeInteger(walletChainId) || walletChainId <= 0)) {
    res.status(400).json({ error: "walletChainId must be a positive integer." });
    return;
  }

  const rawWalletAddress = req.query.walletAddress;
  const walletAddress = typeof rawWalletAddress === "string" && rawWalletAddress.trim()
    ? rawWalletAddress.trim()
    : null;
  if (rawWalletAddress != null && rawWalletAddress !== "" &&
      (!walletAddress || !/^0x[0-9a-fA-F]{40}$/.test(walletAddress))) {
    res.status(400).json({ error: "walletAddress must be a valid EVM address." });
    return;
  }

  try {
    const [market] = await db
      .select({
        symbol: marketsTable.symbol,
        baseAsset: marketsTable.baseAsset,
        quoteAsset: marketsTable.quoteAsset,
        type: marketsTable.type,
        status: marketsTable.status,
        enabled: marketsTable.enabled,
        lastPrice: marketsTable.lastPrice,
      })
      .from(marketsTable)
      .where(eq(marketsTable.symbol, symbol))
      .limit(1);

    const [escrowConfig, deployedEscrow, supportedPairs, ethereumRpcVerified] = await Promise.all([
      getEvmOrderbookEscrowConfig(),
      getDeployedOrderbookEscrowConfig(),
      getActiveEthereumOrderbookPairs(),
      verifyEthereumMainnetRpc(),
    ]);
    const matcherEnabled = process.env.EVM_ORDERBOOK_MATCHING_ENABLED === "true";
    const escrowEnabled = process.env.EVM_ORDERBOOK_ESCROW_ENABLED === "true";
    const relayerGasReady =
      matcherEnabled &&
      escrowEnabled &&
      deployedEscrow.available &&
      escrowConfig.available;
    const activePricedPair = Boolean(
      market &&
      market.status === "active" &&
      market.enabled &&
      Number(market.lastPrice) > 0 &&
      market.baseAsset.toUpperCase() === symbol.split("/")[0] &&
      market.quoteAsset.toUpperCase() === symbol.split("/")[1]
    );
    const pairEligible = supportedPairs.includes(symbol);
    const canonicalAssetsVerified = pairEligible;
    const ethereumOrderbook = evaluateEthereumOrderbookReadiness({
      walletChainId,
      counterpartyChainId: 1,
      activePricedPair: activePricedPair && pairEligible,
      ethereumRpcVerified,
      escrowInterfaceVerified: deployedEscrow.available,
      canonicalAssetsVerified,
      confirmedWalletLockSupported: escrowConfig.available,
      signedLimitProtectionSupported: deployedEscrow.available,
      feeReadAndBounded:
        deployedEscrow.available &&
        Number.isFinite(deployedEscrow.feeBps) &&
        (deployedEscrow.feeBps ?? Infinity) <= 200,
      makerRefundRecoverySupported: deployedEscrow.available,
    });

    const openOrders = await db
      .select({
        side: ordersTable.side,
        price: ordersTable.price,
        remainingQuantity: ordersTable.remainingQuantity,
        fundingRef: ordersTable.fundingRef,
      })
      .from(ordersTable)
      .where(and(
        eq(ordersTable.symbol, symbol),
        eq(ordersTable.status, "open"),
        eq(ordersTable.type, "limit"),
        gt(ordersTable.expiry, String(Math.floor(Date.now() / 1000))),
        ne(ordersTable.walletAddress, BOT_ADDRESS),
        or(
          like(ordersTable.fundingRef, "ledger:%"),
          like(ordersTable.fundingRef, "evm-order:1:%"),
        ),
      ));
    // Dust remainders stay escrow-backed/cancellable but are not
    // matchable book liquidity — readiness must agree with the book.
    const validOrders = openOrders.filter(order =>
      Number(order.price) > 0 &&
      isMatchableQuantity(order.remainingQuantity) &&
      (order.side === "buy" || order.side === "sell")
    );
    const bookObservation = classifyOrderbookObservation({
      querySucceeded: true,
      eligibleOrderCount: validOrders.length,
    });
    const escrowOrderCount = validOrders.filter(order =>
      order.fundingRef?.startsWith("evm-order:1:")
    ).length;
    const [base, quote] = symbol.split("/");
    const ethereumAssets = pairEligible
      ? await Promise.all([
          getVerifiedEthereumOrderbookAsset(base),
          getVerifiedEthereumOrderbookAsset(quote),
        ])
      : [];
    const pairIdentity = resolvePairNetworkIdentity({
      marketExists: Boolean(market),
      expectedAssets: [base, quote],
      verifiedEthereumAssets: ethereumAssets,
    });
    // R30 T1: readiness carries derived relayer address(es) so a
    // relayer-as-trader (or unknown relayer) reads not placeable,
    // identically to admission/matcher/settlement.
    const pilotOptions = { relayerAddresses: getOrderbookRelayerAddresses() };
    const spotPilot = spotPilotDecision(process.env, pilotOptions);
    const aggregateCaps = parseSpotLimitConfig(process.env);
    const aggregateHeadroom = await (async () => {
      const walletAggregateCap = aggregateCaps.error ? null : aggregateCaps.maxWalletAggregateNotional;
      const systemAggregateCap = aggregateCaps.error ? null : aggregateCaps.maxSystemAggregateNotional;
      try {
        // Mirror order admission exactly (orders.ts R26-9/ER-R01):
        // fills plus in-flight settlements; filled*price only bounds a
        // buy, so a NULL-total sell/in-flight row is unknown. Readiness
        // must not classify exposure differently from the money path.
        const { rows } = await pool.query<{
          system_used: string; system_unknown: number;
          wallet_used: string; wallet_unknown: number;
        }>(
          `SELECT
             COALESCE(SUM(COALESCE(total::numeric, filled_quantity::numeric * price::numeric)), 0)::text AS system_used,
             COUNT(*) FILTER (WHERE total IS NULL AND ((filled_quantity::numeric > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')))::int AS system_unknown,
             COALESCE(SUM(COALESCE(total::numeric, filled_quantity::numeric * price::numeric)) FILTER (
               WHERE $2::text IS NOT NULL AND lower(wallet_address) = lower($2)
             ), 0)::text AS wallet_used,
             COUNT(*) FILTER (
               WHERE $2::text IS NOT NULL AND lower(wallet_address) = lower($2)
                 AND total IS NULL AND ((filled_quantity::numeric > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending'))
             )::int AS wallet_unknown
           FROM orders
           WHERE (filled_quantity::numeric > 0
                  OR status IN ('processing', 'settlement_pending'))
             AND upper(split_part(symbol, '/', 2)) = upper($1)`,
          [quote, walletAddress],
        );
        const row = rows[0];
        const scope = (cap: string | null, used: string | undefined, unknown: number, supplied = true) => {
          const reliable = supplied && cap !== null && unknown === 0;
          return {
            cap,
            used: used ?? "0",
            headroom: reliable
              ? String(Math.max(Number(cap) - Number(used ?? 0), 0))
              : null,
            unknownCount: unknown,
            reliable,
            reason: reliable ? null
              : !supplied ? "wallet_not_supplied"
              : cap === null ? "aggregate_cap_not_configured"
              : "aggregate_prior_unknown_rows",
          };
        };
        return {
          quoteAsset: quote,
          snapshotOnly: true,
          system: scope(systemAggregateCap, row?.system_used, Number(row?.system_unknown ?? 0)),
          wallet: scope(walletAggregateCap, row?.wallet_used, Number(row?.wallet_unknown ?? 0), Boolean(walletAddress)),
        };
      } catch {
        return {
          quoteAsset: quote,
          snapshotOnly: true,
          system: { cap: systemAggregateCap, used: null, headroom: null, unknownCount: null, reliable: false, reason: "aggregate_query_failed" },
          wallet: { cap: walletAggregateCap, used: null, headroom: null, unknownCount: null, reliable: false, reason: "aggregate_query_failed" },
        };
      }
    })();
    const pilotEligibility = pilotReadinessEligibility(
      { symbol, walletAddress },
      process.env,
      pilotOptions,
    );
    const routeAvailable = ethereumOrderbook.available;
    const escrowReason = escrowConfig.available
      ? null
      : "reason" in escrowConfig
        ? escrowConfig.reason
        : "escrow_not_verified";
    const placeability = (() => {
      const base = { orderSizeChecked: false as const };
      if (pairIdentity.state !== "verified") {
        return { ...base, state: "pair_unverified", code: "PAIR_IDENTITY_UNVERIFIED", reason: pairIdentity.reason };
      }
      if (!spotPilot.allowed) {
        return { ...base, state: "pilot_unavailable", code: spotPilot.code, reason: spotPilot.error };
      }
      if (!pilotEligibility.pairAllowed) {
        return { ...base, state: "pair_not_in_rollout", code: pilotEligibility.code, reason: pilotEligibility.error };
      }
      if (pilotEligibility.walletAllowed === null) {
        return { ...base, state: "wallet_required", code: pilotEligibility.code, reason: pilotEligibility.error };
      }
      if (pilotEligibility.walletAllowed !== true) {
        return { ...base, state: "wallet_not_in_rollout", code: pilotEligibility.code, reason: pilotEligibility.error };
      }
      if (walletChainId !== 1) {
        return {
          ...base,
          state: "wallet_chain_required",
          code: "WALLET_CHAIN_REQUIRED",
          reason: "Connect the allowlisted pilot wallet on Ethereum mainnet (chain ID 1).",
        };
      }
      if (!matcherEnabled || !escrowEnabled) {
        return {
          ...base,
          state: "activation_disabled",
          code: !matcherEnabled ? "matching_disabled" : "escrow_disabled",
          reason: !matcherEnabled
            ? "Ethereum wallet order matching is disabled or paused by admin."
            : "Ethereum wallet escrow is disabled or paused by admin.",
        };
      }
      if (!escrowConfig.available) {
        return {
          ...base,
          state: "escrow_unavailable",
          code: escrowReason,
          reason: escrowReason === "escrow_paused"
            ? "Ethereum escrow settlement is paused by the contract owner. New orders are disabled; cancellation remains available."
            : "Ethereum escrow and relayer readiness did not pass. New orders are disabled.",
        };
      }
      if (!routeAvailable || !ethereumOrderbook.walletCompatible) {
        return { ...base, state: "route_unavailable", code: "ROUTE_UNAVAILABLE", reason: ethereumOrderbook.reason };
      }
      return {
        ...base,
        state: "eligible",
        code: null,
        reason: "Allowlisted pilot wallet and pair are eligible subject to preflight order-size, signature, funding-lock and final server checks.",
      };
    })();
    const canPlaceEthereumLimit = placeability.state === "eligible";

    const evmNetworks = Object.values(EVM_CHAINS)
      .sort((left, right) => left.chainId - right.chainId)
      .map(chain => ({
        chainId: chain.chainId,
        name: chain.name,
        runtimeChainIdVerified: chain.chainId === 1 && ethereumRpcVerified,
        orderbook: chain.chainId === 1 && ethereumOrderbook.available
          ? "available"
          : "disabled",
        reason: chain.chainId === 1 && ethereumOrderbook.available
          ? "Same-chain Ethereum escrow only; actual customer orders determine available liquidity."
          : chain.chainId === 1
            ? ethereumOrderbook.reason
            : "No verified wallet-orderbook escrow settlement and refund/recovery path for this chain.",
        htlcContractConfigured: Boolean(chain.contractAddress),
        configurationAloneEnablesTrading: false,
      }));

    const providerMarket = market?.type === "simpleswap" || market?.type === "letsexchange";
    res.json({
      backend: "replit-orderbook",
      symbol,
      checkedAt: new Date().toISOString(),
      // Tranche 3B spot readiness flags (default OFF) + rollout limits.
      spotFlags: spotReadinessStatus(process.env, pilotOptions),
      // Re-audit 15 A1 hard-disabled surfaces (env cannot re-enable).
      unverifiedPaths: unverifiedMoneyPathStatus(process.env),
      spotPilot,
      aggregateHeadroom,
      activation: {
        matcherEnabled,
        escrowEnabled,
        relayerGasReady,
        relayerReason: escrowReason,
        relayerStatus: escrowConfig.relayerStatus,
        mainnetRpcVerified: ethereumRpcVerified,
        escrowInterfaceVerified: deployedEscrow.available,
      },
      market: market
        ? {
            listingActive: activePricedPair,
            type: market.type,
            lastPrice: market.lastPrice,
          }
        : { listingActive: false, type: null, lastPrice: null },
      pairIdentity,
      routes: {
        ethereumWalletOrderbook: {
          ...ethereumOrderbook,
          // Backward-compatible route availability, not permission for the
          // connected wallet to place. Strict eligibility is canPlaceLimit.
          available: routeAvailable,
          routeAvailable,
          pilotEligible: pilotEligibility.pilotAllowed && pilotEligibility.pairAllowed,
          walletEligible: pilotEligibility.walletAllowed,
          placeability,
          chainId: 1,
          feeBps: routeAvailable ? deployedEscrow.feeBps : null,
          assets: ethereumAssets.filter(Boolean),
          canPlaceLimit: canPlaceEthereumLimit,
          immediateLiquidity: escrowOrderCount > 0,
          immediateLiquidityNote: escrowOrderCount > 0
            ? "Verified Ethereum escrow orders are resting; execution still depends on price crossing and order size."
            : "No Ethereum escrow-backed customer orders are resting. A limit order can wait, but an immediate fill is not available from this route.",
        },
        walletToWalletOrderbook: {
          available: canPlaceEthereumLimit,
          routeAvailable,
          route: canPlaceEthereumLimit ? "ethereum-mainnet-orderbook" : null,
          chainId: canPlaceEthereumLimit ? 1 : null,
          feeBps: routeAvailable ? deployedEscrow.feeBps : null,
          reason: placeability.reason,
        },
        orderbook: {
          state: bookObservation,
          source: "verified-open-orders-only",
          eligibleOrderCount: validOrders.length,
          note: bookObservation === "empty"
            ? "The database query succeeded and returned no eligible open limit orders. Provider depth and synthetic quotes are not included."
            : bookObservation === "resting_orders"
              ? "Only open, unexpired ledger-funded or Ethereum escrow-funded limit orders are counted."
              : "Orderbook ingestion could not be verified.",
        },
        providerSwap: {
          state: "execution-disabled",
          available: false,
          orderbookLiquidity: false,
          reason: providerMarket
            ? "Provider quotes may be shown for comparison, but provider swap execution is hard-disabled and is not executable orderbook depth."
            : "Provider swap execution is hard-disabled; quotes and existing-order status do not create executable depth.",
        },
        bridgeExecution: {
          available: false,
          quoteOnly: true,
          reason: "Bridge quotes remain display-only; transaction construction and signing are unavailable.",
        },
        crossChainOrderbook: {
          available: false,
          reason: "Cross-chain orderbook fills are not enabled. EVM counterparties must be on the same verified chain; other networks need a verified two-chain settlement and refund path.",
        },
        onchainAmm: {
          available: false,
          reason: "No live mainnet pool reserves and wallet execution route were verified. The legacy wallet quote is based on reference prices, not an executable pool quote.",
        },
        internalLedgerAmm: {
          available: false,
          reason: "Ledger-based pools are a separate balance model and are not presented as wallet-to-wallet trading or external-wallet liquidity.",
        },
        virtualAmmSimulation: {
          simulationAvailable: true,
          liveTradingAvailable: false,
          simulationOnly: true,
          reason: "Genesis uses seed prices and virtual treasury depth for explicitly simulated paper trades; it is not real market liquidity or wallet settlement.",
        },
        externalVenueDepth: {
          available: true,
          executable: false,
          reason: "Aggregated Gate.io/MEXC depth is display-only and cannot be filled through OrahDEX.",
        },
      },
      networkCoverage: {
        evm: evmNetworks,
        nonEvm: NON_EVM_NETWORKS.map(network => ({
          id: network.id,
          name: network.name,
          orderbook: "disabled",
          reason: network.reason,
        })),
      },
    });
  } catch (error: any) {
    req.log.warn({ err: error?.message, symbol }, "Trading readiness could not be verified");
    res.status(503).json({
      error: "Trading route readiness could not be verified. Order entry remains subject to server-side checks.",
      symbol,
    });
  }
});

export default router;
