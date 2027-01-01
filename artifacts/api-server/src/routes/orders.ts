import { Router, type IRouter } from "express";
import { db, pool } from "@workspace/db";
import { ordersTable, marketsTable, tradesTable } from "@workspace/db/schema";
import { eq, and, lte, gte, ne, isNotNull, isNull, like, notLike, or, desc, asc, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { BOT_ADDRESS } from "../lib/liquidityBot.js";
import { getBsvChainStatus, queryHtlcStatus } from "../lib/bsvChainMonitor.js";
import { pushNotification } from "../lib/notifQueue.js";
import { recordTradeMetric, getMetricsSummary } from "../lib/tradeMetrics.js";
import { unlockFunds, getBalances } from "../lib/ledger.js";
import { isReservedLedgerIdentity, assertLedgerIdentityAllowed } from "../lib/reservedLedgerIdentity.mjs";
import { verifyAndLockFunding }  from "../lib/fundingVerifier.js";
import { settleSpotFill }        from "../lib/spotSettlement.js";
import { parseUnits, formatUnits, mulPriceQty, mulDiv, pow10 } from "../lib/money.js";
import {
  orderDecimal,
  orderPriceAllowsFill,
  planEvmOrderbookFill,
  remainingIocLockRaw,
  isDustRemainderRaw,
} from "../lib/orderMatchingAmounts.js";
import { isSameChainExternalEvmCounterOrder } from "../lib/evmOrderMatching.js";
import { initiateEvmHtlcSession, EVM_CHAINS } from "../lib/evmHtlc.js";
import {
  settleEscrowMatch,
  isEscrowChain,
  findEscrowDeposits,
  checkEscrowLegDeposit,
  ESCROW_ADDRESSES,
} from "../lib/escrowRelayer.js";
import type { WalletSource }     from "../lib/orderIntent.js";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { recordPlatformFee } from "../lib/feeCollector.js";
import { BoundedMap } from "../lib/boundedMap.js";
import { insertOrderThenRecordNonce } from "../lib/orderNonceCommit.mjs";
import { TOKEN_REGISTRY, getTokenInfo, isNativeAsset } from "../lib/tokenRegistry.js";
import {
  EVM_ORDERBOOK_RECOVERY_CURSOR_RETENTION_MS,
  getEvmOrderbookEscrowConfig,
  getOrderbookRelayerAddresses,
  findActiveEvmOrderbookOrders,
  findConfirmedEvmOrderbookCancellation,
  settleEvmOrderFill,
  supportsEthereumOrderbookPair,
  verifyEvmOrderLock,
  verifyEvmOrderbookCancelTx,
} from "../lib/evmOrderbookEscrow.js";
import {
  getActiveEthereumOrderbookPairs,
  isActiveEthereumOrderbookPair,
} from "../lib/ethereumOrderbookMarkets.js";
import {
  buildOrderAuthMessage, verifyEvmSignature, isOrderNonceConsumed, recordConsumedOrderNonce,
  buildOrderActionAuthMessage, verifyWalletMessageSignature,
  issueBsvOrderChallenge, verifyBsvOrderSignature,
  issueSolOrderChallenge, verifySolOrderSignature,
} from "../lib/walletAuth.js";
import { invalidateMarketOrderCaches } from "./markets.js";
import { requireFinancialActionProof } from "../lib/financialActionAuth.js";
import { issueWalletReadChallenge, verifyWalletReadProof, requireWalletReadProof } from "../lib/walletReadAccess.js";
import orderRetryRouter from "./orderRetry.js";
import { ownSettlementOrders, retainSettlementProof } from "../lib/evmSettlementRecovery.js";
import { appendTradeExecutionEvent, orderStatusEvent } from "./tradeExecution.js";
import { acquireOrderExposureLock } from "../lib/orderExposureLock.js";
import { isFundingRefUniqueViolation, classifySettlementEvidence } from "../lib/escrowRelayerGuard.mjs";
import { requireAdminToken } from "../middleware/adminAuth.js";
import {
  spotGateDecision,
  spotPilotDecision,
  escrowPilotAdmission,
  evaluatePricedPair,
  evaluateOrderLimits,
  planExecutionCappedFill,
} from "../lib/spotTradingFlags.mjs";

const router: IRouter = Router();
router.use(orderRetryRouter);

// R30 T1: every pilot decision / limit check in this router carries the
// derived relayer address(es) so relayer/trader disjointness and the
// code-pinned envelope are enforced at admission and in the matcher,
// identically to readiness and settlement. Unknown relayer = fail closed.
const pilotOptions = () => ({ relayerAddresses: getOrderbookRelayerAddresses() });

const evmRecoveryLastAttempt = new BoundedMap<string, number>(1_000);
const EVM_RECOVERY_COOLDOWN_MS = 15_000;
const cancelActionNonces = new BoundedMap<string, number>(10_000);

// ── Wallet-format helpers ─────────────────────────────────────────────────────

/** Detect EVM addresses (0x + 40 hex chars). */
function detectIsEvmAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr);
}

function sameWalletAddress(left: string, right: string): boolean {
  return detectIsEvmAddress(left) && detectIsEvmAddress(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/** Detect BSV / legacy Bitcoin / Bitcoin Cash addresses (base58 P2PKH / P2SH). */
function detectIsBsvAddress(addr: string): boolean {
  // BSV mainnet: 1xxx (P2PKH) or 3xxx (P2SH) or bchtest / bitcoincash prefixed
  return /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(addr);
}

/** Detect Solana public keys (base58, 32–44 chars, no O/0/I/l). */
function detectIsSolAddress(addr: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr) && !addr.startsWith("0x");
}

/**
 * Detect whether a DB unique-index violation was triggered.
 * Postgres raises error code 23505 for unique constraint violations; the
 * constraint name appears in the detail/message text.
 */
function isNonceUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  return (
    e["code"] === "23505" ||
    String(e["message"] ?? "").includes("orders_wallet_nonce_uidx") ||
    String(e["detail"] ?? "").includes("orders_wallet_nonce_uidx")
  );
}

function settlementExplorerUrl(txid: string | null | undefined, chainId?: number | null): string | null {
  if (!txid) return null;

  // FE01: only a real broadcast hash gets an explorer link. Placeholder
  // HTLC ids and `local:` deterministic records were never broadcast, and
  // linking them (or a contract page) presented them as settlement proof.
  if (/^0x[0-9a-fA-F]{64}$/.test(txid)) {
    const cfg = chainId ? EVM_CHAINS[chainId] : null;
    const explorerBase = cfg?.blockExplorer ?? "https://etherscan.io";
    return `${explorerBase}/tx/${txid}`;
  }

  if (/^[0-9a-fA-F]{64}$/.test(txid)) {
    return `${BSV_NET.explorer}/tx/${txid}`;
  }

  return null;
}

type SettlementEvidenceState =
  | "pending_confirmation"
  | "htlc_pending"
  | "local_record_only"
  | "broadcast_unconfirmed"
  | "confirmed_onchain";

// Weakest evidence wins across partial fills: one unbroadcast or pending leg
// must not be hidden behind a later confirmed leg in the response summary.
const EVIDENCE_RANK: Record<SettlementEvidenceState, number> = {
  htlc_pending: 0,
  local_record_only: 1,
  broadcast_unconfirmed: 2,
  confirmed_onchain: 3,
  pending_confirmation: 0,
};

function weakerEvidence(
  current: SettlementEvidenceState | null,
  next: SettlementEvidenceState,
): SettlementEvidenceState {
  if (!current) return next;
  return EVIDENCE_RANK[next] < EVIDENCE_RANK[current] ? next : current;
}

type EvmOrderbookFunding = {
  chainId: 1;
  escrowAddress: string;
  orderKey: `0x${string}`;
  lockTxHash: `0x${string}`;
};

function parseEvmOrderbookFundingRef(ref: string | null | undefined): EvmOrderbookFunding | null {
  if (!ref?.startsWith("evm-order:")) return null;
  const [kind, version, escrowAddress, orderKey, lockTxHash, ...extra] = ref.split(":");
  if (
    kind !== "evm-order" || version !== "1" || extra.length > 0 ||
    !/^0x[0-9a-f]{40}$/i.test(escrowAddress ?? "") ||
    !/^0x[0-9a-f]{64}$/i.test(orderKey ?? "") ||
    !/^0x[0-9a-f]{64}$/i.test(lockTxHash ?? "")
  ) return null;
  return {
    chainId: 1,
    escrowAddress: escrowAddress!,
    orderKey: orderKey as `0x${string}`,
    lockTxHash: lockTxHash as `0x${string}`,
  };
}

async function finalizeIocRemainder(params: {
  orderId: string;
  walletAddress: string;
  lockAsset: string;
  unlockAmount: string;
  filledQuantity: string;
  remainingQuantity: string;
  price: string;
  total: string;
  fee: string;
  txid: string | null;
  matchedOrderId: string | null;
}): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const unlockAmount = parseUnits(params.unlockAmount, 18);
    assertLedgerIdentityAllowed(params.walletAddress, { allowReservedSystemIdentity: params.walletAddress === BOT_ADDRESS });
    if (unlockAmount > 0n) {
      const walletAddress = /^0x/i.test(params.walletAddress)
        ? params.walletAddress.toLowerCase()
        : params.walletAddress;
      const { rows } = await client.query(
        `UPDATE user_balances
         SET locked = locked - $1::numeric,
             available = available + $1::numeric,
             updated_at = NOW()
         WHERE wallet_address = $2 AND asset_symbol = $3 AND locked >= $1::numeric
         RETURNING wallet_address`,
        [formatUnits(unlockAmount, 18), walletAddress, params.lockAsset],
      );
      if (!rows.length) throw new Error("The remaining market-order reserve is not available to unlock.");
    }
    const { rows: cancelled } = await client.query(
      `UPDATE orders
       SET status = 'cancelled',
           filled_quantity = $2,
           remaining_quantity = $3,
           price = $4,
           total = $5,
           fee = $6,
           txid = $7,
           matched_order_id = $8,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending' RETURNING id`,
      [
        params.orderId,
        params.filledQuantity,
        params.remainingQuantity,
        params.price,
        params.total,
        params.fee,
        params.txid,
        params.matchedOrderId,
      ],
    );
    if (!cancelled.length) throw new Error("Market order state changed before its unfilled remainder was cancelled.");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function ethereumSymbolForAddress(address: string): string | null {
  const normalized = address.toLowerCase();
  if (normalized === "0x0000000000000000000000000000000000000000") return "ETH";
  return Object.entries(TOKEN_REGISTRY[1] ?? [])
    .find(([, token]) => token.address.toLowerCase() === normalized)?.[0] ?? null;
}

// ── Helper: serialize an order row for API response ──────────────────────────
function serializeOrder(o: typeof ordersTable.$inferSelect) {
  // Never disclose the order signature or replay nonce (R27-2), even to the
  // signed owner list. fundingRef stays: owner flows need escrow details.
  const { signedTx: _signedTx, nonce: _nonce, ...safe } = o;
  return {
    ...safe,
    priceExact:        o.price ?? undefined,
    stopPriceExact:    o.stopPrice ?? undefined,
    quantityExact:     o.quantity,
    filledQuantityExact: o.filledQuantity,
    remainingQuantityExact: o.remainingQuantity,
    totalExact:         o.total ?? undefined,
    feeExact:           o.fee,
    price:             o.price             ? parseFloat(o.price)             : undefined,
    stopPrice:         o.stopPrice         ? parseFloat(o.stopPrice)         : undefined,
    quantity:          parseFloat(o.quantity),
    filledQuantity:    parseFloat(o.filledQuantity),
    remainingQuantity: parseFloat(o.remainingQuantity),
    total:             o.total             ? parseFloat(o.total)             : undefined,
    fee:               parseFloat(o.fee),
    explorerUrl:       settlementExplorerUrl(o.txid, null),
  };
}

// ── GET /orders/challenge — issue a read-ownership nonce ─────────────────────
// Clients request a nonce, sign it with their private key (EVM: personal_sign),
// then pass `sig` + `nonce` to GET /orders to prove they own the address.
// Enforcement is controlled by REQUIRE_ORDER_READ_SIG env var.
router.get("/orders/evm-settlement/config", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const pilot = spotPilotDecision(process.env, pilotOptions());
    if (!pilot.allowed) { res.json({ chainId: 1, available: false, supportedPairs: [], reason: pilot.code }); return; }
    const [config, supportedPairs] = await Promise.all([
      getEvmOrderbookEscrowConfig(),
      getActiveEthereumOrderbookPairs(),
    ]);
    res.json({
      ...config,
      supportedPairs: config.available ? supportedPairs : [],
    });
  } catch (err: any) {
    req.log.warn({ err: err?.message }, "EVM orderbook settlement config check failed");
    res.json({ chainId: 1, available: false, supportedPairs: [] });
  }
});

router.get("/orders/challenge", (req, res) => {
  const walletAddress = req.query.walletAddress as string;
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  const challenge = issueWalletReadChallenge(walletAddress, "orders");
  res.json({
    ...challenge,
    instructions: "Sign this message with the wallet that owns these orders, then pass sig, nonce, and expiresAt to GET /orders.",
  });
});

// Stale matcher claims are surfaced for manual chain reconciliation only.
// Without proof about a possibly broadcast transaction, do not reopen or retry.
router.get("/orders/stale-pending", requireAdminToken, async (req, res) => {
  try {
    const { rows } = await pool.query<{
      id: string;
      symbol: string;
      wallet_address: string;
      updated_at: Date;
      txid: string | null;
      matched_order_id: string | null;
      funding_ref: string | null;
    }>(
      `SELECT id, symbol, wallet_address, updated_at, txid, matched_order_id, funding_ref
         FROM orders
        WHERE status = 'pending'
          AND updated_at < NOW() - INTERVAL '15 minutes'
        ORDER BY updated_at ASC
        LIMIT 50`,
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({
      requiresManualReconciliation: rows.length > 0,
      automaticRetry: false,
      note: "Do not reopen or retry a stale claim until its settlement status is reconciled against chain evidence.",
      orders: rows,
    });
  } catch (error: any) {
    req.log.warn({ err: error?.message }, "Could not load stale matcher claims");
    res.status(503).json({ error: "Stale matcher claims could not be checked. Do not retry uncertain settlements." });
  }
});

// ── GET /orders ───────────────────────────────────────────────────────────────
router.get("/orders", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const walletAddress = req.query.walletAddress as string;
    if (!walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }

    // Account history is private: require a short-lived ownership proof for
    // every supported wallet type, independent of environment flags.
    const sig      = req.query.sig  as string | undefined;
    const sigNonce = req.query.nonce as string | undefined;
    const expiresAt = Number(req.query.expiresAt);
    if (!sig || !sigNonce || !Number.isSafeInteger(expiresAt)) {
      res.status(401).json({
        error: "Signed wallet ownership is required to read order history.",
        instructions: "Request GET /orders/challenge, sign its message, and pass sig, nonce, and expiresAt.",
      });
      return;
    }
    try {
      verifyWalletReadProof({
        walletAddress,
        scope: "orders",
        nonce: sigNonce,
        expiresAt,
        signature: sig,
      });
    } catch {
      res.status(401).json({ error: "Invalid or expired wallet ownership proof." });
      return;
    }

    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 50, 200));
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      res.status(400).json({ error: "offset must be a non-negative integer" });
      return;
    }
    const priority = typeof req.query.prioritizeSymbol === "string"
      ? req.query.prioritizeSymbol.trim().replace(/-/g, "/").slice(0, 100) : "";
    // Normalize symbol: accept both "BSV-USDT" (URL/dash) and "BSV/USDT" (DB/slash)
    const rawSym = req.query.symbol as string | undefined;
    const symbol = rawSym ? rawSym.replace(/-/g, "/") : undefined;
    const rawStatus = req.query.status as string | undefined;
    const VALID_STATUSES = new Set(["open", "filled", "cancelled", "partial", "expired", "pending", "processing", "recovery_quarantined"]);
    if (rawStatus && !VALID_STATUSES.has(rawStatus)) {
      res.status(400).json({ error: `Invalid status '${rawStatus}'. Allowed values: ${[...VALID_STATUSES].join(", ")}` });
      return;
    }
    const status = rawStatus;

    // Push all filters to the DB — never fetch all rows and slice in memory
    const conditions = [detectIsEvmAddress(walletAddress)
      ? sql`LOWER(${ordersTable.walletAddress}) = LOWER(${walletAddress})`
      : eq(ordersTable.walletAddress, walletAddress)];
    if (symbol) conditions.push(eq(ordersTable.symbol, symbol));
    if (status) conditions.push(eq(ordersTable.status, status));

    if (req.query.includeTotals === "true") {
      const [totals] = await db.select({
        total: sql<number>`count(*)::int`,
        active: sql<number>`count(*) FILTER (WHERE ${ordersTable.status} IN ('open','partial','pending','processing','settlement_pending'))::int`,
        selected: sql<number>`count(*) FILTER (WHERE ${ordersTable.symbol} = ${priority})::int`,
      }).from(ordersTable).where(and(...conditions));
      res.setHeader("X-Orders-Total", String(totals.total));
      res.setHeader("X-Orders-Active", String(totals.active));
      res.setHeader("X-Orders-Selected-Pair", String(totals.selected));
      res.setHeader("Access-Control-Expose-Headers", "X-Orders-Total, X-Orders-Active, X-Orders-Selected-Pair");
    }
    const ordering = priority
      ? [sql`CASE WHEN ${ordersTable.symbol} = ${priority} THEN 0 ELSE 1 END`, desc(ordersTable.createdAt), desc(ordersTable.id)]
      : [desc(ordersTable.createdAt), desc(ordersTable.id)];
    const orders = await db.select().from(ordersTable)
      .where(and(...conditions))
      .orderBy(...ordering)
      .limit(limit).offset(offset);

    res.json(orders.map(serializeOrder));
  } catch (err) {
    req.log.error({ err }, "Failed to get orders");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /orders/bsv-challenge — Issue a BSV order challenge ─────────────────
// BSV wallets must request an order-bound challenge (not a withdrawal challenge)
// and sign it before placing an order.  This prevents a withdrawal challenge
// from being replayed as an order signature.
router.post("/orders/bsv-challenge", (req, res) => {
  const { walletAddress, symbol, side, quantity, type, price, stopPrice, chainId, timeInForce, nonce, expiry } = req.body;
  if (!walletAddress || !symbol || !side || !quantity || !type || !timeInForce || !nonce || !expiry) {
    res.status(400).json({ error: "wallet and complete order intent fields are required" });
    return;
  }
  if (!detectIsBsvAddress(walletAddress)) {
    res.status(400).json({ error: "walletAddress must be a BSV P2PKH/P2SH address" });
    return;
  }
  const challenge = issueBsvOrderChallenge({
    walletAddress, symbol, side, quantity, type,
    price: price == null ? "" : String(price),
    stopPrice: stopPrice == null ? "" : String(stopPrice),
    chainId: chainId == null ? "" : String(chainId),
    timeInForce, nonce, expiry,
  });
  res.json(challenge);
});

// ── POST /orders/sol-challenge — Issue a Solana order challenge ───────────────
router.post("/orders/sol-challenge", (req, res) => {
  const { walletAddress, symbol, side, quantity, type, price, stopPrice, chainId, timeInForce, nonce, expiry } = req.body;
  if (!walletAddress || !symbol || !side || !quantity || !type || !timeInForce || !nonce || !expiry) {
    res.status(400).json({ error: "wallet and complete order intent fields are required" });
    return;
  }
  if (!detectIsSolAddress(walletAddress)) {
    res.status(400).json({ error: "walletAddress must be a Solana base58 address" });
    return;
  }
  const challenge = issueSolOrderChallenge({
    walletAddress, symbol, side, quantity, type,
    price: price == null ? "" : String(price),
    stopPrice: stopPrice == null ? "" : String(stopPrice),
    chainId: chainId == null ? "" : String(chainId),
    timeInForce, nonce, expiry,
  });
  res.json(challenge);
});

// ── POST /orders ───────────────────────────────────────────────────────────────
// Requires a wallet signature over the canonical order parameters for external
// EVM, BSV, and Solana orders. The message is built server-side, and the
// accepted signature path is selected from the validated wallet network.
router.post("/orders", async (req, res) => {
  const releaseSettlementOwners: Array<() => void> = [];
  // R26-2: exposure lock is acquired inside, after auth/validation/funding
  // verification — never before authentication.
  let releaseExposureLock: (() => Promise<void>) | null = null;
  try {
    // Handler-level re-check of the Tranche 3B spot flag (the central
    // gate in routes/index.ts is the first line; this keeps the handler
    // fail-closed if it is ever mounted without that gate). Checked
    // before any nonce consumption or funding lock.
    const spotGate = spotGateDecision("trading", process.env);
    if (!spotGate.allowed) {
      res.status(503).json({ error: spotGate.error, code: spotGate.code });
      return;
    }
    const pilotGate = spotPilotDecision(process.env, pilotOptions());
    if (!pilotGate.allowed) { res.status(503).json(pilotGate); return; }
    const body = req.body;
    if (!body.walletAddress || !body.symbol || !body.side || !body.type || !body.quantity) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    const side = body.side === "buy" || body.side === "sell" ? body.side : null;
    const type = body.type === "market" || body.type === "limit" || body.type === "stop" ? body.type : null;
    if (!side || !type) {
      res.status(400).json({ error: "Invalid order side or type" });
      return;
    }

    // Hyphen is a pair separator only when no slash is present, so
    // BTC-USDT and BTC/USDT-PERP both normalise correctly.
    const symbol = typeof body.symbol === "string" && body.symbol.length > 0
      ? (body.symbol.includes("/")
          ? body.symbol.toUpperCase()
          : body.symbol.replace("-", "/").toUpperCase())
      : null;
    if (!symbol || !/^[A-Z0-9][A-Z0-9._-]{0,23}\/[A-Z0-9][A-Z0-9._-]{0,23}$/.test(symbol)) {
      res.status(400).json({ error: "Invalid symbol" });
      return;
    }
    const quantity = parseFloat(body.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      res.status(400).json({ error: "Invalid quantity" });
      return;
    }

    const rawPrice = body.price != null ? parseFloat(body.price) : undefined;
    if (rawPrice != null && (!Number.isFinite(rawPrice) || rawPrice <= 0)) {
      res.status(400).json({ error: "Invalid price" });
      return;
    }

    const stopPrice = body.stopPrice != null ? parseFloat(body.stopPrice) : undefined;
    let quantityText: string;
    let priceText: string | undefined;
    let stopPriceText: string | undefined;
    try {
      quantityText = orderDecimal(body.quantity);
      priceText = body.price == null ? undefined : orderDecimal(body.price);
      stopPriceText = body.stopPrice == null ? undefined : orderDecimal(body.stopPrice);
    } catch (amountErr: any) {
      res.status(400).json({ error: String(amountErr?.message ?? "Invalid order amount") });
      return;
    }
    // New clients send exact decimal strings and sign those same canonical
    // values. Preserve number-based signing for older clients.
    const signedQuantity = typeof body.quantity === "string" ? quantityText : quantity.toString();
    const signedPrice = body.price == null
      ? ""
      : typeof body.price === "string"
        ? (priceText ?? "")
        : (rawPrice?.toString() ?? "");
    const signedStopPrice = body.stopPrice == null
      ? ""
      : typeof body.stopPrice === "string"
        ? (stopPriceText ?? "")
        : (stopPrice?.toString() ?? "");
    if (type === "stop" && (stopPrice == null || !Number.isFinite(stopPrice) || stopPrice <= 0)) {
      res.status(400).json({ error: "Stop orders require a valid stopPrice" });
      return;
    }
    const timeInForce = String(body.timeInForce ?? (type === "market" ? "IOC" : "GTC")).toUpperCase();
    if (timeInForce !== "GTC" && timeInForce !== "IOC") {
      res.status(400).json({ error: "timeInForce must be GTC or IOC" });
      return;
    }
    const chainIdInput = body.chainId == null || body.chainId === ""
      ? ""
      : String(Number.parseInt(String(body.chainId), 10));
    if (chainIdInput && !Number.isSafeInteger(Number(chainIdInput))) {
      res.status(400).json({ error: "chainId must be an integer" });
      return;
    }
    const signedChainId = chainIdInput;
    // Stop orders also require a limit price (worst-case fill price) to prevent
    // execution at an arbitrary or zero price after the trigger fires.
    if (type === "stop" && (rawPrice == null || !Number.isFinite(rawPrice) || rawPrice <= 0)) {
      res.status(400).json({ error: "Stop orders require a valid price (limit price after trigger)" });
      return;
    }
    if (type === "limit" && (rawPrice == null || !Number.isFinite(rawPrice) || rawPrice <= 0)) {
      res.status(400).json({ error: "Limit orders require a valid price" });
      return;
    }

    const id            = crypto.randomUUID();
    const price         = rawPrice;
    const priceRaw      = priceText ? parseUnits(priceText, 18) : 0n;
    const quantityRaw   = parseUnits(quantityText, 18);
    const totalRaw      = priceRaw > 0n
      ? mulPriceQty({
          priceRaw,
          priceDecimals: 18,
          quantityRaw,
          quantityDecimals: 18,
          outputDecimals: 18,
          rounding: "floor",
        })
      : 0n;
    const totalText     = priceRaw > 0n ? formatUnits(totalRaw, 18) : undefined;
    // Look up the per-market taker fee so the recorded order fee matches what
    // the matching engine and ledger will actually deduct on settlement.
    // Falls back to 0.1% if the market row is missing or the fee column is unset.
    let feeRate = 0.001;
    let feeRateText = "0.001";
    try {
      const [feeMkt] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, symbol));
      const tfText = feeMkt?.takerFee == null ? "" : orderDecimal(String(feeMkt.takerFee));
      const tf = tfText ? Number(tfText) : NaN;
      if (Number.isFinite(tf) && tf >= 0) {
        feeRate = tf;
        feeRateText = tfText;
      }
    } catch { /* fall back to default */ }
    const feeRateRaw    = parseUnits(feeRateText, 18);
    const feeRaw        = mulDiv(totalRaw, feeRateRaw, pow10(18), "ceil");
    const feeText       = formatUnits(feeRaw, 18);

    // Classify wallet source based on address format — explicit format detection
    // prevents clients from lying about their wallet type to bypass auth checks.
    const isEvmAddress = detectIsEvmAddress(body.walletAddress);
    const isBsvAddress = detectIsBsvAddress(body.walletAddress);
    const isSolAddress = detectIsSolAddress(body.walletAddress);

    // Derive networkType from address format when not explicitly provided.
    // Detection order matters: Solana addresses are base58 like BSV, so Sol must
    // be checked before BSV; EVM is unambiguous (0x prefix + 40 hex chars).
    // Server-derived only: a client-supplied networkType claim must not
    // steer admission or auth classification.
    const networkType =
      isEvmAddress ? "evm" :
      isSolAddress ? "sol" :
      "bsv";

    // Any recognized chain wallet format must be treated as external so clients
    // cannot spoof walletSource to bypass signature verification.
    const walletSource: "external" | "orah" =
      (isEvmAddress || isBsvAddress || isSolAddress) ? "external"
      : body.walletSource === "external" ? "external"
      : "orah";

    const isExternalWallet = walletSource === "external";
    const isExplicitOrahLedgerOrder = body.walletSource === "orah";

    // Unrecognised formats are rejected unconditionally: defaulting them to
    // the internal ledger let an unsigned caller lock any ledger row keyed
    // by that string, including reserved system rows.
    if (isReservedLedgerIdentity(body.walletAddress)) {
      res.status(403).json({
        error: "This ledger identity is reserved for system use.",
        code: "RESERVED_LEDGER_IDENTITY",
      });
      return;
    }
    if (!isEvmAddress && !isBsvAddress && !isSolAddress) {
      res.status(400).json({
        error: "This wallet format is not supported for Orah wallet orders.",
        code: "UNSUPPORTED_WALLET_FORMAT",
      });
      return;
    }
    // No internal ledger, unsigned balance assertions, or non-Ethereum route in the pilot.
    const admission = escrowPilotAdmission({
      walletSourceClaim: body.walletSource,
      isEvmAddress,
      orderType: type,
      chainId: body.chainId,
      hasLockTxHash: Boolean(body.orderbookLockTxHash),
    });
    if (!admission.allowed) {
      res.status(503).json({ code: admission.code, error: admission.error }); return;
    }
    if (isExplicitOrahLedgerOrder && body.utxoRef != null) {
      res.status(400).json({
        error: "An unlocked UTXO is not an order-book escrow lock.",
        code: "UNLOCKED_UTXO_NOT_ESCROW",
      });
      return;
    }

    // External non-EVM wallets do not yet have a verified order-book escrow
    // lifecycle. Do not let a displayed on-chain balance or an unlocked UTXO
    // substitute for an escrow lock. Orah wallet ledger orders remain separate.
    if (isExternalWallet && !isExplicitOrahLedgerOrder && !isEvmAddress) {
      res.status(503).json({
        error: "Wallet-funded order-book settlement is not verified for this network. Use the separate Swap route only if it supports this exact pair.",
        code: "WALLET_SETTLEMENT_UNAVAILABLE",
      });
      return;
    }

    // ── Verify wallet ownership for external wallets ─────────────────────────
    // The signature must have been produced by the private key of walletAddress
    // over the canonical order-authorisation message. This prevents any caller who
    // merely knows a walletAddress from placing orders on its behalf.
    //
    // For BSV and Solana wallets, a prior-nonce check in the DB enforces that
    // each (wallet, nonce) pair is truly single-use even across server restarts.
    let pendingOrderNonce: { walletAddress: string; nonce: string; expiresAt: number } | null = null;
    if (walletSource === "external") {
      const orderNonce  = body.nonce  ? String(body.nonce)  : id;
      const orderExpiry = body.expiry ? String(body.expiry) : String(Math.floor(Date.now() / 1000) + 5 * 60);
      const expiryUnixSec = parseInt(orderExpiry, 10);

      // Enforce expiry.
      if (expiryUnixSec <= Math.floor(Date.now() / 1000)) {
        res.status(401).json({ error: "Order signature has expired. Sign a fresh order with a future expiry.", code: "SIGNATURE_EXPIRED" });
        return;
      }

      // Check for prior nonce use in-memory cache first (fast path), then DB.
      const priorNonceUse = isOrderNonceConsumed(body.walletAddress, orderNonce);
      if (priorNonceUse) {
        res.status(401).json({ error: "Order nonce has already been used. Sign a fresh order with a new nonce.", code: "NONCE_REPLAYED" });
        return;
      }

      // DB-level nonce uniqueness check: lower(wallet_address) + nonce.
      // Enforces single-use even across server restarts (the in-memory cache is lost on restart).
      const existingNonce = await db.select({ id: ordersTable.id }).from(ordersTable)
        .where(and(
          sql`lower(${ordersTable.walletAddress}) = lower(${body.walletAddress})`,
          eq(ordersTable.nonce, orderNonce),
        ))
        .limit(1);
      if (existingNonce.length > 0) {
        res.status(401).json({ error: "Order nonce has already been used. Sign a fresh order with a new nonce.", code: "NONCE_REPLAYED" });
        return;
      }

      if (isEvmAddress) {
        // EVM: personal_sign with canonical order auth message
        const evmSig = body.evmSignature ?? body.signedTx;
        if (!evmSig) {
          res.status(401).json({
            error: "evmSignature is required for external EVM wallet orders. " +
                   "Sign the canonical order message with personal_sign and include it in the request.",
            code: "SIGNATURE_REQUIRED",
          });
          return;
        }
        const authMsg = buildOrderAuthMessage({
          walletAddress: body.walletAddress,
          symbol:        symbol,
          side:          body.side,
          quantity:      signedQuantity,
          type,
          price:         signedPrice,
          stopPrice:     signedStopPrice,
          chainId:       signedChainId,
          timeInForce,
          nonce:         orderNonce,
          expiry:        orderExpiry,
        });
        try {
          verifyEvmSignature(body.walletAddress, authMsg, evmSig);
        } catch (authErr: any) {
          res.status(401).json({ error: authErr.message, code: "SIGNATURE_MISMATCH" });
          return;
        }
      } else if (isBsvAddress) {
        // BSV: verify ECDSA signature against an order-bound challenge.
        // Clients must obtain a challenge via POST /orders/bsv-challenge
        // (which binds to the complete order intent) and sign it.
        const sig = body.bsvSignature ?? body.signedTx;
        if (!sig) {
          res.status(401).json({
            error: "bsvSignature is required for external BSV wallet orders. " +
                   "Request an order challenge via POST /orders/bsv-challenge, sign it with your BSV wallet, " +
                   "and include the signature in this request.",
            code: "SIGNATURE_REQUIRED",
          });
          return;
        }
        try {
          verifyBsvOrderSignature(body.walletAddress, sig, {
            symbol,
            side,
            quantity: signedQuantity,
            type,
            price: signedPrice,
            stopPrice: signedStopPrice,
            chainId: signedChainId,
            timeInForce,
            expiry: orderExpiry,
          });
        } catch (authErr: any) {
          res.status(401).json({ error: authErr.message, code: "SIGNATURE_MISMATCH" });
          return;
        }
      } else if (isSolAddress) {
        // Solana: verify Ed25519 signature against an order-bound challenge.
        // Clients must obtain a challenge via POST /orders/sol-challenge.
        const sig = body.solSignature ?? body.signedTx;
        if (!sig) {
          res.status(401).json({
            error: "solSignature is required for external Solana wallet orders. " +
                   "Request an order challenge via POST /orders/sol-challenge, sign it with your Solana wallet, " +
                   "and include the signature in this request.",
            code: "SIGNATURE_REQUIRED",
          });
          return;
        }
        try {
          verifySolOrderSignature(body.walletAddress, sig, {
            symbol,
            side,
            quantity: signedQuantity,
            type,
            price: signedPrice,
            stopPrice: signedStopPrice,
            chainId: signedChainId,
            timeInForce,
            expiry: orderExpiry,
          });
        } catch (authErr: any) {
          res.status(401).json({ error: authErr.message, code: "SIGNATURE_MISMATCH" });
          return;
        }
      }

      // Defer the in-memory nonce reservation until the durable order insert
      // succeeds. The unique database index remains the cross-process replay
      // guard while this request is validating and acquiring its funding lock.
      pendingOrderNonce = {
        walletAddress: body.walletAddress,
        nonce: orderNonce,
        expiresAt: expiryUnixSec,
      };
    }

    // ── Validate and extract optional chainId ────────────────────────────────────
    // When provided, enables on-chain RPC balance verification in fundingVerifier
    // and allows the matching engine to reject cross-chain EVM mismatches.
    // Unknown chainId values are rejected (not silently dropped) to prevent
    // orders from unrecognised chains slipping through without cross-chain protection.
    // Derive supported chain IDs from all registered EVM chains and escrow deployments.
    // Adding a chain to EVM_CHAINS or ESCROW_ADDRESSES automatically allows it here.
    const SUPPORTED_CHAIN_IDS = new Set([
      ...Object.keys(EVM_CHAINS).map(Number),
      ...Object.keys(ESCROW_ADDRESSES).map(Number),
    ]);
    let chainId: number | undefined;
    if (body.chainId != null) {
      const n = parseInt(String(body.chainId), 10);
      if (!SUPPORTED_CHAIN_IDS.has(n)) {
        res.status(400).json({ error: `Unsupported chainId: ${n}. Supported: ${[...SUPPORTED_CHAIN_IDS].sort((a, b) => a - b).join(", ")}` });
        return;
      }
      chainId = n;
    }

    const externalEvmWalletOrder =
      isExternalWallet && !isExplicitOrahLedgerOrder;
    if (
      externalEvmWalletOrder &&
      (!isEvmAddress || networkType !== "evm" || chainId !== 1)
    ) {
      res.status(503).json({
        error: "Wallet-funded order-book settlement is currently verified on Ethereum mainnet only. Use the separate Swap route only if it supports this exact pair.",
        code: "WALLET_SETTLEMENT_UNAVAILABLE",
      });
      return;
    }

    // Warn when an EVM external order arrives without chainId — the matching engine
    // can still handle it (legacy-compatible) but cannot reject cross-chain mismatches.
    if (walletSource === "external" && networkType === "evm" && chainId == null) {
      req.log.warn(
        { walletAddress: body.walletAddress, symbol },
        "orders: EVM external order missing chainId — cross-chain match protection unavailable. Client should send chainId.",
      );
    }

    // ── Acquire funding lock BEFORE inserting the order (No funding → No order) ──
    // fundingVerifier enforces balance-bucket isolation:
    //   MARKET / LIMIT  → spot bucket (user_balances)
    //   FUTURES         → futures margin bucket (futures_margin_accounts)
    // Returns a fundingRef that proves funds are committed.
    const [baseAsset, quoteAsset = "USDT"] = symbol.split("/");
    const lockAsset = side === "buy" ? quoteAsset : baseAsset;

    // Tranche 3B: the pair must be server-priced (active + enabled market
    // row, matching base/quote, positive lastPrice) and the order must fit
    // the staged-rollout allowlists / notional caps. Both fail closed
    // before any funding lock. The effective price is the signed limit/stop
    // price, or the server market price for market orders — never a
    // client-supplied valuation.
    const [marketRow] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, symbol));
    // Escrow-only admission above has already required a signed Ethereum
    // mainnet limit order with a lock tx; the active-pair and verified-lock
    // checks below still gate funding. Only here may the allowlisted
    // wallet-escrow bridge pair (A8/ETH) use its provider reference row.
    const pricedPair = evaluatePricedPair(marketRow, symbol, { allowWalletEscrowBridgePair: true });
    if (!pricedPair.ok) {
      res.status(400).json({ error: pricedPair.error, code: pricedPair.code });
      return;
    }
    const limitDecision = evaluateOrderLimits(
      {
        symbol,
        walletAddress: body.walletAddress,
        quantity: quantityText,
        price: priceText ?? pricedPair.lastPrice,
      },
      process.env,
      pilotOptions(),
    );
    if (!limitDecision.allowed) {
      res.status(403).json({ error: limitDecision.error, code: limitDecision.code });
      return;
    }

    let lockPriceText = priceText;
    if (!lockPriceText && side === "buy") {
      try {
        lockPriceText = orderDecimal(String(pricedPair.lastPrice));
      } catch {
        lockPriceText = undefined;
      }
    }
    const lockPriceRaw = lockPriceText ? parseUnits(lockPriceText, 18) : 0n;
    if (side === "buy" && lockPriceRaw <= 0n) {
      res.status(400).json({ error: "Unable to determine buy price for funding lock" });
      return;
    }

    // Market buy orders lock against the last market price, but the actual fill
    // happens at the bot's ask (slightly higher). Add a 0.5% slippage buffer so
    // the locked amount always covers the fill cost and settleTrade never throws
    // SETTLEMENT_INSUFFICIENT_LOCK due to a small price discrepancy.
    let lockAmountRaw = quantityRaw;
    if (side === "buy") {
      lockAmountRaw = mulPriceQty({
        priceRaw: lockPriceRaw,
        priceDecimals: 18,
        quantityRaw,
        quantityDecimals: 18,
        outputDecimals: 18,
        rounding: "ceil",
      });
      if (type === "market") {
        lockAmountRaw = mulDiv(
          lockAmountRaw,
          parseUnits("1.005", 18),
          pow10(18),
          "ceil",
        );
      }
    }
    const lockAmount = formatUnits(lockAmountRaw, 18);

    let fundingRef = "";
    if (lockAmountRaw > 0n && lockAsset) {
      const requestedOrderbookLock = body.orderbookLockTxHash;
      const ethereumTokenPair =
        isEvmAddress &&
        chainId === 1 &&
        type === "limit" &&
        supportsEthereumOrderbookPair(baseAsset!, quoteAsset);
      const isEthereumOrderbookPair = ethereumTokenPair &&
        await isActiveEthereumOrderbookPair(symbol);
      if (externalEvmWalletOrder && !isEthereumOrderbookPair) {
        res.status(503).json({
          error: "This pair does not have an active Ethereum wallet-escrow order-book route. Use the separate Swap route only if it supports this exact pair.",
          code: "WALLET_SETTLEMENT_UNAVAILABLE",
        });
        return;
      }
      if (ethereumTokenPair && !isEthereumOrderbookPair) {
        res.status(400).json({
          error: "This Ethereum pair is not currently enabled for escrow-backed limit orders.",
          code: "ORDERBOOK_PAIR_NOT_ENABLED",
        });
        return;
      }

      if (requestedOrderbookLock != null) {
        const expiresAt = Number(body.orderbookExpiresAt);
        if (
          !isEthereumOrderbookPair ||
          !body.nonce ||
          !Number.isSafeInteger(expiresAt)
        ) {
          res.status(400).json({
            error: "Ethereum escrow locks require a signed Ethereum limit order with a valid expiry.",
            code: "INVALID_ORDERBOOK_LOCK",
          });
          return;
        }
        try {
          const verified = await verifyEvmOrderLock({
            chainId: chainId!,
            walletAddress: body.walletAddress,
            nonce: String(body.nonce),
            txHash: String(requestedOrderbookLock),
            side,
            base: baseAsset!,
            quote: quoteAsset,
            quantity: body.quantity,
            price: priceText!,
            expiresAt,
          });
          fundingRef = verified.fundingRef;
        } catch (lockErr: any) {
          res.status(400).json({
            error: String(lockErr?.message ?? "Ethereum escrow lock could not be verified."),
            code: "INVALID_ORDERBOOK_LOCK",
          });
          return;
        }
      } else {
        if (externalEvmWalletOrder) {
          const config = await getEvmOrderbookEscrowConfig();
          if (!config.available) {
            res.status(503).json({
              error: "Ethereum wallet escrow is unavailable. No wallet-funded order-book order was placed.",
              code: "WALLET_SETTLEMENT_UNAVAILABLE",
            });
            return;
          }
          res.status(400).json({
            error: "A confirmed Ethereum escrow lock is required for this wallet-funded order.",
            code: "ORDERBOOK_LOCK_REQUIRED",
          });
          return;
        }

        // When escrow-backed Ethereum orderbook trading is enabled for this
        // pair, never accept an uncollateralized wallet-balance assertion.
        if (isEthereumOrderbookPair) {
          const config = await getEvmOrderbookEscrowConfig();
          if (config.available) {
            res.status(400).json({
              error: "A confirmed Ethereum escrow lock is required for this order.",
              code: "ORDERBOOK_LOCK_REQUIRED",
            });
            return;
          }
        }

        const fundingVerif = await verifyAndLockFunding({
          walletAddress:   body.walletAddress,
          kind:            "SPOT",   // orders.ts always handles SPOT (MARKET + LIMIT)
          side,
          // The route has already verified the wallet's complete signed
          // order intent. An explicit Orah-ledger order may lock only funds
          // already held under that same address; external sources are
          // rejected by fundingVerifier unless they passed escrow verification.
          walletSource:    isExplicitOrahLedgerOrder ? "orah" : walletSource,
          asset:           lockAsset!,
          amount:          lockAmount,
          signature:       body.evmSignature ?? body.signedTx,
          chainId,
          // External EVM wallets may only use existing exchange-ledger funds
          // unless the order is backed by the verified Ethereum escrow above.
          // Never turn a wallet balance check into an unfunded order-book credit.
          ledgerOnly:      walletSource === "external" && networkType === "evm",
          reportedBalance: body.reportedBalance != null ? parseFloat(body.reportedBalance) : undefined,
        });
        if (!fundingVerif.valid) {
          res.status(400).json({ error: fundingVerif.error, code: fundingVerif.code });
          return;
        }
        fundingRef = fundingVerif.fundingRef;
      }
    }

    const incomingOrderbookFunding = parseEvmOrderbookFundingRef(fundingRef);
    if (!incomingOrderbookFunding) { res.status(503).json({ error: "Verified Ethereum escrow is required.", code: "SPOT_ESCROW_ONLY" }); return; }
    const entryGate = spotPilotDecision(process.env, pilotOptions());
    if (!entryGate.allowed) { res.status(503).json(entryGate); return; }

    // R26-2: take the cross-worker exposure lock only now — after the
    // signed intent, nonce, limits and escrow-lock proof are verified —
    // so unauthenticated/invalid requests and slow receipt checks never
    // hold it. Busy fails closed; the signed intent + on-chain lock stay
    // valid for an exact retry (or quarantined recovery), nothing is
    // inserted or matched.
    releaseExposureLock = await acquireOrderExposureLock();
    if (!releaseExposureLock) {
      res.status(503).json({
        code: "ORDERBOOK_MATCHING_BUSY",
        error: "Another order is checking and matching capped exposure. Retry the same signed order after it finishes; your escrow lock is unchanged.",
      });
      return;
    }

    // ── All checks passed — insert the order ──────────────────────────────────
    const newOrder = {
      id,
      symbol,
      walletAddress:     body.walletAddress,
      networkType,
      side,                                      // "buy" | "sell"
      type,                                      // "limit" | "market" | "stop"
      // Insert already claimed: never expose an open order before matching owns it.
      status:            "pending",
      price:             priceText,
      stopPrice:         stopPriceText,
      quantity:          quantityText,
      filledQuantity:    "0",
      remainingQuantity: quantityText,
      total:             totalText,
      fee:               feeText,
      feeAsset:          symbol.split("/")[1] || "USDT",
      timeInForce,
      txid:              null as string | null,
      // EVM signature from MetaMask personal_sign — proves the trader authorised this order
      signedTx:          body.evmSignature || body.signedTx || null,
      matchedOrderId:    null as string | null,
      fundingRef:        fundingRef || null,
      nonce:             body.nonce ?? id,   // use provided nonce or fall back to order id
      // A wallet order's personal-sign expiry is short-lived and was already
      // checked above. Escrow orders remain matchable until their on-chain
      // expiry, which is the order's actual lifetime.
      expiry:            fundingRef.startsWith("evm-order:") && body.orderbookExpiresAt
        ? String(body.orderbookExpiresAt)
        : body.expiry ? String(body.expiry) : String(Math.floor(Date.now() / 1000) + 5 * 60),
      chainId:           chainId ?? null,
    };

    try {
      await insertOrderThenRecordNonce(
        () => db.insert(ordersTable).values(newOrder),
        () => {
          if (pendingOrderNonce) {
            recordConsumedOrderNonce(
              pendingOrderNonce.walletAddress,
              pendingOrderNonce.nonce,
              pendingOrderNonce.expiresAt,
            );
          }
        },
      );
    } catch (insertErr: unknown) {
      // R24-A1: escrow funding is consumed atomically by unique index;
      // a duplicate registration of the same lock is rejected, never matched.
      if (isFundingRefUniqueViolation(insertErr)) {
        res.status(409).json({ error: "This escrow lock already funds an order. Duplicate registration rejected.", code: "FUNDING_REF_ALREADY_CONSUMED" });
        return;
      }
      // Catch unique constraint violations on (wallet_address, nonce) — orders_wallet_nonce_uidx
      if (isNonceUniqueViolation(insertErr)) {
        // The funding lock happens before the order insert. If another server
        // accepted this nonce concurrently, release only this request's
        // duplicate ledger reservation; escrow-backed orders have no ledger
        // reservation and are left untouched.
        let fundingReleaseFailed = false;
        if (fundingRef.startsWith("ledger:") && lockAsset) {
          try {
            await unlockFunds({
              walletAddress: body.walletAddress,
              asset: lockAsset,
              amount: lockAmount,
            });
          } catch (unlockErr: any) {
            req.log.error(
              { err: unlockErr?.message, orderId: id, walletAddress: body.walletAddress, asset: lockAsset },
              "orders: duplicate nonce funding reservation could not be released",
            );
            fundingReleaseFailed = true;
          }
        }
        if (fundingReleaseFailed) {
          res.status(500).json({
            error: "The duplicate order was rejected, but its ledger reservation could not be released. Do not retry this order; contact support.",
            code: "FUNDING_RELEASE_FAILED",
          });
          return;
        }
        res.status(409).json({ error: "Order nonce has already been used. Sign a fresh order with a new nonce.", code: "NONCE_REPLAYED" });
        return;
      }
      throw insertErr; // re-throw all other DB errors
    }
    req.log.info({ orderId: id, side, networkType, walletSource }, "Order placed");
    // The insert owns the incoming claim; finalization releases it.
    try {
      await appendTradeExecutionEvent({
        subjectType: "order",
        subjectId: id,
        ownerAddress: body.walletAddress,
        event: orderStatusEvent("pending", "0", quantityText),
      });
    } catch (eventError) {
      req.log.error({ err: eventError, orderId: id }, "Order execution event could not be persisted");
    }


    /* Push order-placed notification to the user */
    const orderPair = symbol;
    const orderSide = side.toUpperCase();
    pushNotification(body.walletAddress, {
      type: "order_placed",
      title: `${orderSide} Order Placed`,
      body: `${quantity} ${orderPair.split("/")[0]} @ ${price ? `$${price}` : "market"} · waiting for match`,
      pair: orderPair,
      side,
    });

    // ── Attempt order matching ───────────────────────────────────────────────
    // Works for limit, market, AND stop orders.
    // Stop orders: check current market price immediately. If the stop condition
    // is already met, execute as a market fill. Otherwise it stays "open" and
    // a background trigger loop will fire it when price crosses.
    let settlementTxid: string | null = null;
    let matchedOrderId: string | null = null;
    let lastSettlementType: string | null = null;
    let lastHtlcAddress: string | undefined;
    let lastHtlcSecretHash: string | undefined;
    let lastHtlcLocktimeBlocks: number | undefined;
    let lastCrossChain = false;
    let lastOpReturnPayload: string | undefined;
    // FE01: evidence actually held for the fill(s), weakest leg wins.
    let settlementEvidenceState: SettlementEvidenceState | null = null;
    let lastWasRealBroadcast: boolean | null = null;
    // Hoisted so the IOC check after the match block can read them
    let totalFilled    = 0;
    let totalFillValue = 0;
    // EVM HTLC session — set when both parties are external EVM wallets
    let lastEvmHtlcSession: Awaited<ReturnType<typeof initiateEvmHtlcSession>> | null = null;

    const isMarket = type === "market";
    const isLimit  = type === "limit" && !!price;

    // ── Stop order trigger check ─────────────────────────────────────────────
    // If a stop order's trigger price is already beaten by the current market,
    // convert it to a market order so it fills immediately.
    let isStopTriggered = false;
    if (type === "stop" && stopPrice) {
      const stopTrigger = stopPrice;
      const [mkt] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, symbol));
      const mktPrice = mkt ? parseFloat(mkt.lastPrice) : 0;
      if (mktPrice > 0) {
        // Buy-stop: trigger when price rises ABOVE stopPrice (breakout entry)
        // Sell-stop: trigger when price falls BELOW stopPrice (stop-loss exit)
        isStopTriggered =
          (side === "buy"  && mktPrice >= stopTrigger) ||
          (side === "sell" && mktPrice <= stopTrigger);
      }
    }

    if (isMarket || isLimit || isStopTriggered) {
      const counterSide = side === "buy" ? "sell" : "buy";

      // Stop orders become limit orders when triggered; use the exact signed
      // decimal for both limit and triggered-stop price filtering.
      const hasIncomingPriceLimit = isLimit || isStopTriggered;
      const incomingLimitPriceText = hasIncomingPriceLimit ? priceText : undefined;
      // An order funded from the internal ledger (`ledger:` fundingRef) settles
      // in the ledger, so it must not be restricted to wallet-settled
      // counterparties — that pairing could never settle (see below).
      const incomingLedgerFunded = (fundingRef ?? "").startsWith("ledger:");
      const requiresDefiWalletToWallet =
        walletSource === "external" && networkType === "evm" && !incomingLedgerFunded;
      const walletToWalletCandidateConditions = requiresDefiWalletToWallet
        ? [
            ...(chainId == null ? [sql`false`] : [eq(ordersTable.chainId, chainId)]),
            or(
              like(ordersTable.fundingRef, "evm-sig:%"),
              like(ordersTable.fundingRef, "evm-balance:%"),
              and(
                sql`LOWER(${ordersTable.walletAddress}) LIKE '0x%'`,
                or(eq(ordersTable.networkType, "evm"), isNull(ordersTable.networkType)),
                or(
                  isNull(ordersTable.fundingRef),
                  and(
                    notLike(ordersTable.fundingRef, "ledger:%"),
                    notLike(ordersTable.fundingRef, "margin:%"),
                  ),
                ),
              ),
            ),
            incomingOrderbookFunding
              ? sql`LOWER(${ordersTable.fundingRef}) ~ ${`^evm-order:1:${incomingOrderbookFunding.escrowAddress.toLowerCase()}:0x[0-9a-f]{64}:0x[0-9a-f]{64}$`}`
              : or(isNull(ordersTable.fundingRef), notLike(ordersTable.fundingRef, "evm-order:%")),
          ]
        : [];

      // Apply wallet/chain/escrow compatibility in SQL before the 500-row cap,
      // so incompatible high-priority orders cannot hide eligible liquidity.
      const counterOrders = await db.select().from(ordersTable).where(
        and(
          eq(ordersTable.symbol, symbol),
          eq(ordersTable.side, counterSide),
          eq(ordersTable.status, "open"),
          // R04: legacy recovered orders that never completed signed
          // activation are quarantined from matching even if a legacy row
          // still says "open" — only evm-recovered-activated:<key> rows
          // (signed ownership + fresh checks) may match.
          sql`NOT (${ordersTable.id} LIKE 'evm-recovered:%' AND COALESCE(${ordersTable.nonce}, '') NOT LIKE 'evm-recovered-activated:%')`,
          // P1: expired orders must never be matchable before/without the expiry worker
          sql`${ordersTable.expiry} > ${String(Math.floor(Date.now() / 1000))}`,
          ne(ordersTable.walletAddress, body.walletAddress),
          ne(ordersTable.walletAddress, BOT_ADDRESS),
          ...walletToWalletCandidateConditions,
          ...(incomingLimitPriceText
            ? [side === "buy"
                ? lte(ordersTable.price, incomingLimitPriceText)
                : gte(ordersTable.price, incomingLimitPriceText)]
            : []),
        )
      )
        .orderBy(side === "buy" ? asc(ordersTable.price) : desc(ordersTable.price))
        .limit(500);

      // already sorted by the DB — alias for clarity
      const sorted = counterOrders;

      // External EVM orders must match only against external EVM counterparties
      // so settlement remains wallet-to-wallet via HTLC, not synthetic ledger fill.
      // When both the incoming order and a candidate have a chainId, they must match —
      // cross-chain EVM fills (e.g. Ethereum vs Arbitrum) are rejected here.
      const eligibleMatches = requiresDefiWalletToWallet
        ? sorted.filter((candidate) => {
            const ref = candidate.fundingRef ?? "";
            const candidateClaimsOrderbookEscrow = ref.startsWith("evm-order:");
            const candidateOrderbookFunding = parseEvmOrderbookFundingRef(ref);
            if (candidateClaimsOrderbookEscrow !== Boolean(incomingOrderbookFunding)) return false;
            if (candidateClaimsOrderbookEscrow && !candidateOrderbookFunding) return false;
            if (
              candidateOrderbookFunding &&
              candidateOrderbookFunding.escrowAddress.toLowerCase() !== incomingOrderbookFunding?.escrowAddress.toLowerCase()
            ) return false;
            // Same-chain only: cross-chain EVM fills need a verified dual-chain
            // HTLC flow and must not fall through to this one-chain session.
            return isSameChainExternalEvmCounterOrder(candidate, chainId, BOT_ADDRESS);
          })
        : sorted;

      // ── Multi-fill loop: consume counter-orders until qty is satisfied ───────
      // This correctly handles large orders that span multiple counter-orders,
      // and does partial consumption of bot orders (instead of deleting the
      // entire bot order when only a fraction of it is needed).
      const LEDGER_DECIMALS = 18;
      let remainingQty = quantity;
      let remainingQtyRawTotal = parseUnits(quantityText, LEDGER_DECIMALS);
      let totalFilledRaw = 0n;
      let totalFillValueRaw = 0n;
      let lastFillPrice  = 0;
      let lastTxid: string | null = null;
      let lastMatchId: string | null = null;
      let totalEvmOrderbookFeeRaw = 0n;

      const [baseAsset, quoteAsset = "USDT"] = symbol.split("/");

      for (const match of eligibleMatches) {
        if (!spotPilotDecision(process.env, pilotOptions()).allowed) break;
        if (!incomingOrderbookFunding || !parseEvmOrderbookFundingRef(match.fundingRef ?? "")) continue;
        if (!evaluateOrderLimits({ symbol, walletAddress: match.walletAddress, quantity: match.quantity, price: match.price }, process.env, pilotOptions()).allowed) continue;
        // Exact 18-decimal remainder — a dust remainder is not "filled".
        if (remainingQtyRawTotal === 0n) break;

        // Use remainingQuantity directly — it is always kept up-to-date by
        // prior partial fills, so we must NOT subtract filledQuantity again
        // (that would double-count and produce negative availability).
        const matchAvailRaw = parseUnits(match.remainingQuantity ?? match.quantity, LEDGER_DECIMALS);
        if (matchAvailRaw <= 0n) continue;
        // Dust remainders (below minimum order size) cannot match;
        // they remain escrow-backed and maker-cancellable, never swept.
        if (isDustRemainderRaw(matchAvailRaw) || isDustRemainderRaw(remainingQtyRawTotal)) continue;
        const matchAvail = parseFloat(formatUnits(matchAvailRaw, LEDGER_DECIMALS));

        let fillQtyRaw = remainingQtyRawTotal < matchAvailRaw ? remainingQtyRawTotal : matchAvailRaw;
        const fillPriceRaw = match.price
          ? parseUnits(match.price, LEDGER_DECIMALS)
          : price
            ? parseUnits(priceText!, LEDGER_DECIMALS)
            : 0n;
        if (
          hasIncomingPriceLimit &&
          !orderPriceAllowsFill(side, parseUnits(priceText!, LEDGER_DECIMALS), fillPriceRaw)
        ) continue;
        let fillValueRaw = mulPriceQty({
          priceRaw: fillPriceRaw,
          priceDecimals: LEDGER_DECIMALS,
          quantityRaw: fillQtyRaw,
          quantityDecimals: LEDGER_DECIMALS,
          outputDecimals: LEDGER_DECIMALS,
          rounding: "ceil",
        });

        const matchOrderbookFunding = parseEvmOrderbookFundingRef(match.fundingRef ?? "");
        const bothEvmOrderbookEscrow = Boolean(
          incomingOrderbookFunding &&
          matchOrderbookFunding &&
          incomingOrderbookFunding.escrowAddress.toLowerCase() === matchOrderbookFunding.escrowAddress.toLowerCase()
        );
        if (bothEvmOrderbookEscrow) {
          const incomingPriceRaw = parseUnits(priceText!, LEDGER_DECIMALS);
          const planned = planEvmOrderbookFill({
            maxBaseAmount: fillQtyRaw,
            buyPrice: side === "buy" ? incomingPriceRaw : fillPriceRaw,
            sellPrice: side === "sell" ? incomingPriceRaw : fillPriceRaw,
            makerPrice: fillPriceRaw,
          });
          if (!planned) continue;
          fillQtyRaw = planned.baseAmount;
          fillValueRaw = planned.quoteAmount;
        }

        // ── Execution-time notional cap (re-audit 15 A4) ──────────────────
        // Entry valuation (limit/last price) does not bound execution
        // for sells or market orders, so re-apply the cap here on the
        // actual fill price, cumulatively per order, for both parties.
        // The maker's prior executed notional is persisted in
        // orders.total once it has filled (see counter-order finalize
        // below); take the max with filledQty × fillPrice so legacy
        // rows whose total still holds the entry valuation fail closed
        // (over-counted prior) rather than under-counted.
        const makerFilledBeforeRaw = parseUnits(match.filledQuantity ?? "0", LEDGER_DECIMALS);
        let makerPriorExecutedRaw = 0n;
        let makerPriorKnown = true;
        if (makerFilledBeforeRaw > 0n) {
          try {
            if (match.total == null) throw new Error("missing executed total");
            const recordedRaw = parseUnits(String(match.total), LEDGER_DECIMALS);
            const atFillPriceRaw = mulPriceQty({
              priceRaw: fillPriceRaw,
              priceDecimals: LEDGER_DECIMALS,
              quantityRaw: makerFilledBeforeRaw,
              quantityDecimals: LEDGER_DECIMALS,
              outputDecimals: LEDGER_DECIMALS,
              rounding: "ceil",
            });
            makerPriorExecutedRaw = recordedRaw > atFillPriceRaw ? recordedRaw : atFillPriceRaw;
          } catch {
            makerPriorKnown = false;
          }
        }
        // R10 aggregate priors: cumulative executed notional per wallet
        // and system-wide from orders with fills. total may hold entry
        // valuation on partial rows, which over-counts — fail-closed.
        // A query failure yields "unknown", which the planner refuses
        // whenever aggregate caps are configured (pilot requires them).
        let aggregatePriors: { incoming: string; maker: string; system: string; unknown: string } =
          { incoming: "unknown", maker: "unknown", system: "unknown", unknown: "1" };
        try {
          const quoteAssetForExposure = symbol.split("/")[1] ?? "";
          // R26-9: count in-flight settlements (processing/
          // settlement_pending, excluding this pair) as well as recorded
          // fills, so a fill cannot hide from the aggregate while its
          // receipt is pending or after a cancel flip. A total=NULL
          // ER-R01: filled_quantity x limit price only bounds a BUY
          // (fill <= limit); a sell fill executes at/above its limit,
          // so a NULL-total sell (or in-flight) row is UNKNOWN and cap
          // admission fails closed for its wallet/system scope, never
          // valued at the undercounting lower bound.
          const { rows: aggRows } = await pool.query<{
            incoming: string; maker: string; system: string;
            incoming_unknown: string; maker_unknown: string; system_unknown: string;
          }>(
            `SELECT
               COALESCE(SUM(COALESCE(total, filled_quantity * price)) FILTER (WHERE LOWER(wallet_address) = LOWER($1)), 0)::text AS incoming,
               COALESCE(SUM(COALESCE(total, filled_quantity * price)) FILTER (WHERE LOWER(wallet_address) = LOWER($2)), 0)::text AS maker,
               COALESCE(SUM(COALESCE(total, filled_quantity * price)), 0)::text AS system,
               COUNT(*) FILTER (WHERE (total IS NULL AND ((filled_quantity > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')) AND (filled_quantity > 0 OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))) AND LOWER(wallet_address) = LOWER($1))::text AS incoming_unknown,
               COUNT(*) FILTER (WHERE (total IS NULL AND ((filled_quantity > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')) AND (filled_quantity > 0 OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))) AND LOWER(wallet_address) = LOWER($2))::text AS maker_unknown,
               COUNT(*) FILTER (WHERE (total IS NULL AND ((filled_quantity > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')) AND (filled_quantity > 0 OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))))::text AS system_unknown
             FROM orders
             WHERE (filled_quantity > 0
                    OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))
               AND UPPER(split_part(symbol, '/', 2)) = UPPER($3)`,
            [body.walletAddress, match.walletAddress, quoteAssetForExposure, id, match.id],
          );
          if (aggRows[0]) {
            aggregatePriors = {
              incoming: Number(aggRows[0].incoming_unknown) > 0 ? "unknown" : aggRows[0].incoming,
              maker: Number(aggRows[0].maker_unknown) > 0 ? "unknown" : aggRows[0].maker,
              // Any unknown row undercounts the system prior; fail closed.
              system: Number(aggRows[0].system_unknown) > 0 ? "unknown" : aggRows[0].system,
              unknown: String(Number(aggRows[0].incoming_unknown) + Number(aggRows[0].maker_unknown)),
            };
          }
        } catch (aggErr: any) {
          req.log.warn({ err: aggErr?.message }, "orders: aggregate exposure lookup failed — failing closed");
        }
        const executionCap = planExecutionCappedFill(
          {
            symbol,
            systemAggregatePriorNotional: aggregatePriors.system,
            parties: [
              {
                walletAddress: body.walletAddress,
                priorExecutedNotional: formatUnits(totalFillValueRaw, LEDGER_DECIMALS),
                aggregatePriorNotional: aggregatePriors.incoming,
              },
              ...(match.walletAddress === BOT_ADDRESS
                ? []
                : [{
                    walletAddress: match.walletAddress,
                    // Unknown prior state must fail closed, never read as 0.
                    priorExecutedNotional: makerPriorKnown
                      ? formatUnits(makerPriorExecutedRaw, LEDGER_DECIMALS)
                      : "unknown",
                    aggregatePriorNotional: aggregatePriors.maker,
                  }]),
            ],
            fillQuantity: formatUnits(fillQtyRaw, LEDGER_DECIMALS),
            fillPrice: formatUnits(fillPriceRaw, LEDGER_DECIMALS),
          },
          process.env,
          pilotOptions(),
        );
        if (!executionCap.allowed) {
          req.log.warn(
            { incomingId: id, matchId: match.id, code: executionCap.code, limit: executionCap.limit },
            "orders: fill blocked by execution notional cap — skipping match",
          );
          continue;
        }
        if (executionCap.capped) {
          // Escrow fills settle a planned quote amount on-chain;
          // truncating quantity here would desync that plan, so skip
          // the match instead of settling a re-priced partial.
          if (bothEvmOrderbookEscrow) {
            req.log.warn(
              { incomingId: id, matchId: match.id, limit: executionCap.limit },
              "orders: escrow fill exceeds execution notional cap — skipping match",
            );
            continue;
          }
          fillQtyRaw = parseUnits(executionCap.maxFillQuantity, LEDGER_DECIMALS);
          if (fillQtyRaw <= 0n) continue;
          fillValueRaw = mulPriceQty({
            priceRaw: fillPriceRaw,
            priceDecimals: LEDGER_DECIMALS,
            quantityRaw: fillQtyRaw,
            quantityDecimals: LEDGER_DECIMALS,
            outputDecimals: LEDGER_DECIMALS,
            rounding: "ceil",
          });
        }
        // Defence in depth: the settled quote amount itself (escrow
        // plans can differ from qty × price) must fit the headroom.
        if (
          executionCap.headroomNotional !== "unlimited" &&
          fillValueRaw > parseUnits(executionCap.headroomNotional, LEDGER_DECIMALS)
        ) {
          req.log.warn(
            { incomingId: id, matchId: match.id, limit: executionCap.limit },
            "orders: fill value exceeds execution cap headroom — skipping match",
          );
          continue;
        }

        // Exact values for settlement; legacy numeric mirrors for existing loop accounting.
        const fillQtyStr = formatUnits(fillQtyRaw, LEDGER_DECIMALS);
        const fillPriceStr = formatUnits(fillPriceRaw, LEDGER_DECIMALS);
        const fillValueStr = formatUnits(fillValueRaw, LEDGER_DECIMALS);
        const fillQty = parseFloat(fillQtyStr);
        const fillPrice = parseFloat(fillPriceStr);
        const fillValue = parseFloat(fillValueStr);
        // Enforce both original order notionals at the actual execution price as well.
        if (!evaluateOrderLimits({ symbol, walletAddress: body.walletAddress, quantity: quantityText, price: fillPriceStr }, process.env, pilotOptions()).allowed ||
            !evaluateOrderLimits({ symbol, walletAddress: match.walletAddress, quantity: match.quantity, price: fillPriceStr }, process.env, pilotOptions()).allowed) continue;
        const isBot = match.walletAddress === BOT_ADDRESS;

        let tradeId: string  = crypto.randomUUID();
        let historyFeeRaw: bigint | null = null;
        const buyerNetwork  = side === "buy" ? networkType : (match.networkType ?? "evm");
        const sellerNetwork = side === "sell" ? networkType : (match.networkType ?? "evm");
        const buyerAddress  = side === "buy" ? body.walletAddress : match.walletAddress;
        const sellerAddress = side === "sell" ? body.walletAddress : match.walletAddress;
        const buyerChainId  = side === "buy" ? chainId : (match.chainId ?? undefined);
        const sellerChainId = side === "sell" ? chainId : (match.chainId ?? undefined);

        // ── Detect EVM/EVM wallet-to-wallet fill ─────────────────────────
        // A fill is "EVM external" when:
        //   • walletSource === "external" AND networkType === "evm"  (incoming order)
        //   • match.fundingRef starts with "evm-sig:" or "evm-balance:"  (counter-order)
        //     OR the counter-order's address is 0x-prefixed with no internal fundingRef
        // Bot orders always use the internal ledger and are never EVM-HTLC candidates.
        // An order funded from the internal ledger (`ledger:` fundingRef) settles
        // in the ledger, never on-chain: taking the on-chain branch for it would
        // skip `settleTrade` and strand its locked ledger balance.
        const incomingIsEvmExternal =
          walletSource === "external" &&
          networkType === "evm" &&
          !incomingLedgerFunded;
        const matchFundingRef0 = match.fundingRef ?? "";
        const matchIsEvmExternal = !isBot && (
          matchFundingRef0.startsWith("evm-sig:") ||
          matchFundingRef0.startsWith("evm-balance:") ||
          (match.walletAddress.startsWith("0x") &&
           (match.networkType ?? "evm") === "evm" &&
           !matchFundingRef0.startsWith("ledger:") &&
           !matchFundingRef0.startsWith("margin:"))
        );
        const bothEvmExternal = incomingIsEvmExternal && matchIsEvmExternal;

        // ─────────────────────────────────────────────────────────────────────
        // ESCROW INTEGRITY PRECHECK — runs BEFORE any DB writes / fillResult.
        // ─────────────────────────────────────────────────────────────────────
        // Legacy generic escrow is never released: deployed instances let the
        // relayer choose the recipient. Any discovered deposit blocks matching
        // before order writes so the depositor can recover it directly.
        //
        // Note on `bothEvmExternal=false` orders: bots / internal-ledger
        // counterparties can never have an escrow deposit (only self-custody
        // EVM users do), so this gate doesn't apply to them.
        let prefetchedSellerChain: number | null = null;
        let prefetchedBuyerChain:  number | null = null;
        let escrowAnyDeposit = false;
        if (bothEvmExternal && !bothEvmOrderbookEscrow) {
          try {
            const buyerOrderId  = side === "buy"  ? id : match.id;
            const sellerOrderId = side === "sell" ? id : match.id;
            const [buyerDeposits, sellerDeposits] = await Promise.all([
              findEscrowDeposits(buyerOrderId),
              findEscrowDeposits(sellerOrderId),
            ]);

            // ── Ambiguous deposit: the same order locked on 2+ chains ────
            // The contract holds one deposit per orderId per chain, so a
            // user who locked on two chains would get one released and the
            // other stranded with no record. Refuse this match outright;
            // the user cancels to refund both locks.
            if (buyerDeposits.length > 1 || sellerDeposits.length > 1) {
              const which = [
                sellerDeposits.length > 1 ? `seller (${sellerDeposits.length} chains)` : null,
                buyerDeposits.length > 1 ? `buyer (${buyerDeposits.length} chains)` : null,
              ].filter(Boolean).join(" and ");
              for (const addr of [buyerAddress, sellerAddress]) {
                pushNotification(addr, {
                  type:  "settlement_skipped",
                  title: "Match needs review",
                  body:  "Your order is locked in escrow on more than one network. Cancel the order to refund every lock, then re-place it on a single network.",
                  pair:  symbol,
                });
              }
              req.log.warn(
                { incomingId: id, matchId: match.id, which },
                "orders: escrow precheck — deposits on multiple chains, skipping match",
              );
              continue;
            }

            prefetchedBuyerChain  = buyerDeposits[0]?.chainId ?? null;
            prefetchedSellerChain = sellerDeposits[0]?.chainId ?? null;
            escrowAnyDeposit =
              prefetchedBuyerChain !== null || prefetchedSellerChain !== null;

            // ── Deposit amount must cover the leg it releases ────────────
            // Keep amount comparisons in the recovery diagnostics, but never
            // release a legacy generic escrow deposit from this matcher.
            const legProblems: string[] = [];
            const buyerDep = buyerDeposits[0];
            if (buyerDep) {
              const check = checkEscrowLegDeposit({
                chainId:      buyerDep.chainId,
                deposit:      buyerDep.deposit,
                asset:        quoteAsset,
                ledgerAmount: fillValueStr,
              });
              if (!check.ok) legProblems.push(`buyer ${check.reason}`);
            }
            const sellerDep = sellerDeposits[0];
            if (sellerDep) {
              const check = checkEscrowLegDeposit({
                chainId:      sellerDep.chainId,
                deposit:      sellerDep.deposit,
                asset:        baseAsset!,
                ledgerAmount: fillQtyStr,
              });
              if (!check.ok) legProblems.push(`seller ${check.reason}`);
            }
            if (legProblems.length > 0) {
              for (const addr of [buyerAddress, sellerAddress]) {
                pushNotification(addr, {
                  type:  "settlement_skipped",
                  title: "Escrow lock doesn't match this fill",
                  body:  "The amount or asset locked in escrow does not cover this match. Your funds are safe in escrow — cancel the order to refund, then lock the full order amount.",
                  pair:  symbol,
                });
              }
              req.log.warn(
                { incomingId: id, matchId: match.id, fillQty: fillQtyStr, fillValue: fillValueStr, legProblems },
                "orders: escrow precheck — deposit does not cover the fill, skipping match",
              );
              continue;
            }
          } catch (err: any) {
            // Fail-closed: if we can't read any escrow chain, assume the
            // worst (deposit might exist) and gate the trade. Better to
            // skip a match than to risk releasing locked funds blindly.
            req.log.error(
              { err: err?.message, incomingId: id, matchId: match.id },
              "orders: escrow precheck RPC failure — failing closed (skipping match)",
            );
            continue;
          }

          if (escrowAnyDeposit) {
            // Exact 18-decimal remainders: `release()` drains the WHOLE
            // deposit, so only a fill that consumes BOTH orders completely may
            // settle on-chain. No float epsilon here.
            const incomingFullyConsumed = remainingQtyRawTotal - fillQtyRaw === 0n;
            const matchFullyConsumed    = matchAvailRaw - fillQtyRaw === 0n;
            if (!incomingFullyConsumed || !matchFullyConsumed) {
              // Locked funds + partial fill → skip THIS match entirely.
              // Order remains open; another match attempt may succeed.
              for (const addr of [buyerAddress, sellerAddress]) {
                pushNotification(addr, {
                  type:  "settlement_skipped",
                  title: "Partial fill against locked funds",
                  body:  "Found a match but escrow holds the full order amount and only a partial fill is available. Cancel to refund and re-place at the available size.",
                  pair:  symbol,
                });
              }
              req.log.warn(
                { incomingId: id, matchId: match.id, fillQty, remainingQty, matchAvail },
                "orders: escrow precheck — partial fill against locked funds, skipping match",
              );
              continue;  // try next match
            }
            // Legacy generic escrow is recipient-unbound on deployed instances.
            // Keep the read-only recovery scan, but do not match or release a
            // deposit until it is cancelled by its depositor and re-funded via
            // the recipient-bound orderbook escrow.
            if (escrowAnyDeposit) {
              for (const addr of [buyerAddress, sellerAddress]) {
                pushNotification(addr, {
                  type:  "settlement_skipped",
                  title: "Legacy escrow recovery required",
                  body:  "This order has a deposit in the legacy generic escrow. Automatic matching and release are disabled; the depositor must cancel it from their wallet before placing a new order.",
                  pair:  symbol,
                });
              }
              req.log.warn(
                { incomingId: id, matchId: match.id, prefetchedBuyerChain, prefetchedSellerChain },
                "orders: legacy generic escrow deposit found — skipping match and preserving depositor recovery",
              );
              continue;
            }
          }
        }

        // ── Claim the counter-order BEFORE any settlement side effects ──────
        // status='pending' is a short-lived matcher claim. The final UPDATE after
        // settlement moves it back to open/filled. This closes the claim-after-
        // settlement race where two matchers could settle the same counter-order.
        const [claimedMatch] = await db.update(ordersTable)
          .set({ status: "pending", matchedOrderId: id, updatedAt: new Date() })
          .where(and(
            eq(ordersTable.id, match.id),
            eq(ordersTable.status, "open"),
            sql`NOT (${ordersTable.id} LIKE 'evm-recovered:%' AND COALESCE(${ordersTable.nonce}, '') NOT LIKE 'evm-recovered-activated:%')`,
            sql`${ordersTable.expiry} > ${String(Math.floor(Date.now() / 1000))}`,
            eq(ordersTable.remainingQuantity, match.remainingQuantity),
          ))
          .returning({ id: ordersTable.id });

        if (!claimedMatch) {
          req.log.warn(
            { matchId: match.id, tradeId },
            "orders: counter-order claimed concurrently — skipping before settlement",
          );
          continue;
        }

        let fillResult: Awaited<ReturnType<typeof settleSpotFill>>;
        let retainedSettlementHash: `0x${string}` | undefined;

        try {
          if (bothEvmOrderbookEscrow && incomingOrderbookFunding && matchOrderbookFunding) {
            releaseSettlementOwners.push(ownSettlementOrders([id, match.id]));
            const buyFunding = side === "buy" ? incomingOrderbookFunding : matchOrderbookFunding;
            const sellFunding = side === "sell" ? incomingOrderbookFunding : matchOrderbookFunding;
            const matchFilledBeforeRaw = parseUnits(match.filledQuantity ?? "0", LEDGER_DECIMALS);
            const settlementId = `0x${crypto.createHash("sha256").update([
              "orahdex-evm-orderbook-fill-v1",
              buyFunding.orderKey.toLowerCase(),
              sellFunding.orderKey.toLowerCase(),
              totalFilledRaw.toString(),
              matchFilledBeforeRaw.toString(),
              fillQtyRaw.toString(),
              fillValueRaw.toString(),
            ].join(":")).digest("hex")}` as `0x${string}`;
            tradeId = `evm-settlement:${settlementId.toLowerCase()}`;
            const settled = await settleEvmOrderFill({
              settlementId,
              buyOrderKey: buyFunding.orderKey,
              sellOrderKey: sellFunding.orderKey,
              base: baseAsset,
              quote: quoteAsset,
              baseAmount: fillQtyStr,
              grossQuoteAmount: fillValueStr,
              // E01: signer revalidates both counterparties, pair and
              // cumulative/aggregate caps at the signing boundary.
              context: {
                symbol,
                buyerAddress,
                sellerAddress,
                buyerOrderId: side === "buy" ? id : match.id,
                sellerOrderId: side === "sell" ? id : match.id,
                fillPrice: fillPriceStr,
                buyerPriorExecutedNotional: formatUnits(
                  side === "buy" ? totalFillValueRaw : makerPriorExecutedRaw, LEDGER_DECIMALS),
                sellerPriorExecutedNotional: formatUnits(
                  side === "sell" ? totalFillValueRaw : makerPriorExecutedRaw, LEDGER_DECIMALS),
                buyerAggregatePriorNotional: side === "buy" ? aggregatePriors.incoming : aggregatePriors.maker,
                sellerAggregatePriorNotional: side === "sell" ? aggregatePriors.incoming : aggregatePriors.maker,
                systemAggregatePriorNotional: aggregatePriors.system,
              },
            }, async txHash => {
              await retainSettlementProof(id, match.id, txHash);
              retainedSettlementHash = txHash;
            });
            historyFeeRaw = parseUnits(settled.feeAmount, LEDGER_DECIMALS);
            totalEvmOrderbookFeeRaw += historyFeeRaw;
            fillResult = {
              txid: settled.txHash,
              // ER-R04: evidence from the signer (confirmed receipt +
              // event), not assumed from retaining a hash.
              wasRealBroadcast: settled.wasRealBroadcast,
              settlementType: "evm_orderbook",
              isCrossChain: false,
            };
          } else if (bothEvmExternal) {
            // ── On-chain EVM path: HTLC atomic settlement ──────────────────
            // Both parties hold funds in their own wallets. Skip internal ledger
            // settlement — funds are transferred directly on-chain via the HTLC
            // contract (lockETH / lockToken → reveal). The HTLC watcher calls
            // reveal() once both parties have locked, completing the trade.
            fillResult = {
              // Placeholder txid until the HTLC reveal transaction settles on-chain.
              // Prefixed so auditing tools can distinguish it from real broadcast txids.
              txid:             "htlc-pending-" + crypto.createHash("sha256").update(tradeId).digest("hex").slice(0, 32),
              wasRealBroadcast: false,
              settlementType:   "evm_htlc",
              isCrossChain:     false,
            };
          } else {
            // ── Standard same-network path: BSV OP_RETURN audit + ledger ───
            // Cross-network fills were rejected before any settlement effects.
            fillResult = await settleSpotFill({
              tradeId,
              newOrderId:    id,
              matchOrder:    match,
              pair:          symbol,
              fillQty:       fillQtyStr,
              fillPrice:     fillPriceStr,
              buyerAddress,
              sellerAddress,
              buyerNetwork,
              sellerNetwork,
              buyerChainId,
              sellerChainId,
              isBot,
              feePct:        feeRate,
              log:           req.log,
            });
          }
        } catch (fillErr: any) {
          if (retainedSettlementHash) {
            // ER-R04: a retained hash is not a broadcast. Withheld /
            // signed-only settlements were never sent; a lost send
            // response is unknown. Only submitted/confirmed evidence
            // may claim wasRealBroadcast.
            const evidence = classifySettlementEvidence(
              fillErr?.settlementEvidenceState ?? "unknown");
            const withheld = evidence.evidenceState === "withheld" ||
              evidence.evidenceState === "signed" ||
              evidence.evidenceState === "not_signed";
            req.log.warn({ orderId: id, matchId: match.id, txHash: retainedSettlementHash,
              evidenceState: evidence.evidenceState },
              "Ethereum settlement proof retained; reconciliation will continue without resubmission");
            invalidateMarketOrderCaches(symbol);
            const [waiting] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
            res.status(withheld ? 409 : 202).json({
              ...serializeOrder(waiting), matched: false, settlementTxid: retainedSettlementHash,
              settlementPending: !withheld,
              explorerUrl: withheld ? null : settlementExplorerUrl(retainedSettlementHash, 1),
              settlement: {
                evidenceState: withheld ? evidence.evidenceState : "pending_confirmation",
                submissionState: evidence.evidenceState,
                wasRealBroadcast: evidence.wasRealBroadcast,
              },
              code: withheld ? "SETTLEMENT_WITHHELD" : "SETTLEMENT_CONFIRMATION_PENDING",
              message: withheld
                ? "Settlement was signed but deliberately not broadcast. It requires operator reconciliation; do not resend."
                : "Settlement proof saved. Waiting for confirmed on-chain status; do not resend.",
            });
            return;
          }
          // Release the matcher claim before trying the next counter-order.
          await db.update(ordersTable)
            .set({ status: "open", matchedOrderId: null, updatedAt: new Date() })
            .where(and(
              eq(ordersTable.id, match.id),
              eq(ordersTable.status, "pending"),
              eq(ordersTable.matchedOrderId, id),
            ))
            .catch(() => {});

          // Ledger settlement failed for this match. Since settleTrade() threw
          // before committing, no funds changed — skip this match and try the next.
          req.log.error(
            { err: fillErr?.message, code: fillErr?.code, tradeId, matchId: match.id, fillQty, fillPrice },
            "orders: fill settlement failed — skipping match, trying next counter-order",
          );
          // Cross-chain HTLC failures: notify both parties so they understand
          // why their cross-chain fill was skipped.
          if (fillErr?.code === "CROSS_CHAIN_HTLC_ERROR") {
            for (const addr of [buyerAddress, sellerAddress]) {
              pushNotification(addr, {
                type:  "settlement_skipped",
                title: "Cross-chain fill skipped",
                body:  "Cross-chain settlement is paused until both claim and refund paths are signature-bound and independently verifiable. Your order remains open and no settlement was recorded.",
                pair:  symbol,
              });
            }
          }
          // Internal-ledger funding against a wallet-settled counterparty: the
          // ledger lock cannot cover a counterparty whose balance was never
          // locked in the ledger, so the fill is refused before any funds move.
          if (String(fillErr?.message ?? "").startsWith("SETTLEMENT_INSUFFICIENT_LOCK")) {
            for (const addr of [buyerAddress, sellerAddress]) {
              pushNotification(addr, {
                type:  "settlement_skipped",
                title: "Match skipped",
                body:  "The match could not settle: exchange-balance funds and wallet-settled funds cannot be mixed in one fill. Your order stays open and your funds are unlocked — cancel to refund.",
                pair:  symbol,
              });
            }
          }
          continue;
        }

        const broadcastTxid = fillResult.txid;

        // ── Finalize the claimed counter-order (partial or full consume) ─────
        const newMatchFilledRaw = parseUnits(match.filledQuantity ?? "0", LEDGER_DECIMALS) + fillQtyRaw;
        const newMatchRemainingRaw = matchAvailRaw - fillQtyRaw;
        const isMatchFullyFilled = newMatchRemainingRaw === 0n;
        const claimedByMe = and(
          eq(ordersTable.id, match.id),
          eq(ordersTable.status, bothEvmOrderbookEscrow ? "processing" : "pending"),
          eq(ordersTable.matchedOrderId, id),
          ...(retainedSettlementHash ? [eq(ordersTable.txid, retainedSettlementHash)] : []),
        );

        if (isBot) {
          if (isMatchFullyFilled) {
            await db.delete(ordersTable).where(claimedByMe);
          } else {
            await db.update(ordersTable)
              .set({
                status:            "open",
                filledQuantity:    formatUnits(newMatchFilledRaw, LEDGER_DECIMALS),
                remainingQuantity: formatUnits(newMatchRemainingRaw, LEDGER_DECIMALS),
                updatedAt:         new Date(),
              })
              .where(claimedByMe);
          }
        } else {
          const [updatedMatch] = await db.update(ordersTable)
            .set({
              status:            isMatchFullyFilled ? "filled" : "open",
              filledQuantity:    formatUnits(newMatchFilledRaw, LEDGER_DECIMALS),
              remainingQuantity: formatUnits(newMatchRemainingRaw, LEDGER_DECIMALS),
              // Persist cumulative EXECUTED notional (A4): the next
              // matching pass reads it as this order's prior executed
              // total, so the cap binds across partial fills, not just
              // within one request.
              total:             formatUnits(makerPriorExecutedRaw + fillValueRaw, LEDGER_DECIMALS),
              txid:              broadcastTxid,
              matchedOrderId:    id,
              updatedAt:         new Date(),
            })
            .where(claimedByMe)
            .returning({ id: ordersTable.id });

          if (!updatedMatch) {
            if (bothEvmOrderbookEscrow) {
              res.status(202).json({ code: "SETTLEMENT_CONFIRMATION_PENDING", settlementTxid: broadcastTxid,
                settlementPending: true,
                explorerUrl: settlementExplorerUrl(broadcastTxid, 1),
                settlement: { evidenceState: "confirmed", submissionState: "confirmed", wasRealBroadcast: true },
                message: "Settlement confirmed on-chain. Refresh order status; do not resend." });
              return;
            }
            req.log.error(
              { matchId: match.id, tradeId },
              "orders: claimed counter-order missing during finalize — investigate immediately",
            );
          }
        }

        totalFilled += fillQty;
        totalFillValue += fillValue;
        remainingQty -= fillQty;
        totalFilledRaw += fillQtyRaw;
        totalFillValueRaw += fillValueRaw;
        remainingQtyRawTotal -= fillQtyRaw;
        lastFillPrice = fillPrice;
        lastTxid        = broadcastTxid;
        lastMatchId     = match.id;
        settlementTxid  = broadcastTxid;
        matchedOrderId  = match.id;
        // Track settlement metadata for API response (from spotSettlement module)
        lastSettlementType     = fillResult.settlementType;
        lastHtlcAddress        = fillResult.htlcAddress;
        lastHtlcSecretHash     = fillResult.htlcSecretHash;
        lastHtlcLocktimeBlocks = fillResult.htlcLocktimeBlocks;
        lastCrossChain         = fillResult.isCrossChain;
        lastOpReturnPayload    = fillResult.opReturnPayload;
        // Note: HTLC registration with watcher is handled inside settleSpotFill()

        // ── OrahDEXEscrow on-chain release (preferred non-custodial path) ─────
        // Both parties lock their funds into the OrahDEXEscrow contract before
        // matching (via the LockFundsDialog popup). When a match happens, the
        // relayer (= deployer wallet, EVM_WALLET_SECRET) calls release() for
        // each leg: seller's locked base → buyer's wallet, buyer's locked
        // quote → seller's wallet. This completes the atomic swap on-chain
        // without ever touching the internal ledger for the matched amount.
        //
        // ── Status flags (drive HTLC suppression below) ───────────────────────
        //   escrowSettled  → both legs released on-chain; HTLC must NOT run
        //   escrowGated    → escrow-locked funds exist but couldn't release
        //                    (partial fill, one-sided lock, cross-chain); HTLC
        //                    must NOT run because that would create a parallel
        //                    settlement against the same locked funds. Funds
        //                    stay safe in escrow; user cancels to refund.
        let escrowSettled = false;
        let escrowGated   = false;

        if (bothEvmExternal && !bothEvmOrderbookEscrow) {
          // Audit P0: fail-closed. Invalid/missing chain must NEVER default to
          // Ethereum — it suppresses escrow release entirely.
          const releaseChainId = body.chainId && Number.isInteger(Number(body.chainId)) && isEscrowChain(Number(body.chainId))
            ? Number(body.chainId)
            : null;

          // ── Pre-flight: does ANY escrow deposit exist for either order? ─
          // Reuse the chain values already resolved by the fail-CLOSED precheck
          // above (lines ~473-478). Those values are authoritative: if the precheck
          // RPC failed it threw and we already `continue`d past this match. A
          // second scan here with a swallowed catch would be fail-OPEN — an RPC
          // blip would make `anyEscrowDeposit` look false and allow HTLC to run
          // against locked funds. Reusing prefetchedBuyerChain/SellerChain keeps
          // the settlement decision consistent with the precheck decision.
          const anyEscrowDeposit =
            prefetchedBuyerChain !== null || prefetchedSellerChain !== null;

          // ── Partial-fill safety: release(orderId) drains the WHOLE deposit. ─
          // We must only call it when this single fill consumes BOTH orders
          // fully. Otherwise the first partial fill would send the entire
          // locked amount to one counterparty — direct funds-loss bug.
          //
          // NOTE: `remainingQtyRawTotal` was already decremented above
          // (`remainingQtyRawTotal -= fillQtyRaw`). So the post-fill remainder
          // for the incoming order IS `remainingQtyRawTotal` itself — do NOT
          // subtract fillQty again or you double-count and let partial fills
          // slip through. Exact 18-decimal comparison: no float epsilon, so a
          // dust remainder is never treated as a completed fill.
          const isIncomingFullyFilled = remainingQtyRawTotal === 0n;
          const isFullMatchFill       = isMatchFullyFilled && isIncomingFullyFilled;

          if (anyEscrowDeposit && !isFullMatchFill) {
            // Locked funds + partial fill → we can't safely release a portion.
            // Block HTLC fallback and notify users to cancel for a refund.
            escrowGated = true;
            for (const addr of [buyerAddress, sellerAddress]) {
              pushNotification(addr, {
                type:  "settlement_skipped",
                title: "Partial fill against locked funds",
                body:  "Your match is a partial fill but escrow holds the full amount. Cancel the order to refund locked funds, then re-place at a size that matches available liquidity.",
                pair:  symbol,
              });
            }
            req.log.warn(
              { tradeId, incomingId: id, matchId: match.id, fillQty, remainingQty, matchAvail },
              "orders: escrow gated — partial fill against locked funds, HTLC fallback suppressed",
            );
          }

          if (releaseChainId !== null && isEscrowChain(releaseChainId) && isFullMatchFill && !escrowGated) {
            // Determine which order id belongs to which side. `id` is the
            // incoming order; `match.id` is the counter-order being consumed.
            const buyerOrderId  = side === "buy"  ? id : match.id;
            const sellerOrderId = side === "sell" ? id : match.id;

            try {
              const result = await settleEscrowMatch({
                buyerOrderId,
                sellerOrderId,
                buyerAddress,
                sellerAddress,
                // Reuse precheck values to keep the per-request settlement
                // decision deterministic and avoid contradictory re-scans.
                prefetchedBuyerChain,
                prefetchedSellerChain,
              });
              req.log.info(
                {
                  tradeId,
                  hintChainId: releaseChainId,
                  resolvedChainId: result.resolvedChainId,
                  bothLocked: result.bothLocked,
                  skipReason: result.skipReason,
                  baseLeg:  result.baseLeg,
                  quoteLeg: result.quoteLeg,
                },
                "orders: escrow release attempted for both legs",
              );

              // ── Surface safety-gate failures to BOTH users ────────────────
              // If we skipped release because one side didn't lock (or chains
              // mismatched), tell the user clearly. Their funds — if locked —
              // remain safe in escrow; they can cancel to recover. Also set
              // escrowGated so HTLC path is suppressed when at least one side
              // has actual locked funds (skipReason mentions "did not lock"
              // or "cross-chain"; "neither side" → fall through to HTLC).
              if (!result.bothLocked && result.skipReason) {
                const isNeitherSide = result.skipReason.includes("neither side");
                if (!isNeitherSide) {
                  // At least one side has locked funds → block HTLC fallback.
                  escrowGated = true;
                }
                const friendly = result.skipReason.includes("cross-chain")
                  ? "Match found across different chains. Your funds are safe in escrow — cancel to refund and re-place matching your counterparty's chain."
                  : result.skipReason.includes("more than one chain")
                    ? "Your order is locked in escrow on more than one network. Cancel to refund every lock, then re-place it on a single network."
                    : result.skipReason.includes("seller did not")
                    ? "Counterparty (seller) didn't complete on-chain lock. If you locked, your funds are safe — cancel to refund."
                    : result.skipReason.includes("buyer did not")
                      ? "Counterparty (buyer) didn't complete on-chain lock. If you locked, your funds are safe — cancel to refund."
                      : isNeitherSide
                        ? null  // suppress notification — legacy/bot trade, HTLC will handle it
                        : "Match could not settle on-chain. Funds locked in escrow remain safe — cancel to refund.";
                if (friendly) {
                  for (const addr of [buyerAddress, sellerAddress]) {
                    pushNotification(addr, {
                      type:  "settlement_skipped",
                      title: "On-chain settlement skipped",
                      body:  friendly,
                      pair:  symbol,
                    });
                  }
                }
              }
              // Notify both parties when on-chain release succeeded.
              if (result.baseLeg.ok && result.baseLeg.txHash) {
                pushNotification(buyerAddress, {
                  type:  "settlement_onchain",
                  title: "On-chain settlement",
                  body:  `Escrow release of ${fillQty.toFixed(6)} ${symbol.split("/")[0]} was broadcast; confirmation is pending.`,
                  pair:  symbol,
                  txid:  result.baseLeg.txHash,
                  side:  "buy",
                });
              }
              if (result.quoteLeg.ok && result.quoteLeg.txHash) {
                pushNotification(sellerAddress, {
                  type:  "settlement_onchain",
                  title: "On-chain settlement",
                  body:  `Escrow release of ${(fillQty * fillPrice).toFixed(2)} ${symbol.split("/")[1] ?? "USDT"} was broadcast; confirmation is pending.`,
                  pair:  symbol,
                  txid:  result.quoteLeg.txHash,
                  side:  "sell",
                });
              }
              // If BOTH legs released, we have a complete on-chain settlement
              // and the HTLC fallback must be suppressed. `bothReleased` —
              // never `bothLocked` — is what means the trade fully settled:
              // both sides can have locked and still leave a leg unreleased.
              if (result.bothReleased) {
                escrowSettled = true;
              }
              // ── Single-leg release: still suppress HTLC ─────────────────
              // If only one leg broadcast (other failed mid-flight on RPC,
              // nonce, revert, etc.) we are in a half-settled state. Running
              // HTLC now would create a parallel claim against funds that
              // are already partly released. Block HTLC and surface to user
              // — the relayer's idempotent retry will pick up the failed leg
              // on the next match attempt (release() is one-shot per orderId).
              if ((result.baseLeg.ok || result.quoteLeg.ok) && !escrowSettled) {
                escrowGated = true;
                req.log.error(
                  {
                    tradeId,
                    baseLegOk:  result.baseLeg.ok,
                    quoteLegOk: result.quoteLeg.ok,
                    baseReason:  result.baseLeg.reason,
                    quoteReason: result.quoteLeg.reason,
                  },
                  "orders: ESCROW HALF-SETTLED — only one leg released, HTLC suppressed, manual reconciliation required",
                );
                for (const addr of [buyerAddress, sellerAddress]) {
                  pushNotification(addr, {
                    type:  "settlement_skipped",
                    title: "Settlement needs review",
                    body:  "One side of the trade was released on-chain but the other failed. Support has been notified — your funds are not at risk. Please contact support if not resolved within 1 hour.",
                    pair:  symbol,
                  });
                }
                // ── Durable record of the half-settled state ────────────────
                // The in-process retry above is not durable: a restart loses
                // it, and the side whose leg did not release stays short
                // until an operator intervenes. Persist an execution event for
                // BOTH orders so the unsettled leg is visible in the tracker
                // and a release() retry can be driven from it.
                for (const [subjectId, ownerAddress] of [
                  [id, body.walletAddress],
                  [match.id, match.walletAddress],
                ] as const) {
                  try {
                    await appendTradeExecutionEvent({
                      subjectType: "order",
                      subjectId,
                      ownerAddress,
                      event: {
                        stage: "escrow_half_settled",
                        status: "failed",
                        title: "On-chain settlement is incomplete",
                        detail:
                          `Counter-order ${subjectId === id ? match.id : id}: ` +
                          `base leg ${result.baseLeg.ok ? "released" : `failed (${result.baseLeg.reason ?? "unknown"})`}, ` +
                          `quote leg ${result.quoteLeg.ok ? "released" : `failed (${result.quoteLeg.reason ?? "unknown"})`}. ` +
                          "One leg of this trade is still locked in escrow and needs a release retry.",
                        source: "chain_receipt",
                        chainId: result.resolvedChainId ?? null,
                        txHash:
                          (result.baseLeg.ok ? result.baseLeg.txHash : result.quoteLeg.txHash) ?? null,
                      },
                    });
                  } catch (eventError) {
                    req.log.error(
                      { err: eventError, orderId: subjectId, tradeId },
                      "orders: half-settled execution record could not be persisted",
                    );
                  }
                }
              }
              if (result.baseLeg.ok || result.quoteLeg.ok) {
                // Use the first available release tx hash as the canonical
                // settlement reference for this fill.
                const onchainTxid =
                  (result.baseLeg.ok ? result.baseLeg.txHash : null) ??
                  (result.quoteLeg.ok ? result.quoteLeg.txHash : null);
                if (onchainTxid) {
                  // Override the placeholder htlc-pending- txid with the real one.
                  await db.update(ordersTable)
                    .set({ txid: onchainTxid })
                    .where(eq(ordersTable.id, id));
                  await db.update(ordersTable)
                    .set({ txid: onchainTxid })
                    .where(eq(ordersTable.id, match.id));
                  settlementTxid = onchainTxid;
                  lastTxid       = onchainTxid;
                }
              }
            } catch (relErr: any) {
              // FAIL-CLOSED: if escrow release threw and a deposit exists,
              // we MUST suppress HTLC. Otherwise HTLC could lock more funds
              // and create a parallel claim against the escrow deposit.
              if (escrowAnyDeposit) {
                escrowGated = true;
                for (const addr of [buyerAddress, sellerAddress]) {
                  pushNotification(addr, {
                    type:  "settlement_skipped",
                    title: "Settlement error",
                    body:  "Couldn't reach the chain to settle — please try again in a moment, or cancel to refund locked funds.",
                    pair:  symbol,
                  });
                }
              }
              req.log.error(
                {
                  err: relErr?.message,
                  tradeId,
                  chainId: releaseChainId,
                  escrowGated,
                  escrowAnyDeposit,
                },
                "orders: escrow release threw — HTLC suppressed when deposit exists",
              );
            }
          }
        }

        // ── EVM HTLC atomic settlement (non-custodial wallet-to-wallet) ───────
        // Required for all EVM/EVM external fills.  Both parties lock their funds
        // into the OrahDEXHTLC contract on-chain; the OrahDEX relayer calls
        // reveal() once both locks are confirmed, completing the atomic swap.
        // Internal ledger settlement is skipped for this path (funds stay on-chain).
        // Suppress HTLC when escrow already settled OR escrow holds funds
        // we can't safely release (partial fill, one-sided lock, cross-chain).
        // Running HTLC in those cases would create a parallel claim against
        // the same locked funds — the very bug the safety gate prevents.
        if (bothEvmExternal && !bothEvmOrderbookEscrow && !lastEvmHtlcSession && !escrowSettled && !escrowGated) {
          // Determine chain — prefer incoming order's chainId, then counterparty's, then Ethereum.
          const rawChainId = body.chainId
            ? Number(body.chainId)
            : (match.chainId ?? (side === "buy" ? (sellerChainId ?? 1) : (buyerChainId ?? 1)));
          const chainId = Number.isInteger(rawChainId) && rawChainId > 0 && rawChainId in EVM_CHAINS
            ? rawChainId : 1;
          const chainConfig = EVM_CHAINS[chainId] ?? EVM_CHAINS[1]!;

          // Skip HTLC if no contract is deployed for this chain — fall through to ledger settlement.
          const htlcEnabled = !!chainConfig.contractAddress;

          // Resolve token addresses from pair — each stablecoin uses its own contract.
          const [base, quot] = symbol.split("/");
          const baseIsNative = base === chainConfig.nativeSymbol || base === "ETH" || base === "BNB" || base === "MATIC" || base === "AVAX";
          // Resolve per-asset token contract address (null = native coin lock via lockETH).
          const sellerToken =
            baseIsNative                      ? null :
            base === "USDT"                   ? (chainConfig.usdtAddress ?? null) :
            base === "USDC"                   ? (chainConfig.usdcAddress ?? null) :
            null;
          const buyerToken =
            quot === "USDT"                   ? (chainConfig.usdtAddress ?? null) :
            quot === "USDC"                   ? (chainConfig.usdcAddress ?? null) :
            null;

          // Amounts in smallest on-chain units
          const ETH_DECIMALS  = 18;
          const USDT_DECIMALS = 6;
          const fillWei       = BigInt(Math.round(fillQty   * 10 ** ETH_DECIMALS));
          const fillUsdt      = BigInt(Math.round(fillValue * 10 ** USDT_DECIMALS));

          if (!htlcEnabled) {
            req.log.warn({ chainId, symbol }, "orders: HTLC skipped — no contract deployed for chain, using ledger settlement");
          }

          try {
            if (!htlcEnabled) throw new Error("no_contract");
            lastEvmHtlcSession = await initiateEvmHtlcSession({
              tradeId:       tradeId,
              pair:          symbol,
              chainId,
              sellerAddress: sellerAddress as `0x${string}`,
              buyerAddress:  buyerAddress  as `0x${string}`,
              sellerAsset:   baseIsNative ? chainConfig.nativeSymbol : (base ?? "ETH"),
              sellerAmount:  fillWei.toString(),
              sellerToken,
              buyerAsset:    quot ?? "USDT",
              buyerAmount:   fillUsdt.toString(),
              buyerToken,
            });

            req.log.info(
              { sessionId: lastEvmHtlcSession.id, tradeId, sellerAddress, buyerAddress, chainId },
              "orders: EVM HTLC session created — awaiting on-chain locks from both parties"
            );
          } catch (evmErr: any) {
            // HTLC session creation failure is a hard error for EVM/EVM external fills.
            // The trade is not yet settled — the fill loop will record the fill with
            // a deterministic txid and the UI will guide the user to complete locking.
            req.log.error({ err: evmErr?.message, tradeId }, "orders: EVM HTLC session creation failed");
          }
        }

        // FE01: record the evidence this fill actually carries. The Ethereum
        // order-book path verified receipt + OrderSettled event at depth;
        // a legacy escrow release / BSV audit broadcast is only a broadcast
        // until reconciled; `local:` records were never broadcast; HTLC
        // matches are pending until lock/claim completes.
        lastWasRealBroadcast = escrowSettled ? true : fillResult.wasRealBroadcast;
        const fillEvidenceState: SettlementEvidenceState =
          (lastEvmHtlcSession && !escrowSettled) ||
          fillResult.txid.startsWith("htlc-pending-") && !escrowSettled
            ? "htlc_pending"
            : fillResult.settlementType === "evm_orderbook"
              ? "confirmed_onchain"
              : escrowSettled || fillResult.wasRealBroadcast
                ? "broadcast_unconfirmed"
                : "local_record_only";
        settlementEvidenceState = weakerEvidence(settlementEvidenceState, fillEvidenceState);

        // Persist one canonical row per actually settled fill. Keep pending
        // wallet-to-wallet HTLC matches out until both assets are delivered.
        const fillTradeTxid = escrowSettled ? (settlementTxid ?? fillResult.txid) : fillResult.txid;
        const settlementIsPending =
          (fillResult.settlementType === "evm_htlc" && !escrowSettled) ||
          fillTradeTxid.startsWith("htlc-pending-");
        if (!settlementIsPending) {
          try {
            const feeRaw = historyFeeRaw ?? mulDiv(
              fillValueRaw,
              feeRateRaw,
              pow10(LEDGER_DECIMALS),
              "ceil",
            );
            await db.insert(tradesTable).values({
              id: tradeId,
              symbol,
              side,
              price: fillPriceStr,
              quantity: fillQtyStr,
              total: fillValueStr,
              fee: formatUnits(feeRaw, LEDGER_DECIMALS),
              feeAsset: quoteAsset,
              walletAddress: null,
              txid: fillTradeTxid,
              timestamp: new Date(),
            }).onConflictDoNothing();
          } catch (tradeRecordErr) {
            // Settlement already succeeded. Do not turn a completed wallet/ledger
            // transfer into an HTTP failure; retain the failure in server logs.
            req.log.error({ err: tradeRecordErr, tradeId, symbol }, "Could not persist settled orderbook fill in market trade history");
            // Leave the incoming proof processing so receipt recovery also
            // repairs history, rather than silently losing the executed fill.
            if (bothEvmOrderbookEscrow) throw tradeRecordErr;
          }
        }
        // Finalize this request before another Ethereum fill can replace its
        // durable proof. Remaining size stays open for subsequent matches.
        if (bothEvmOrderbookEscrow) break;
      }

      // ── Release the slippage buffer after a fully-filled market buy ──────────
      // settleTrade only debits the actual fill cost; the 0.5% over-lock stays
      // in the locked column until we explicitly release it here.
      if (
        side === "buy" && type === "market" &&
        remainingQtyRawTotal === 0n && totalFilledRaw > 0n && parseUnits(lockAmount, LEDGER_DECIMALS) > 0n
      ) {
        const lockAmountRaw = parseUnits(lockAmount, LEDGER_DECIMALS);
        const excessRaw = lockAmountRaw - totalFillValueRaw;
        if (excessRaw > 0n && lockAsset) {
          try {
            await unlockFunds({
              walletAddress: body.walletAddress,
              asset: lockAsset!,
              amount: formatUnits(excessRaw, LEDGER_DECIMALS),
            });
          } catch (excessErr: any) {
            req.log.warn({ excessErr: excessErr?.message }, "orders: failed to release market-buy slippage buffer excess");
          }
        }
      }

      if (totalFilledRaw > 0n) {
        const avgFillPriceRaw = mulDiv(totalFillValueRaw, 1n, totalFilledRaw, "floor");
        const feeFractionRaw = feeRateRaw;
        const correctFeeRaw = incomingOrderbookFunding
          ? totalEvmOrderbookFeeRaw
          : mulDiv(totalFillValueRaw, feeFractionRaw, pow10(LEDGER_DECIMALS), "ceil");
        const correctFee = formatUnits(correctFeeRaw, LEDGER_DECIMALS);
        const isFullyFilled = remainingQtyRawTotal === 0n;
        const cancelIocRemainder = isMarket && timeInForce === "IOC" && !isFullyFilled;
        const filledQuantityText = formatUnits(totalFilledRaw, LEDGER_DECIMALS);
        const remainingQuantityText = formatUnits(
          remainingQtyRawTotal < 0n ? 0n : remainingQtyRawTotal,
          LEDGER_DECIMALS,
        );
        const averagePriceText = formatUnits(avgFillPriceRaw, LEDGER_DECIMALS);
        const totalText = formatUnits(totalFillValueRaw, LEDGER_DECIMALS);

        const feeAssetSymbol = symbol.split("/")[1] ?? "USDT";
        recordPlatformFee({ source: "orderbook", amount: correctFee, asset: feeAssetSymbol, txRef: id });

        if (cancelIocRemainder) {
          const remainingLockRaw = remainingIocLockRaw({
            side,
            reservedRaw: parseUnits(lockAmount, LEDGER_DECIMALS),
            filledBaseRaw: totalFilledRaw,
            filledQuoteRaw: totalFillValueRaw,
          });
          try {
            await finalizeIocRemainder({
              orderId: id,
              walletAddress: body.walletAddress,
              lockAsset: lockAsset!,
              unlockAmount: fundingRef.startsWith("ledger:")
                ? formatUnits(remainingLockRaw, LEDGER_DECIMALS)
                : "0",
              filledQuantity: filledQuantityText,
              remainingQuantity: remainingQuantityText,
              price: averagePriceText,
              total: totalText,
              fee: correctFee,
              txid: lastTxid,
              matchedOrderId: lastMatchId,
            });
          } catch (unlockErr: any) {
            req.log.error(
              { err: unlockErr?.message, orderId: id, remainingLock: formatUnits(remainingLockRaw, LEDGER_DECIMALS) },
              "orders: matched IOC remainder could not be released; order kept non-matchable",
            );
            await db.update(ordersTable)
              .set({
                status: "processing",
                filledQuantity: filledQuantityText,
                remainingQuantity: remainingQuantityText,
                price: averagePriceText,
                total: totalText,
                fee: correctFee,
                txid: lastTxid,
                matchedOrderId: lastMatchId,
                updatedAt: new Date(),
              })
              .where(and(eq(ordersTable.id, id), eq(ordersTable.status, "pending")))
              .catch((stateErr: any) => req.log.error(
                { err: stateErr?.message, orderId: id },
                "orders: unable to persist the settled portion of a market order",
              ));
            const [waiting] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
            invalidateMarketOrderCaches(symbol);
            res.status(202).json({
              ...serializeOrder(waiting),
              matched: true,
              settlementTxid,
              settlementPending: true,
              explorerUrl: settlementExplorerUrl(settlementTxid, null),
              settlement: {
                evidenceState: "pending_confirmation",
                wasRealBroadcast: lastWasRealBroadcast,
              },
              code: "ORDER_REMAINDER_UNLOCK_PENDING",
              message: "The filled portion is recorded. The unfilled remainder is not matchable; its reserve needs reconciliation. Do not resubmit this order.",
            });
            return;
          }
        } else {
          await db.update(ordersTable)
            .set({
              status:            isFullyFilled ? "filled" : "open",
              filledQuantity:    filledQuantityText,
              remainingQuantity: remainingQuantityText,
              price:             (isMarket || isStopTriggered) ? averagePriceText : undefined,
              total:             totalText,
              fee:               correctFee,
              txid:              lastTxid,
              matchedOrderId:    lastMatchId,
              updatedAt:         new Date(),
            })
            .where(and(eq(ordersTable.id, id),
              incomingOrderbookFunding
                ? and(eq(ordersTable.status, "processing"), eq(ordersTable.txid, lastTxid!),
                    eq(ordersTable.matchedOrderId, lastMatchId!))
                : eq(ordersTable.status, "pending")));
        }

        const fillSymbol = symbol;
        const fillBase = fillSymbol.split("/")[0];
        pushNotification(body.walletAddress, {
          type:  isFullyFilled ? "order_filled" : "order_partial",
          title: isFullyFilled ? "Order Filled ✓" : cancelIocRemainder
            ? `Partially Filled — remainder cancelled`
            : `Partial Fill — ${filledQuantityText} ${fillBase}`,
          body:  `${filledQuantityText} ${fillBase} @ $${averagePriceText} avg · ${
            settlementEvidenceState === "confirmed_onchain"
              ? "Ethereum escrow settlement confirmed on-chain"
              : settlementEvidenceState === "broadcast_unconfirmed"
                ? "settlement transaction broadcast — confirmation pending"
                : settlementEvidenceState === "htlc_pending"
                  ? "matched — HTLC settlement pending"
                  : "recorded in your OrahDEX balance — no on-chain broadcast verified"
          }`,
          pair:  fillSymbol,
          txid:  lastTxid ?? undefined,
          side,
        });
      } else {
        // No fill occurred — release the incoming-order claim so the order remains
        // visible as open/cancelable instead of stuck in pending.
        await db.update(ordersTable)
          .set({ status: "open", updatedAt: new Date() })
          .where(and(eq(ordersTable.id, id), eq(ordersTable.status, "pending")));
      }
    }

    // Market orders are immediate-or-cancel. Do not convert a provider quote
    // into a filled order: external deposit and settlement are not verified
    // by this orderbook path. Release internal-ledger funds when no fill occurs.
    if ((isMarket || isStopTriggered) && totalFilled === 0) {
      if (fundingRef?.startsWith("ledger:") && lockAsset && parseFloat(lockAmount) > 0) {
        try {
          await unlockFunds({
            walletAddress: body.walletAddress,
            asset: lockAsset,
            amount: String(lockAmount),
          });
        } catch (unlockErr: any) {
          req.log.error({ err: unlockErr?.message, orderId: id, asset: lockAsset }, "orders: no-fill balance release failed");
          await db.update(ordersTable)
            .set({ status: "cancelled", updatedAt: new Date() })
            .where(eq(ordersTable.id, id));
          res.status(500).json({
            error: "The order did not fill, but its reserved balance could not be released. No external trade was reported.",
            code: "ORDER_UNLOCK_PENDING",
          });
          return;
        }
      }

      req.log.info({ orderId: id }, "orders: no executable orderbook liquidity — returning NO_LIQUIDITY");
      await db.delete(ordersTable).where(eq(ordersTable.id, id));
      res.status(422).json({
        error: `No matching ${side === "buy" ? "sellers" : "buyers"} found for this market order. Place a limit order to set your price, or try again when liquidity is available.`,
        code:  "NO_LIQUIDITY",
      });
      return;
    }

    // Return the created order (re-read for updated status if matched)
    const [created] = await db.select().from(ordersTable).where(eq(ordersTable.id, id));
    if (created) {
      try {
        await appendTradeExecutionEvent({
          subjectType: "order",
          subjectId: id,
          ownerAddress: created.walletAddress,
          event: orderStatusEvent(
            created.status,
            String(created.filledQuantity),
            String(created.remainingQuantity),
          ),
        });
        if (settlementTxid && /^(0x[0-9a-fA-F]{64}|[0-9a-fA-F]{64})$/.test(settlementTxid)) {
          const chainId = lastEvmHtlcSession?.chainId ?? created.chainId ?? null;
          await appendTradeExecutionEvent({
            subjectType: "order",
            subjectId: id,
            ownerAddress: created.walletAddress,
            event: {
              stage: "settlement_broadcast",
              status: "pending",
              title: "Settlement transaction broadcast",
              detail: "A transaction hash is recorded. This does not confirm finality or wallet balance refresh.",
              source: "backend",
              chainId,
              txHash: settlementTxid,
            },
          });
        }
      } catch (eventError) {
        req.log.error({ err: eventError, orderId: id }, "Final order execution event could not be persisted");
      }
    }
    invalidateMarketOrderCaches(symbol);

    // Derive quoteSymbol from the order symbol so the client never has to
    // parse it — required for fill notification display on all order types.
    const symbolParts = (created.symbol ?? "").split("/");
    const quoteSymbol = symbolParts[1]?.replace("-PERP", "") ?? "USDT";

    res.status(201).json({
      ...serializeOrder(created),
      matched:        !!settlementTxid,
      settlementTxid,
      // FE01: matched is not settled. Clients must key any on-chain claim
      // off evidenceState, not off the presence of a settlement reference.
      settlementPending: settlementEvidenceState === "htlc_pending",
      quoteSymbol,
      explorerUrl:    settlementExplorerUrl(settlementTxid, lastEvmHtlcSession?.chainId ?? null),
      // BSV Core DEX v2 settlement metadata
      settlement: settlementTxid ? {
        type:              lastSettlementType,
        crossChain:        lastCrossChain,
        evidenceState:     settlementEvidenceState,
        wasRealBroadcast:  lastWasRealBroadcast,
        htlcAddress:       lastHtlcAddress ?? null,
        htlcSecretHash:    lastHtlcSecretHash ?? null,
        htlcLocktimeBlocks: lastHtlcLocktimeBlocks ?? null,
        opReturnPayload:   lastOpReturnPayload ?? null,
      } : null,
      // EVM HTLC non-custodial settlement session (present when both parties are external EVM wallets)
      // The frontend should prompt both parties to lock their funds on-chain to complete the trade.
      evmHtlcSession: lastEvmHtlcSession ? {
        id:              lastEvmHtlcSession.id,
        tradeId:         lastEvmHtlcSession.tradeId,
        chainId:         lastEvmHtlcSession.chainId,
        contractAddress: lastEvmHtlcSession.contractAddress,
        secretHash:      lastEvmHtlcSession.secretHash,
        status:          lastEvmHtlcSession.status,
        sellerLock: {
          lockId:          lastEvmHtlcSession.sellerLock.lockId,
          contractAddress: lastEvmHtlcSession.sellerLock.contractAddress,
          asset:           lastEvmHtlcSession.sellerLock.asset,
          amount:          lastEvmHtlcSession.sellerLock.amount,
          tokenAddress:    lastEvmHtlcSession.sellerLock.tokenAddress,
          timelockUnix:    lastEvmHtlcSession.sellerLock.timelockUnix,
          calldata:        lastEvmHtlcSession.sellerLock.calldata,
          instructions:    lastEvmHtlcSession.sellerLock.instructions,
        },
        buyerLock: {
          lockId:          lastEvmHtlcSession.buyerLock.lockId,
          contractAddress: lastEvmHtlcSession.buyerLock.contractAddress,
          asset:           lastEvmHtlcSession.buyerLock.asset,
          amount:          lastEvmHtlcSession.buyerLock.amount,
          tokenAddress:    lastEvmHtlcSession.buyerLock.tokenAddress,
          timelockUnix:    lastEvmHtlcSession.buyerLock.timelockUnix,
          calldata:        lastEvmHtlcSession.buyerLock.calldata,
          instructions:    lastEvmHtlcSession.buyerLock.instructions,
        },
        expiresAt: lastEvmHtlcSession.expiresAt,
      } : null,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to place order");
    res.status(500).json({ error: "Internal server error" });
  } finally {
    for (const release of releaseSettlementOwners) release();
    if (releaseExposureLock) await releaseExposureLock();
  }
});

// ── GET /orders/escrow-locked ────────────────────────────────────────────────
// Live escrow deposits held on-chain for this wallet's open orders, per asset.
//
// Those coins/tokens have already LEFT the wallet — they sit in the escrow
// contract — so they are not part of the free balance the trade form shows as
// Available. Reporting them separately is what keeps "available for trade"
// honest: the trade form shows what can still be spent, and this shows what is
// already reserved for an open order. Must be declared before /orders/:orderId.
router.get("/orders/escrow-locked", async (req, res) => {
  const walletAddress = String(req.query.walletAddress ?? "").trim();
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (!requireWalletReadProof(req, res, walletAddress)) return;
  try {
    // Only orders funded by an on-chain escrow lock can hold a deposit.
    const { rows } = await pool.query<{ id: string; symbol: string; side: string }>(
      `SELECT id, symbol, side FROM orders
        WHERE LOWER(wallet_address) = LOWER($1)
          AND status IN ('open', 'pending', 'processing', 'partial')
          AND funding_ref LIKE 'evm-order:%'
        ORDER BY created_at DESC
        LIMIT 25`,
      [walletAddress],
    );

    const totals: Record<string, number> = {};
    const deposits: Array<{ orderId: string; chainId: number; asset: string; amount: string }> = [];
    for (const row of rows) {
      const found = await findEscrowDeposits(row.id);
      const [base, quote = "USDT"] = String(row.symbol ?? "").split("/");
      // A buy order locks the quote asset; a sell order locks the base asset.
      const asset = String(row.side) === "buy" ? quote : base;
      const native = found.length > 0 && isNativeAsset(found[0]!.chainId, asset);
      const decimals = found.length === 0
        ? 18
        : native
          ? 18
          : getTokenInfo(found[0]!.chainId, asset)?.decimals ?? 18;
      for (const f of found) {
        const amount = formatUnits(f.deposit.amount, decimals);
        const value = parseFloat(amount);
        if (!Number.isFinite(value) || value <= 0) continue;
        totals[asset] = (totals[asset] ?? 0) + value;
        deposits.push({ orderId: row.id, chainId: f.chainId, asset, amount });
      }
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({ walletAddress, deposits, totals });
  } catch (err: any) {
    // Fail closed: an unreadable escrow balance is reported as unavailable,
    // never as zero, so the trade form cannot present locked funds as free.
    req.log.error({ err: err?.message, walletAddress }, "Failed to read escrow-locked balances");
    res.status(503).json({
      error: "Escrow balances could not be read right now. No balance was changed.",
      code: "ESCROW_BALANCE_UNAVAILABLE",
    });
  }
});

// ── GET /orders/:orderId ──────────────────────────────────────────────────────
// Owner-only detail. This was an unauthenticated projection oracle: anyone
// who learned/guessed an order id could read its owner wallet, side,
// amounts, status, txid and matched order. Require the same signed
// wallet-read proof as GET /orders, and answer a uniform 404 for both
// unknown ids and orders owned by a different wallet.
router.get("/orders/:orderId", async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const walletAddress = String(req.query.walletAddress ?? "").trim();
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (!requireWalletReadProof(req, res, walletAddress, { headersOnly: true })) return;
  try {
    const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, req.params.orderId));
    if (!order || !sameWalletAddress(order.walletAddress, walletAddress)) {
      res.status(404).json({ error: "Order not found" });
      return;
    }
    // Owner projection only: status verification for cancel flows. No
    // signedTx, nonce, fundingRef, fee or bot flags; full owner detail is
    // the signed GET /orders list.
    const full = serializeOrder(order);
    res.json({
      id: full.id, symbol: full.symbol, walletAddress: full.walletAddress,
      networkType: full.networkType, side: full.side, type: full.type,
      status: full.status, price: full.price, priceExact: full.priceExact,
      quantity: full.quantity, quantityExact: full.quantityExact,
      filledQuantity: full.filledQuantity, filledQuantityExact: full.filledQuantityExact,
      remainingQuantity: full.remainingQuantity, remainingQuantityExact: full.remainingQuantityExact,
      total: full.total, totalExact: full.totalExact, txid: full.txid,
      matchedOrderId: full.matchedOrderId, chainId: full.chainId,
      createdAt: full.createdAt, updatedAt: full.updatedAt,
      explorerUrl: settlementExplorerUrl(order.txid, null),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get order");
    res.status(500).json({ error: "Internal server error" });
  }
});

// Reconcile an already-completed Ethereum refund from its confirmed contract
// event. This changes only order metadata; it never credits an internal balance.
router.post("/orders/:orderId/reconcile-evm-cancellation", async (req, res) => {
  const walletAddress = String(req.body?.walletAddress ?? "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    res.status(400).json({ error: "A valid Ethereum wallet address is required." });
    return;
  }

  try {
    const [order] = await db.select().from(ordersTable)
      .where(eq(ordersTable.id, req.params.orderId))
      .limit(1);
    if (!order || !sameWalletAddress(order.walletAddress, walletAddress)) {
      res.status(404).json({ error: "Order not found or not owned by this wallet." });
      return;
    }
    const funding = parseEvmOrderbookFundingRef(order.fundingRef);
    if (!funding) {
      res.status(409).json({ error: "This order does not contain verifiable Ethereum escrow details." });
      return;
    }

    const cancellation = await findConfirmedEvmOrderbookCancellation({
      escrowAddress: funding.escrowAddress,
      orderKey: funding.orderKey,
      walletAddress: order.walletAddress,
      lockTxHash: funding.lockTxHash,
    });
    if (!cancellation) {
      res.status(409).json({
        error: "No confirmed cancellation refund was found. The order was not changed and no balance was credited.",
        code: "ORDERBOOK_REFUND_NOT_CONFIRMED",
      });
      return;
    }

    const refundAsset = String(order.side) === "buy"
      ? String(order.symbol).split("/")[1] ?? "quote asset"
      : String(order.symbol).split("/")[0] ?? "base asset";
    try {
      await appendTradeExecutionEvent({
        subjectType: "order",
        subjectId: order.id,
        ownerAddress: order.walletAddress,
        event: {
          stage: "refund_confirmed",
          status: "verified",
          title: "Ethereum escrow cancellation and refund verified",
          detail: `Confirmed refund amount: ${formatUnits(cancellation.refundAmount, 18)} ${refundAsset}. The internal balance was not credited by this reconciliation.`,
          source: "chain_receipt",
          chainId: 1,
          txHash: cancellation.txHash,
          explorerUrl: `${EVM_CHAINS[1].blockExplorer}/tx/${cancellation.txHash}`,
        },
      });
    } catch {
      // A telemetry outage must never prevent an already verified refund from
      // completing its existing idempotent database reconciliation.
      res.setHeader("X-Execution-History", "unavailable");
      req.log.warn({ orderId: order.id }, "Verified refund history could not be persisted");
    }

    const { rows } = await pool.query<Record<string, unknown>>(
      `UPDATE orders
          SET status = 'cancelled',
              txid = CASE WHEN txid IS NULL OR txid = '' THEN $3 ELSE txid END,
              updated_at = NOW()
        WHERE id = $1
          AND LOWER(wallet_address) = LOWER($2)
          AND funding_ref = $4
          AND status IN ('open', 'partial', 'cancelled', 'recovery_quarantined')
        RETURNING *`,
      [req.params.orderId, walletAddress, cancellation.txHash, order.fundingRef],
    );
    const row = rows[0];
    if (!row) {
      const [latest] = await db.select().from(ordersTable)
        .where(eq(ordersTable.id, req.params.orderId))
        .limit(1);
      if (!latest || !sameWalletAddress(latest.walletAddress, walletAddress)) {
        res.status(404).json({ error: "Order not found or not owned by this wallet." });
        return;
      }
      if (latest.status !== "cancelled") {
        res.status(409).json({ error: "A settlement for this order is still being reconciled, so its state was not changed. Refresh after reconciliation and retry the refund check; no balance was credited.", code: "ORDER_STATE_CHANGED" });
        return;
      }
      res.json({
        ...serializeOrder(latest),
        cancellationTxHash: cancellation.txHash,
        refundAmountRaw: cancellation.refundAmount.toString(),
        refundAmount: formatUnits(cancellation.refundAmount, 18),
        refundAsset: String(latest.side) === "buy"
          ? String(latest.symbol).split("/")[1] ?? "quote asset"
          : String(latest.symbol).split("/")[0] ?? "base asset",
        refundConfirmed: true,
        balanceCredited: false,
      });
      return;
    }

    invalidateMarketOrderCaches(String(row.symbol ?? order.symbol));
    res.json({
      ...serializeOrder(row as any),
      cancellationTxHash: cancellation.txHash,
      refundAmountRaw: cancellation.refundAmount.toString(),
      refundAmount: formatUnits(cancellation.refundAmount, 18),
      refundAsset: String(row.side) === "buy"
        ? String(row.symbol).split("/")[1] ?? "quote asset"
        : String(row.symbol).split("/")[0] ?? "base asset",
      refundConfirmed: true,
      balanceCredited: false,
    });
  } catch (error: any) {
    req.log.error({ err: error, orderId: req.params.orderId }, "evm-order-cancellation: refund reconciliation failed");
    res.status(502).json({
      error: "Ethereum cancellation could not be confirmed. No balance was credited.",
      code: "ORDERBOOK_REFUND_RECONCILIATION_FAILED",
    });
  }
});

// ── DELETE /orders/:orderId ───────────────────────────────────────────────────
// Atomically cancels the order AND unlocks its reserved balance in a single
// pool transaction.  No fire-and-forget — if the unlock fails the entire
// operation rolls back and the order stays open so the client can retry.
// The POST /orders/recover-locked endpoint remains available as a last-resort
// reconciliation tool for any previously-orphaned locks.
router.delete("/orders/:orderId", async (req, res) => {
  try {
    const body = req.body;
    if (!body.walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }

    const [existingOrder] = await db.select().from(ordersTable)
      .where(eq(ordersTable.id, req.params.orderId))
      .limit(1);
    if (!existingOrder || !sameWalletAddress(existingOrder.walletAddress, String(body.walletAddress))) {
      res.status(404).json({ error: "Order not found or not owned by this wallet" });
      return;
    }
    if (existingOrder.fundingRef?.startsWith("evm-order:")) {
      const escrowFunding = parseEvmOrderbookFundingRef(existingOrder.fundingRef);
      const cancelTxHash = String(body.orderbookCancelTxHash ?? "");
      if (!escrowFunding) {
        res.status(409).json({ error: "Stored Ethereum escrow details are invalid; do not retry a wallet transaction.", code: "ORDERBOOK_CANCEL_INVALID" });
        return;
      }
      if (!/^0x[0-9a-fA-F]{64}$/.test(cancelTxHash)) {
        res.status(400).json({ error: "A confirmed Ethereum escrow cancellation transaction is required.", code: "ORDERBOOK_CANCEL_INVALID" });
        return;
      }
      try {
        await verifyEvmOrderbookCancelTx({
          escrowAddress: escrowFunding.escrowAddress,
          orderKey: escrowFunding.orderKey,
          walletAddress: existingOrder.walletAddress,
          txHash: cancelTxHash,
        });
      } catch (proofErr: any) {
        res.status(400).json({
          error: String(proofErr?.message ?? "Ethereum cancellation could not be verified."),
          code: "ORDERBOOK_CANCEL_INVALID",
        });
        return;
      }

      const { rows } = await pool.query<Record<string, unknown>>(
        `UPDATE orders
            SET status = 'cancelled', txid = $3, updated_at = NOW()
          WHERE id = $1
            AND LOWER(wallet_address) = LOWER($2)
            AND funding_ref = $4
            AND status IN ('open', 'partial', 'cancelled', 'recovery_quarantined')
          RETURNING *`,
        [req.params.orderId, body.walletAddress, cancelTxHash, existingOrder.fundingRef],
      );
      if (!rows.length) {
        const [latest] = await db.select().from(ordersTable)
          .where(eq(ordersTable.id, req.params.orderId))
          .limit(1);
        if (latest?.status === "cancelled") {
          res.json(serializeOrder(latest));
          return;
        }
        res.status(409).json({ error: "A settlement for this order is still being reconciled, so it was not flipped to cancelled. Refresh after reconciliation and retry; the on-chain refund proof stays valid.", code: "ORDER_STATE_CHANGED" });
        return;
      }
      const row = rows[0]!;
      try {
        await appendTradeExecutionEvent({
          subjectType: "order",
          subjectId: String(row.id),
          ownerAddress: String(row.wallet_address),
          event: {
            stage: "refund_confirmed",
            status: "verified",
            title: "Ethereum escrow cancellation receipt verified",
            detail: "The signed cancellation transaction and escrow event were verified before the order state changed.",
            source: "chain_receipt",
            chainId: escrowFunding.chainId,
            txHash: cancelTxHash,
            explorerUrl: `${EVM_CHAINS[escrowFunding.chainId].blockExplorer}/tx/${cancelTxHash}`,
          },
        });
      } catch {
        res.setHeader("X-Execution-History", "unavailable");
        req.log.warn({ orderId: String(row.id) }, "Verified cancellation history could not be persisted");
      }
      invalidateMarketOrderCaches(String(row.symbol ?? existingOrder.symbol));
      res.json({
        id: String(row.id ?? ""),
        walletAddress: String(row.wallet_address ?? ""),
        symbol: String(row.symbol ?? ""),
        side: String(row.side ?? ""),
        type: String(row.type ?? ""),
        status: String(row.status ?? ""),
        price: row.price != null ? parseFloat(String(row.price)) : undefined,
        quantity: parseFloat(String(row.quantity ?? "0")),
        filledQuantity: parseFloat(String(row.filled_quantity ?? "0")),
        remainingQuantity: parseFloat(String(row.remaining_quantity ?? "0")),
        fee: parseFloat(String(row.fee ?? "0")),
        total: row.total != null ? parseFloat(String(row.total)) : undefined,
        txid: row.txid ?? null,
        fundingRef: row.funding_ref ?? null,
        createdAt: row.created_at ?? null,
        updatedAt: row.updated_at ?? null,
      });
      return;
    }

    if (existingOrder.status === "cancelled") {
      res.json(serializeOrder(existingOrder));
      return;
    }
    if (existingOrder.status !== "open") {
      res.status(409).json({
        error: existingOrder.status === "filled"
          ? "This order has already filled and cannot be cancelled."
          : "This order is being matched or settled. Refresh its status before retrying cancellation.",
        code: "ORDER_STATE_CHANGED",
      });
      return;
    }

    const nonce = String(body.nonce ?? "");
    const expiry = String(body.expiry ?? "");
    const signature = String(body.signature ?? "");
    const expirySeconds = Number(expiry);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      !signature ||
      !/^[A-Za-z0-9-]{8,128}$/.test(nonce) ||
      !Number.isSafeInteger(expirySeconds) ||
      expirySeconds <= nowSeconds ||
      expirySeconds > nowSeconds + 300
    ) {
      res.status(401).json({ error: "A fresh signed wallet authorization is required to cancel this order.", code: "CANCEL_AUTH_REQUIRED" });
      return;
    }
    const nonceKey = `${detectIsEvmAddress(String(body.walletAddress)) ? String(body.walletAddress).toLowerCase() : String(body.walletAddress)}:${nonce}`;
    const usedUntil = cancelActionNonces.get(nonceKey);
    if (usedUntil && usedUntil > Date.now()) {
      res.status(409).json({ error: "This cancellation authorization was already used. Sign a fresh request.", code: "CANCEL_AUTH_REPLAYED" });
      return;
    }
    try {
      verifyWalletMessageSignature(
        String(body.walletAddress),
        buildOrderActionAuthMessage({
          walletAddress: String(body.walletAddress),
          action: "cancel",
          orderId: String(req.params.orderId),
          nonce,
          expiry,
        }),
        signature,
      );
    } catch (signatureErr: any) {
      res.status(401).json({ error: String(signatureErr?.message ?? "Invalid cancellation signature."), code: "CANCEL_AUTH_INVALID" });
      return;
    }
    cancelActionNonces.set(nonceKey, expirySeconds * 1000);

    const client = await pool.connect();
    let orderRow: Record<string, unknown>;
    try {
      await client.query("BEGIN");

      // Step 1: Mark the order cancelled (only if open and owned by this wallet)
      const walletPredicate = detectIsEvmAddress(existingOrder.walletAddress)
        ? "LOWER(wallet_address) = LOWER($2)"
        : "wallet_address = $2";
      const { rows: cancelRows } = await client.query<Record<string, unknown>>(
        `UPDATE orders
         SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1
           AND ${walletPredicate}
           AND status = 'open'
         RETURNING *`,
        [req.params.orderId, body.walletAddress],
      );

      if (!cancelRows.length) {
        await client.query("ROLLBACK");
        const [latest] = await db.select().from(ordersTable)
          .where(eq(ordersTable.id, req.params.orderId))
          .limit(1);
        if (latest && sameWalletAddress(latest.walletAddress, String(body.walletAddress))) {
          if (latest.status === "cancelled") {
            res.json(serializeOrder(latest));
            return;
          }
          res.status(409).json({
            error: "Order state changed while cancellation was being processed. Refresh and retry if it is still open.",
            code: "ORDER_STATE_CHANGED",
          });
          return;
        }
        res.status(404).json({ error: "Order not found or not owned by this wallet" });
        return;
      }
      orderRow = cancelRows[0]!;

      // Step 2: Compute the unlock amount
      const symbol    = String(orderRow.symbol ?? "");
      const side      = String(orderRow.side   ?? "");
      const [base, quote = "USDT"] = symbol.split("/");
      const lockAsset = side === "buy" ? quote : base;
      const remaining = parseFloat(String(orderRow.remaining_quantity ?? "0"));
      let   lockPrice = parseFloat(String(orderRow.price ?? "0"));

      // Market buy orders have no stored price — look up the current market
      // price within the same connection so the unlock mirrors the lock.
      if (!lockPrice && side === "buy") {
        const { rows: mktRows } = await client.query<{ last_price: string }>(
          `SELECT last_price FROM markets WHERE symbol = $1 LIMIT 1`,
          [symbol],
        );
        lockPrice = mktRows[0] ? parseFloat(mktRows[0].last_price) : 0;
      }

      // The placement lock mirrors POST /orders: a market buy reserves
      // qty * price * 1.005 (the 0.5% slippage buffer), every other order
      // reserves qty * price (buy) or qty (sell). Unlocking only the
      // un-buffered amount left the buffer locked forever, so the available
      // balance never fully came back for the next trade. The LEAST/ GREATEST
      // clamp below still caps the release at what is actually locked.
      const reservationFactor =
        side === "buy" && String(orderRow.type ?? "") === "market" ? 1.005 : 1;
      const lockAmount = (side === "buy" ? lockPrice * remaining : remaining) * reservationFactor;

      // Step 3: Unlock reserved balance in the same transaction
      if (lockAmount > 0 && lockAsset) {
        const wallet     = String(orderRow.wallet_address ?? "");
        assertLedgerIdentityAllowed(wallet, { allowReservedSystemIdentity: wallet === BOT_ADDRESS });
        const normWallet = /^0x/i.test(wallet) ? wallet.toLowerCase() : wallet;
        await client.query(
          `UPDATE user_balances
           SET locked     = GREATEST(locked - $1::numeric, '0'),
               available  = available + LEAST($1::numeric, locked),
               updated_at = NOW()
           WHERE wallet_address = $2 AND asset_symbol = $3`,
          [lockAmount.toFixed(18), normWallet, lockAsset],
        );
      }

      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK").catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    // Return a serialized response from the raw DB row
    invalidateMarketOrderCaches(String(orderRow!.symbol ?? ""));
    try {
      await appendTradeExecutionEvent({
        subjectType: "order",
        subjectId: String(orderRow!.id),
        ownerAddress: String(orderRow!.wallet_address),
        event: orderStatusEvent(
          String(orderRow!.status ?? "cancelled"),
          String(orderRow!.filled_quantity ?? "0"),
          String(orderRow!.remaining_quantity ?? "0"),
        ),
      });
    } catch (eventError) {
      req.log.error({ err: eventError, orderId: req.params.orderId }, "Cancellation event could not be persisted");
    }
    res.json({
      id:                String(orderRow!.id ?? ""),
      walletAddress:     String(orderRow!.wallet_address ?? ""),
      symbol:            String(orderRow!.symbol ?? ""),
      side:              String(orderRow!.side ?? ""),
      type:              String(orderRow!.type ?? ""),
      status:            String(orderRow!.status ?? ""),
      price:             orderRow!.price != null ? parseFloat(String(orderRow!.price)) : undefined,
      quantity:          parseFloat(String(orderRow!.quantity ?? "0")),
      filledQuantity:    parseFloat(String(orderRow!.filled_quantity ?? "0")),
      remainingQuantity: parseFloat(String(orderRow!.remaining_quantity ?? "0")),
      fee:               parseFloat(String(orderRow!.fee ?? "0")),
      total:             orderRow!.total != null ? parseFloat(String(orderRow!.total)) : undefined,
      txid:              orderRow!.txid ?? null,
      createdAt:         orderRow!.created_at ?? null,
      updatedAt:         orderRow!.updated_at ?? null,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to cancel order");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /orders/recover-locked ───────────────────────────────────────────────
// Scans the ledger for locked balances that exceed what open orders actually
// require, and moves the excess back to available.
// This recovers funds that were orphaned when a cancel request previously
// failed silently (e.g. wallet-address mismatch across BSV/EVM networks).
// Accepts optional `altAddress` for cross-network Orah wallet users.
router.post("/orders/recover-evm", async (req, res) => {
  const walletAddress = String(req.body?.walletAddress ?? "").trim();
  const lockTxHash = String(req.body?.lockTxHash ?? "").trim().toLowerCase();
  const activating = req.body?.activateOrderKey !== undefined;
  const activateOrderKey = String(req.body?.activateOrderKey ?? "").trim().toLowerCase();
  if (activating) {
    const gate = spotPilotDecision(process.env, pilotOptions());
    if (!gate.allowed) { res.status(503).json({ error: gate.error, code: gate.code }); return; }
    if (!/^0x[0-9a-f]{64}$/.test(activateOrderKey) || !lockTxHash) {
      res.status(400).json({ error: "Activation requires an exact order key and lock transaction hash." }); return;
    }
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    res.status(400).json({ error: "A valid Ethereum wallet address is required." });
    return;
  }
  if (lockTxHash && !/^0x[0-9a-fA-F]{64}$/.test(lockTxHash)) {
    res.status(400).json({ error: "The optional Ethereum transaction hash is invalid." });
    return;
  }

  const walletKey = walletAddress.toLowerCase();
  if (!await requireFinancialActionProof(req, res, walletKey, activating
    ? { action: "orders.activate-recovered-evm", lockTxHash, orderKey: activateOrderKey }
    : { action: "orders.recover-evm", lockTxHash })) return;
  // Activate only previously quarantined orders, never on the discovery request.
  const lastAttempt = evmRecoveryLastAttempt.get(walletKey);
  if (!activating && lastAttempt && Date.now() - lastAttempt < EVM_RECOVERY_COOLDOWN_MS) {
    res.status(429).json({ error: "Please wait a few seconds before rescanning this wallet." });
    return;
  }
  if (!activating) evmRecoveryLastAttempt.set(walletKey, Date.now());

  try {
    const recoveryCursorKey = `evm_orderbook_recovery_cursor:${walletKey}`;
    const cursorResult = activating ? { rows: [] } : await pool.query(
      "UPDATE platform_settings SET updated_at = now() WHERE key = $1 RETURNING value",
      [recoveryCursorKey],
    );
    const savedCursorText = String(cursorResult.rows[0]?.value ?? "");
    const savedCursor = /^\d{1,20}$/.test(savedCursorText) ? BigInt(savedCursorText) : null;
    const reorgWindowBlocks = 64n;
    const scanStartBlock = savedCursor === null
      ? undefined
      : savedCursor >= reorgWindowBlocks
        ? savedCursor - reorgWindowBlocks + 1n
        : 0n;
    const recoveredRows = await db
      .select({ id: ordersTable.id })
      .from(ordersTable)
      .where(and(
        sql`lower(${ordersTable.walletAddress}) = ${walletKey}`,
        eq(ordersTable.networkType, "evm"),
        sql`${ordersTable.status} IN ('open', 'recovery_quarantined')`,
        sql`${ordersTable.id} LIKE 'evm-recovered:%'`,
      ));
    const knownOrderKeys = recoveredRows
      .map(({ id }) => String(id).replace(/^evm-recovered:/, ""))
      .filter((orderKey) => /^0x[0-9a-fA-F]{64}$/.test(orderKey));
    // Older repair jobs could hide an active escrow behind a DB-only cancelled
    // status. Include a bounded set of its lock receipts even when the recovery
    // cursor has moved past them. The scanner still verifies maker and live
    // contract state; a database row alone cannot reopen an order.
    const suspectRows = await db
      .select({ fundingRef: ordersTable.fundingRef })
      .from(ordersTable)
      .where(and(
        sql`lower(${ordersTable.walletAddress}) = ${walletKey}`,
        eq(ordersTable.status, "cancelled"),
        sql`${ordersTable.fundingRef} LIKE 'evm-order:1:%'`,
        sql`${ordersTable.txid} IS NULL`,
      ))
      .orderBy(desc(ordersTable.updatedAt))
      .limit(50);
    const knownLockTxHashes = [...new Set([
      ...(lockTxHash ? [lockTxHash] : []),
      ...suspectRows.map(row => String(row.fundingRef ?? "").split(":")[4] ?? "")
        .filter(hash => /^0x[0-9a-fA-F]{64}$/.test(hash)),
    ])];
    try {
      if (!activating) await pool.query(
        `DELETE FROM platform_settings
         WHERE key ~ '^evm_orderbook_recovery_cursor:0x[0-9a-f]{40}$'
           AND updated_at < $1
           AND key <> $2`,
        [new Date(Date.now() - EVM_ORDERBOOK_RECOVERY_CURSOR_RETENTION_MS), recoveryCursorKey],
      );
    } catch (cleanupError) {
      req.log.warn({ err: cleanupError }, "evm-order-recovery: stale cursor cleanup failed");
    }
    const recoveryScan = await findActiveEvmOrderbookOrders(
      walletAddress,
      activating ? [lockTxHash] : knownLockTxHashes,
      scanStartBlock,
      activating ? [activateOrderKey] : knownOrderKeys,
    );
    const chainOrders = recoveryScan.orders;
    let restoredCount = 0;

    for (const orderKey of activating ? [] : recoveryScan.orphanedOrderKeys) {
      for (const status of ["open", "recovery_quarantined"]) {
      await db.update(ordersTable)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(and(
          eq(ordersTable.id, `evm-recovered:${orderKey.toLowerCase()}`),
          eq(ordersTable.status, status),
        ));
      }
    }

    for (const chainOrder of chainOrders) {
      if (activating && (chainOrder.orderKey.toLowerCase() !== activateOrderKey || chainOrder.lockTxHash.toLowerCase() !== lockTxHash)) continue;
      if (chainOrder.expiresAt <= Math.floor(Date.now() / 1000)) continue;

      const baseSymbol = ethereumSymbolForAddress(chainOrder.baseToken);
      const quoteSymbol = ethereumSymbolForAddress(chainOrder.quoteToken);
      if (!baseSymbol || !quoteSymbol) {
        req.log.warn(
          { orderKey: chainOrder.orderKey, baseToken: chainOrder.baseToken, quoteToken: chainOrder.quoteToken },
          "evm-order-recovery: skipping an order with an unregistered token",
        );
        continue;
      }

      const originalRaw = BigInt(chainOrder.originalBaseAmountRaw);
      const remainingRaw = BigInt(chainOrder.remainingBaseAmountRaw);
      const priceRaw = BigInt(chainOrder.limitPriceX18);
      if (originalRaw <= 0n || remainingRaw <= 0n || remainingRaw > originalRaw || priceRaw <= 0n) continue;

      const quantity = formatUnits(originalRaw, 18);
      const remainingQuantity = formatUnits(remainingRaw, 18);
      const filledQuantity = formatUnits(originalRaw - remainingRaw, 18);
      const price = formatUnits(priceRaw, 18);
      // R26-9/ER-R01: a partially-filled recovered BUY records filled x
      // limit (rounded up — an upper bound). A partially-filled SELL
      // has no such bound (fills execute at/above limit), so its total
      // stays NULL/unknown and aggregate admission fails closed.
      const total = originalRaw === remainingRaw
        ? formatUnits(mulDiv(originalRaw, priceRaw, 1_000_000_000_000_000_000n, "floor"), 18)
        : chainOrder.side === "sell"
          // ER-R01: sell fills execute at/above the limit, so filled x
          // limit undercounts executed notional. Unknown (NULL) fails
          // cap admission closed until verified events reconstruct it.
          ? null
          : formatUnits(mulDiv(originalRaw - remainingRaw, priceRaw, 1_000_000_000_000_000_000n, "ceil"), 18);
      const partiallyFilled = originalRaw !== remainingRaw;
      const symbol = `${baseSymbol}/${quoteSymbol}`;
      const fundingRef = `evm-order:1:${chainOrder.escrowAddress}:${chainOrder.orderKey}:${chainOrder.lockTxHash}`;
      const recoveredAt = new Date();

      const recoveredFields = {
        symbol,
        walletAddress: walletKey,
        networkType: "evm",
        side: chainOrder.side,
        type: "limit",
        status: "recovery_quarantined",
        price,
        quantity,
        filledQuantity,
        remainingQuantity,
        total,
        fee: "0",
        feeAsset: quoteSymbol,
        timeInForce: "GTC",
        txid: null,
        signedTx: null,
        matchedOrderId: null,
        fundingRef,
        nonce: `evm-recovered:${chainOrder.orderKey.toLowerCase()}`,
        expiry: String(chainOrder.expiresAt),
        chainId: 1,
        isBot: false,
        isSynthetic: false,
        updatedAt: recoveredAt,
      };

      const [existing] = await db
        .select({
          id: ordersTable.id,
          status: ordersTable.status,
          nonce: ordersTable.nonce,
          txid: ordersTable.txid,
          signedTx: ordersTable.signedTx,
          matchedOrderId: ordersTable.matchedOrderId,
        })
        .from(ordersTable)
        .where(and(
          sql`lower(${ordersTable.walletAddress}) = ${walletKey}`,
          eq(ordersTable.fundingRef, fundingRef),
        ))
        .limit(1);

      if (existing) {
        const existingStatus = String(existing.status ?? "");
        const existingTxid = typeof existing.txid === "string" ? existing.txid : "";
        const hasExistingExecutionProof = Boolean(
          existingTxid || existing.signedTx || existing.matchedOrderId,
        );
        const settlementMayBeInFlight = ["pending", "processing", "settlement_pending"]
          .includes(existingStatus);

        // Do not let an order-book rescan turn an uncertain settlement back
        // into an open order or erase its submitted transaction/link. The
        // settlement worker owns receipt reconciliation for these rows.
        if (settlementMayBeInFlight || hasExistingExecutionProof) {
          continue;
        }

        if (activating) {
          if (existingStatus !== "recovery_quarantined") continue;
          if (!(await getEvmOrderbookEscrowConfig()).available) { res.status(503).json({ error: "Verified escrow matching is unavailable." }); return; }
          if (!supportsEthereumOrderbookPair(baseSymbol, quoteSymbol) ||
              !await isActiveEthereumOrderbookPair(symbol)) {
            res.status(403).json({ error: "Ethereum escrow pair is not enabled.", code: "ORDERBOOK_PAIR_NOT_ENABLED" }); return;
          }
          const [market] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, symbol));
          // Active escrow-pair verification immediately above is the
          // escrow context for the allowlisted bridge pair.
          const priced = evaluatePricedPair(market, symbol, { allowWalletEscrowBridgePair: true });
          if (!priced.ok) { res.status(400).json({ error: priced.error, code: priced.code }); return; }
          // Use the verified original quantity (conservative) and on-chain limit price.
          const limits = evaluateOrderLimits({ symbol, walletAddress: walletKey, quantity, price }, process.env, pilotOptions());
          if (!limits.allowed) { res.status(403).json({ error: limits.error, code: limits.code }); return; }
          const gate = spotPilotDecision(process.env, pilotOptions());
          if (!gate.allowed) { res.status(503).json({ error: gate.error, code: gate.code }); return; }
          if (chainOrder.expiresAt <= Math.floor(Date.now() / 1000)) {
            res.status(409).json({ error: "Recovered order expired before activation." }); return;
          }
          // Only the previously quarantined row can be promoted. Match/cancel races
          // cannot overwrite a changed status, funding reference or execution proof.
          const [activated] = await db.update(ordersTable)
            .set({ ...recoveredFields, status: "open", nonce: `evm-recovered-activated:${activateOrderKey}` })
            .where(and(
              eq(ordersTable.id, existing.id),
              eq(ordersTable.status, "recovery_quarantined"),
              eq(ordersTable.fundingRef, fundingRef),
              sql`lower(${ordersTable.walletAddress}) = ${walletKey}`,
              sql`${ordersTable.txid} IS NOT DISTINCT FROM ${existing.txid}`,
              sql`${ordersTable.signedTx} IS NOT DISTINCT FROM ${existing.signedTx}`,
              sql`${ordersTable.matchedOrderId} IS NOT DISTINCT FROM ${existing.matchedOrderId}`,
            )).returning({ id: ordersTable.id });
          if (!activated) { res.status(409).json({ error: "Recovered order changed during activation." }); return; }
          invalidateMarketOrderCaches(symbol);
          res.json({
            count: 1, activated: true, status: "open", orderId: activated.id,
            ...(partiallyFilled ? {
              warning: "This recovered order was already partially filled on-chain. Its prior executed notional counts toward the aggregate caps (unknown for a partially-filled sell, which fails cap admission closed until reconstructed from verified settlement events); cancel/refund of the remainder stays available.",
              partiallyFilled: true,
              filledQuantity,
              priorExecutedNotional: total,
            } : {}),
          }); return;
        }
        // Discovery never rewrites an already active/native order. A cancelled
        // row with no execution proof can only be recovered into quarantine.
        const legacyRecoveredOpen = existingStatus === "open" && existing.id.startsWith("evm-recovered:") &&
          existing.nonce !== `evm-recovered-activated:${chainOrder.orderKey.toLowerCase()}`;
        if (existingStatus !== "cancelled" && existingStatus !== "recovery_quarantined" && !legacyRecoveredOpen) continue;

        // Compare the observed row at write time: a matcher may have claimed it
        // while the recovery scan was reading blockchain state.
        const [restored] = await db.update(ordersTable)
          .set(recoveredFields)
          .where(and(
            eq(ordersTable.id, existing.id),
            eq(ordersTable.status, existing.status),
            sql`${ordersTable.nonce} IS NOT DISTINCT FROM ${existing.nonce}`,
            sql`${ordersTable.txid} IS NOT DISTINCT FROM ${existing.txid}`,
            sql`${ordersTable.signedTx} IS NOT DISTINCT FROM ${existing.signedTx}`,
            sql`${ordersTable.matchedOrderId} IS NOT DISTINCT FROM ${existing.matchedOrderId}`,
          ))
          .returning({ id: ordersTable.id });
        if (restored) restoredCount += 1;
        continue;
      }

      if (activating) continue;
      const [inserted] = await db.insert(ordersTable).values({
        id: `evm-recovered:${chainOrder.orderKey.toLowerCase()}`,
        ...recoveredFields,
        createdAt: recoveredAt,
      }).onConflictDoNothing().returning({ id: ordersTable.id });
      if (inserted) restoredCount += 1;
    }

    if (activating) {
      res.status(409).json({ error: "No matching, currently funded quarantined order was found." }); return;
    }

    // Persist only after every discovered order has been reconciled with the
    // database. If the process stops earlier, the next request safely replays
    // this range and the deterministic order ID/funding reference prevents
    // duplicate rows.
    if (recoveryScan.scannedThroughBlock !== null) {
      await pool.query(
        `INSERT INTO platform_settings (key, value, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (key) DO UPDATE
         SET value = GREATEST(platform_settings.value::numeric, EXCLUDED.value::numeric)::text,
             updated_at = now()`,
        [recoveryCursorKey, recoveryScan.scannedThroughBlock.toString()],
      );
    }

    req.log.info(
      { walletAddress: walletKey, chainOrders: chainOrders.length, restoredCount },
      "evm-order-recovery: synchronized active Ethereum escrow orders",
    );
    res.json({ count: restoredCount, status: "recovery_quarantined", activated: false });
  } catch (err) {
    req.log.error({ err, walletAddress: walletKey }, "evm-order-recovery: scan failed");
    res.status(502).json({
      error: "Ethereum escrow recovery could not complete. No funds were moved.",
      code: "EVM_RECOVERY_FAILED",
    });
  }
});

// Legacy aggregate recovery cannot distinguish live reservations from orphaned locks.
// Fail closed until authenticated, transactionally reconciled recovery is available.
router.post("/orders/recover-locked", (_req, res) => {
  res.status(503).json({
    code: "LEDGER_RECOVERY_REQUIRES_RECONCILIATION",
    error: "Automatic ledger recovery is unavailable. Existing funds remain locked until verified reconciliation. Ethereum on-chain escrow recovery is a separate flow.",
    recovered: [],
    count: 0,
  });
});

// ── POST /orders/precheck ─────────────────────────────────────────────────────
// Validates a potential order WITHOUT creating any DB record or transaction.
// This is order-book validation only; it never estimates AMM or swap liquidity.
router.post("/orders/spot-pilot-preflight", async (req, res) => {
  try {
    const gate = spotPilotDecision(process.env, pilotOptions());
    if (!gate.allowed) { res.status(503).json(gate); return; }
    const { symbol, walletAddress, quantity, price, chainId, type } = req.body ?? {};
    if (chainId !== 1 || type !== "limit" || !/^0x[0-9a-fA-F]{40}$/.test(String(walletAddress ?? "")) || typeof symbol !== "string") {
      res.status(400).json({ code: "SPOT_ESCROW_ONLY", error: "An Ethereum wallet and limit order are required." }); return;
    }
    const [base, quote] = symbol.split("/");
    if (!base || !quote || !supportsEthereumOrderbookPair(base, quote) || !await isActiveEthereumOrderbookPair(symbol) || !(await getEvmOrderbookEscrowConfig()).available) {
      res.status(503).json({ code: "WALLET_SETTLEMENT_UNAVAILABLE", error: "Wallet escrow is unavailable for this pair." }); return;
    }
    const [market] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, symbol));
    // Active escrow-pair verification immediately above is the escrow
    // context for the allowlisted bridge pair.
    const priced = evaluatePricedPair(market, symbol, { allowWalletEscrowBridgePair: true });
    if (!priced.ok) { res.status(400).json(priced); return; }
    const limits = evaluateOrderLimits({ symbol, walletAddress, quantity, price }, process.env, pilotOptions());
    if (!limits.allowed) { res.status(403).json(limits); return; }
    res.json({ ok: true });
  } catch { res.status(503).json({ code: "SPOT_PREFLIGHT_UNAVAILABLE", error: "Spot preflight could not be verified." }); }
});

router.post("/orders/precheck", async (req, res) => {
  try {
    const { side, type, amount, price, currentPrice } = req.body;
    // Normalize symbol format: accept both "BSV-USDT" (URL style) and "BSV/USDT" (DB style)
    const symbol: string = (req.body.symbol ?? "").replace(/-/g, "/");

    if (!symbol || !side || !amount) {
      res.status(400).json({ ok: false, errors: [{ code: "AMOUNT_TOO_SMALL", detail: "Missing fields" }], warnings: [] });
      return;
    }

    const errors:   { code: string; detail?: string }[] = [];
    const warnings: { code: string; message: string  }[] = [];

    const qty = parseFloat(amount);

    // Pair enabled check (look up market) — must happen BEFORE px calculation
    // so we can use the DB market price as fallback for market orders.
    const [mkt] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, symbol));
    if (!mkt) {
      errors.push({ code: "PAIR_DISABLED", detail: `Market ${symbol} not found` });
      res.json({ ok: false, errors, warnings });
      return;
    }

    const marketPrice = parseFloat(mkt.lastPrice);
    // For market orders without a price, use the stored market-data reference
    // only to validate the minimum order value. It is not an execution quote.
    const px  = price ? parseFloat(price) : (currentPrice ?? marketPrice ?? 0);
    const orderValue  = px * qty;

    // Min order size
    if (orderValue < 0.5) errors.push({ code: "AMOUNT_TOO_SMALL", detail: "Min order $0.50" });

    // Price required for limit/stop
    if ((type === "limit" || type === "stop") && (!px || px <= 0)) {
      errors.push({ code: "PRICE_REQUIRED" });
    }

    // Liquidity check — no open orders on the counter side? warn.
    // Uses LIMIT 1 so we only need to know existence, not count the entire book.
    const counterSide = side === "buy" ? "sell" : "buy";
    const counterOrders = await db.select({ id: ordersTable.id }).from(ordersTable).where(
      and(eq(ordersTable.symbol, symbol), eq(ordersTable.side, counterSide), eq(ordersTable.status, "open"),
        sql`${ordersTable.expiry} > ${String(Math.floor(Date.now() / 1000))}`)
    ).limit(1);
    if (counterOrders.length === 0) {
      warnings.push({ code: "LOW_LIQUIDITY", message: "No counter-orders visible — your order may wait for a match." });
    }

    res.json({
      ok:            errors.length === 0,
      errors,
      warnings,
      marketPrice,
    });
  } catch (err) {
    req.log.error({ err }, "Precheck error");
    res.status(500).json({ ok: false, errors: [{ code: "SERVER_ERROR", detail: "Precheck failed — try again" }], warnings: [] });
  }
});

// ── POST /metrics/trades ──────────────────────────────────────────────────────
// Receives latency + outcome telemetry from the frontend (via sendBeacon).
router.post("/metrics/trades", (req, res) => {
  try {
    const body = req.body;
    if (body?.symbol) recordTradeMetric(body);
    res.status(204).end();
  } catch {
    res.status(204).end();
  }
});

// ── GET /metrics/trades ───────────────────────────────────────────────────────
// Returns aggregate latency + failure metrics for each pair/network/wallet.
router.get("/metrics/trades", (_req, res) => {
  res.json({ metrics: getMetricsSummary() });
});

router.get("/settlements", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);

    const settled = await db.select().from(ordersTable)
      .where(and(eq(ordersTable.status, "filled"), isNotNull(ordersTable.txid)));

    const real = settled
      .filter(o => o.txid && o.txid.length > 0)
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, limit)
      .map(o => ({
        id:          o.id,
        txid:        o.txid!,
        explorerUrl: settlementExplorerUrl(o.txid, null),
        symbol:      o.symbol,
        side:        o.side,
        price:       parseFloat(o.price ?? "0"),
        quantity:    parseFloat(o.quantity),
        total:       parseFloat(o.total ?? "0"),
        fee:         parseFloat(o.fee),
        feeAsset:    o.feeAsset,
        networkType: o.networkType,
        matchedOrderId: o.matchedOrderId,
        timestamp:   o.updatedAt.toISOString(),
        chain:       "BSV",
        status:      "confirmed" as const,
        confirmations: 6,
        requiredConfirmations: 3,
      }));

    res.json({ settlements: real, total: real.length });
  } catch (err) {
    req.log.error({ err }, "Failed to get settlements");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /settlements/htlc-status ─────────────────────────────────────────────
// Query the on-chain status of an HTLC P2SH output.
// Used by the Settlement Explorer UI to show LOCKED / CLAIMED / REFUNDED / EXPIRED.
router.get("/settlements/htlc-status", async (req, res) => {
  const { htlcAddress, locktimeBlocks } = req.query as { htlcAddress?: string; locktimeBlocks?: string };

  if (!htlcAddress || typeof htlcAddress !== "string") {
    res.status(400).json({ error: "htlcAddress query param required" });
    return;
  }

  // Strict allow-list validation for BSV P2SH addresses:
  // - mainnet starts with "3", testnet starts with "2"
  // - Base58 charset only (no 0, O, I, l)
  // - Typical P2SH length range
  const p2shAddressPattern = /^[23][1-9A-HJ-NP-Za-km-z]{24,50}$/;
  if (!p2shAddressPattern.test(htlcAddress)) {
    res.status(400).json({ error: "Invalid htlcAddress format" });
    return;
  }

  const locktime = parseInt(locktimeBlocks ?? "0") || 0;
  if (locktime < 1) {
    res.status(400).json({ error: "locktimeBlocks query param required (positive integer)" });
    return;
  }

  try {
    const result = await queryHtlcStatus(htlcAddress, locktime);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Failed to query HTLC status");
    res.status(500).json({ error: "Failed to query HTLC status" });
  }
});

export default router;
