import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { logger } from "../lib/logger.js";
import { rpcProxyDecision, createRpcCostLimiter, SUPPORTED_EVM_CHAIN_IDS } from "../lib/rpcProxyPolicy.mjs";
import { publicRpcProvider, SOLANA_MAINNET_GENESIS_HASH } from "../lib/rpcCascade.mjs";
import {
  evmPublicProviders, solanaPublicProviders, publicRpcCascade,
} from "../lib/publicRpc.js";

const router = Router();

// ─────────────────────────────────────────────────────────────────────────────
// Public RPC pool (lib/publicRpc.ts): PUBLIC_<CHAIN>_RPC_URL → QuickNode →
// Alchemy → GetBlock → public RPC. Settlement <CHAIN>_RPC_URL /
// SOLANA_RPC_URL endpoints are never used here (pool isolation by
// endpoint identity). All traffic — proxy, swap price, pair-route
// discovery — shares one cascade: chain attestation (EVM chainId /
// Solana genesis hash, endpoint-specific with expiry), 429 circuit
// breakers, concurrency/deadline/attempt bounds and streamed
// response-size limits (lib/rpcCascade.mjs).
// ─────────────────────────────────────────────────────────────────────────────

const cascadeRpc = publicRpcCascade.cascadeRpc;
const cascadeHttp = publicRpcCascade.cascadeHttp;

// Per-client rolling weighted-cost budget (RPC-07): expensive methods
// burn budget faster than point reads, on top of the per-request batch
// cap and the global request-rate limiter.
const rpcCostLimiter = createRpcCostLimiter();

// Dedicated limiter for the swap-price add-on (RPC-09): it spends
// provider quota per call, so it gets a tighter budget than reads.
const priceLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "127.0.0.1"),
  handler: (_req, res) => res.status(429).json({ error: "Swap price rate limit reached — wait a moment before retrying." }),
});

function providerNames(chainId: number): string[] {
  return evmPublicProviders(chainId).map((p) => p.name);
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/rpc/:chain — cascading JSON-RPC proxy
// Accepts either a numeric EVM chainId (e.g. "1", "8453") or the string "solana".
router.post("/rpc/:chain", async (req, res) => {
  const chain = req.params["chain"] ?? "";

  // Read-only allowlist + method-specific param schemas (R17-3/RPC-07):
  // no transaction relay, signing, debug or admin methods through the
  // public proxy; broadcast via wallet provider.
  const decision = rpcProxyDecision(chain, req.body);
  if (!decision.allowed) {
    res.status(403).json({
      code: "RPC_METHOD_NOT_ALLOWED",
      error: "Only read-only JSON-RPC methods are proxied. Broadcast through the connected wallet provider.",
      method: decision.method,
      reason: decision.reason,
    });
    return;
  }
  const charge = rpcCostLimiter.charge(ipKeyGenerator(req.ip ?? "127.0.0.1"), decision.cost);
  if (!charge.allowed) {
    res.set("Retry-After", String(Math.ceil(charge.retryAfterMs / 1000)));
    res.status(429).json({
      code: "RPC_COST_BUDGET_EXCEEDED",
      error: "RPC weighted cost budget exceeded — wait a moment before retrying.",
    });
    return;
  }

  // ── Solana ────────────────────────────────────────────────────────────────
  if (chain === "solana") {
    const providers = solanaPublicProviders();
    try {
      const result = await cascadeRpc("solana", providers, req.body, {
        expectedGenesisHash: SOLANA_MAINNET_GENESIS_HASH,
      });
      res.set("X-RPC-Provider", result.provider);
      if (result.attempts.length > 1) res.set("X-RPC-Attempts", result.attempts.join(","));
      if (result.skipped.length) res.set("X-RPC-Skipped", result.skipped.join(","));
      res.status(result.status).json(result.body);
    } catch (err: unknown) {
      const attempts = (err as { attempts?: string[] }).attempts ?? [];
      logger.error({ attempts }, "All Solana RPC providers failed");
      res.status(502).json({ error: "All Solana RPC providers failed", attempts });
    }
    return;
  }

  // ── EVM (numeric chainId) ─────────────────────────────────────────────────
  // Strict chain identity: no parseInt prefixes, no unsupported chains,
  // and eth_chainId/net_version are forwarded upstream (never synthetic).
  if (!/^(0|[1-9]\d*)$/.test(chain) || !SUPPORTED_EVM_CHAIN_IDS.has(Number(chain))) {
    res.status(400).json({ error: "Unsupported chainId — use a supported numeric EVM chainId or 'solana'" });
    return;
  }
  const chainId = Number(chain);

  const providers = evmPublicProviders(chainId);
  if (!providers.length) { res.status(400).json({ error: `No RPC endpoint for chain ${chainId}` }); return; }

  try {
    const result = await cascadeRpc(String(chainId), providers, req.body, { expectedChainId: chainId });
    res.set("X-RPC-Provider", result.provider);
    if (result.attempts.length > 1) res.set("X-RPC-Attempts", result.attempts.join(","));
    if (result.skipped.length) res.set("X-RPC-Skipped", result.skipped.join(","));
    res.status(result.status).json(result.body);
  } catch (err: unknown) {
    const attempts = (err as { attempts?: string[] }).attempts ?? [];
    logger.error({ chainId, attempts }, "All RPC providers failed");
    res.status(502).json({ error: "All RPC providers failed", chainId, attempts });
  }
});

// GET /api/quicknode/swap/price — QuickNode 0x Swap add-on (addon 614).
// RPC-09: this sibling used to forward arbitrary query params straight
// to the provider with a bare fetch — no pool isolation check beyond
// name lookup, no attestation, circuit, concurrency or size bound.
// It now takes a strict param allowlist and runs through the shared
// cascade against the public pool only (a QuickNode endpoint identical
// to the settlement endpoint is already excluded from that pool).
const PRICE_PARAMS = new Set([
  "sellToken", "buyToken", "sellAmount", "buyAmount", "takerAddress",
  "slippagePercentage", "feeRecipient", "buyTokenPercentageFee",
]);
const ADDRESS_OR_SYMBOL = /^(0x[0-9a-fA-F]{40}|[A-Za-z0-9]{2,12})$/;

router.get("/quicknode/swap/price", priceLimiter, async (req, res) => {
  const rawChainId = typeof req.query["chainId"] === "string" ? req.query["chainId"] : "1";
  if (!/^(0|[1-9]\d*)$/.test(rawChainId) || !SUPPORTED_EVM_CHAIN_IDS.has(Number(rawChainId))) {
    res.status(400).json({ error: "Unsupported chainId" });
    return;
  }
  const chainId = Number(rawChainId);

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(req.query)) {
    if (key === "chainId") continue;
    if (!PRICE_PARAMS.has(key) || typeof value !== "string" || value.length > 128) {
      res.status(400).json({ error: `Unsupported swap price parameter: ${key}` });
      return;
    }
    params.set(key, value);
  }
  const sellToken = params.get("sellToken");
  const buyToken = params.get("buyToken");
  const sellAmount = params.get("sellAmount");
  const buyAmount = params.get("buyAmount");
  if (!sellToken || !buyToken || !ADDRESS_OR_SYMBOL.test(sellToken) || !ADDRESS_OR_SYMBOL.test(buyToken)
    || (sellAmount === null) === (buyAmount === null)
    || !/^\d{1,78}$/.test(sellAmount ?? buyAmount ?? "")
    || (params.has("takerAddress") && !/^0x[0-9a-fA-F]{40}$/.test(params.get("takerAddress")!))
    || (params.has("feeRecipient") && !/^0x[0-9a-fA-F]{40}$/.test(params.get("feeRecipient")!))
    || (params.has("slippagePercentage")
      && !/^(0(\.\d{1,4})?|1(\.0{1,4})?)$/.test(params.get("slippagePercentage")!))
    || (params.has("buyTokenPercentageFee")
      && !/^(0(\.\d{1,4})?|1(\.0{1,4})?)$/.test(params.get("buyTokenPercentageFee")!))) {
    res.status(400).json({
      error: "Swap price requires sellToken, buyToken and exactly one of sellAmount/buyAmount",
    });
    return;
  }

  // Public pool only, QuickNode add-on capable entry.
  const providers = evmPublicProviders(chainId).filter((p) => p.name === "quicknode");
  if (!providers.length) {
    res.status(503).json({ error: `QuickNode endpoint not configured for chain ${chainId}` });
    return;
  }
  try {
    const result = await cascadeHttp(
      String(chainId), providers,
      `/addon/614/swap/v1/price?${params.toString()}`,
      { expectedChainId: chainId },
    );
    res.set("X-RPC-Provider", result.provider);
    res.status(result.status).json(result.body);
  } catch (err) {
    const attempts = (err as { attempts?: string[] }).attempts ?? [];
    logger.error({ chainId, attempts }, "QuickNode swap price error");
    res.status(502).json({ error: "QuickNode swap price error" });
  }
});

// GET /api/quicknode/swap/quote — hard-disabled (re-audit 17, R17-3).
// This forwarded arbitrary query params to the 0x firm-quote add-on and
// returned raw signable calldata + allowance target with no auth and no
// pilot/kill gate — an N2 sibling. No frontend caller uses it. It stays an
// explicit 503, same discipline as /v1 swap building; re-enabling requires
// authenticated, taker/recipient/slippage-bound quotes behind the spot
// pilot gates and kill switch.
router.get("/quicknode/swap/quote", (_req, res) => {
  res.status(503).json({
    code: "QUICKNODE_SWAP_QUOTE_DISABLED",
    error: "Firm swap quotes are disabled. No calldata or allowance target was issued.",
  });
});

// GET /api/quicknode/status — full hybrid provider status
router.get("/quicknode/status", (_req, res) => {
  const CHAINS = [1, 56, 8453, 137, 42161, 10, 43114] as const;
  const chainNames: Record<number, string> = {
    1: "eth", 56: "bsc", 8453: "base", 137: "polygon",
    42161: "arbitrum", 10: "optimism", 43114: "avalanche",
  };

  const chains: Record<string, { primary: string; fallbacks: string[] }> = {};
  for (const id of CHAINS) {
    const names = providerNames(id);
    chains[chainNames[id]!] = { primary: names[0] ?? "none", fallbacks: names.slice(1) };
  }

  const solNames = solanaPublicProviders().map((p) => p.name);

  res.json({
    providers: {
      configured: CHAINS.some((id) => !!publicRpcProvider(id)),
      quicknode: CHAINS.some((id) => providerNames(id).includes("quicknode")),
      alchemy: !!process.env["ALCHEMY_API_KEY"],
      getblock: CHAINS.some((id) => providerNames(id).includes("getblock")),
    },
    chains,
    solana: { primary: solNames[0] ?? "none", fallbacks: solNames.slice(1) },
  });
});

export default router;
