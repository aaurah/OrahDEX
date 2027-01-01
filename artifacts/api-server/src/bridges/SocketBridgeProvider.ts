/**
 * SocketBridgeProvider — real bridge quotes via Socket (socket.tech) v2 API.
 *
 * Socket aggregates Across V2, Stargate, Hop, Connext, cBridge, and many more.
 * The API key comes only from the SOCKET_API_KEY environment variable
 * (name only here, never a value in source). Without it the provider
 * reports unavailable instead of using any bundled/demo key.
 *
 * Docs: https://docs.socket.tech/socket-api/v2
 */

import type { IBridgeProvider, BridgeQuoteParams, BridgeQuote, BuildTxParams, BuiltTx } from "./IBridgeProvider.js";
import { logger } from "../lib/logger.js";
import { createHash } from "node:crypto";
import { socketPublicRouteMeta } from "./socketRouteMeta.mjs";

const SOCKET_API_BASE = "https://api.socket.tech/v2";
function socketApiKey(): string | null {
  const key = process.env.SOCKET_API_KEY?.trim();
  return key ? key : null;
}
const TIMEOUT_MS      = 12_000;

function socketHeaders() {
  const key = socketApiKey();
  if (!key) throw new Error("Bridge quotes unavailable: SOCKET_API_KEY is not configured on the server.");
  return { "API-KEY": key, "Content-Type": "application/json" };
}

interface SocketProtocol {
  name: string;
  displayName?: string;
  icon?: string;
}

interface SocketStep {
  type: string;
  protocol?: SocketProtocol;
  bridgeSlippage?: number;
  swapSlippage?: number;
  fromAmount?: string;
  toAmount?: string;
}

interface SocketUserTx {
  userTxType?: string;
  txType?: string;
  chainId?: number;
  steps?: SocketStep[];
}

interface SocketRoute {
  routeId?: string;
  fromAmount?: string;
  toAmount?: string;
  serviceTime?: number;
  maxServiceTime?: number;
  totalGasFeesInUsd?: number;
  outputValueInUsd?: number;
  inputValueInUsd?: number;
  usedBridgeNames?: string[];
  userTxs?: SocketUserTx[];
}

function extractBridgeName(route: SocketRoute): string {
  const step = route.userTxs?.[0]?.steps?.find(s => s.type === "bridge" || s.protocol);
  if (step?.protocol?.displayName) return step.protocol.displayName;
  if (step?.protocol?.name)        return step.protocol.name.replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase());
  if (route.usedBridgeNames?.[0])  return route.usedBridgeNames[0].replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase());
  return "Bridge";
}

export class SocketBridgeProvider implements IBridgeProvider {
  id = "socket";

  async getQuotes(params: BridgeQuoteParams): Promise<BridgeQuote[]> {
    const url = new URL(`${SOCKET_API_BASE}/quote`);
    url.searchParams.set("fromChainId",       String(params.fromChainId));
    url.searchParams.set("toChainId",         String(params.toChainId));
    url.searchParams.set("fromTokenAddress",  params.fromTokenAddress);
    url.searchParams.set("toTokenAddress",    params.toTokenAddress);
    url.searchParams.set("fromAmount",        params.amountIn);
    url.searchParams.set("userAddress",       params.userAddress ?? "0x0000000000000000000000000000000000000001");
    url.searchParams.set("sort",              "output");
    url.searchParams.set("uniqueRoutesPerBridge", "true");
    url.searchParams.set("isContractCall",    "false");
    url.searchParams.set("maxUserTxs",        "1");
    url.searchParams.set("bridgeWithGas",     "false");
    url.searchParams.set("bridgeWithInsurance","false");

    const r = await fetch(url.toString(), {
      headers: socketHeaders(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(`Socket /quote HTTP ${r.status}: ${body.slice(0, 200)}`);
    }

    const data = await r.json() as { success?: boolean; result?: { routes?: SocketRoute[] }; message?: string };
    if (!data.success) throw new Error(`Socket quote error: ${data.message ?? "unknown"}`);

    const routes: SocketRoute[] = data.result?.routes ?? [];
    if (routes.length === 0) {
      logger.info({ fromChainId: params.fromChainId, toChainId: params.toChainId }, "Socket: no routes available for this pair");
      return [];
    }

    return routes.slice(0, 5).map((route, i) => this.mapRoute(route, i, params));
  }

  private mapRoute(route: SocketRoute, _index: number, params: BridgeQuoteParams): BridgeQuote {
    const bridgeName  = extractBridgeName(route);
    const routeShort  = createHash("sha256")
      .update(`${route.routeId ?? `route-${_index}`}:${JSON.stringify(route)}`)
      .digest("hex")
      .slice(0, 16);
    const bridgeSlug  = bridgeName.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
    const providerId  = `socket:${bridgeSlug}:${routeShort}`;

    const amountIn  = params.amountIn;
    const amountOut = route.toAmount ?? "0";

    let fee = "0";
    try {
      const inBig  = BigInt(amountIn);
      const outBig = BigInt(amountOut);
      fee = inBig > outBig ? (inBig - outBig).toString() : "0";
    } catch { fee = "0"; }

    const slippageBps = Math.round(
      (route.userTxs?.[0]?.steps?.find(s => s.type === "bridge")?.bridgeSlippage ?? 0.5) * 100
    );

    return {
      providerId,
      fromChainId:      params.fromChainId,
      toChainId:        params.toChainId,
      fromTokenAddress: params.fromTokenAddress,
      toTokenAddress:   params.toTokenAddress,
      amountIn,
      amountOut,
      fee,
      estimatedTimeSeconds: route.serviceTime ?? 300,
      slippageBps,
      // R30-T5: routeMeta is returned to the client. Never embed the raw
      // Socket route (userTxs/steps/internal fields) in it — display fields
      // only. Bridge execution is quote-only/disabled, so no client-held
      // route object is needed (or trusted) to build a transaction.
      routeMeta: socketPublicRouteMeta({
        bridgeName,
        gasFeesUsd: route.totalGasFeesInUsd ?? 0,
        outputUsd:  route.outputValueInUsd   ?? 0,
      }),
    };
  }

  async buildTx(_params: BuildTxParams): Promise<BuiltTx> {
    // R30-T5: fail closed. Quotes no longer carry the raw Socket route to
    // the client, and a client-supplied route object must never be trusted
    // to build a signable transaction. Bridge execution stays disabled
    // (quote-only) until a server-side, re-quoted build path is audited.
    throw new Error("Bridge transaction building is disabled (quote-only); no route is retained for execution.");
  }
}
