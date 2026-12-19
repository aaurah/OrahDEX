export const TREASURY_CHAIN_ID = 56;
export const TREASURY_FEE_ASSET = "BNB";
export const SWEEPABLE_FEE_SOURCES = [
  "orderbook",
  "swap",
  "p2p",
  "lp_spread",
  "withdrawal",
  "buy",
  "copy_trade",
] as const;

const UNIT = 10n ** 18n;

export interface TreasuryFeeRow {
  id: string;
  amount: string;
  asset: string;
  source: string;
  sweptTx?: string | null;
  sweepClaimId?: string | null;
}

export type TreasurySweepStatus =
  | "preparing"
  | "ready"
  | "broadcasting"
  | "pending"
  | "blocked"
  | "confirmed"
  | "reverted"
  | "aborted";

export interface TreasurySweepAttempt {
  id: string;
  status: TreasurySweepStatus;
  chainId: number;
  payoutAddress: string;
  hotWalletAddress: string;
  amountWei: string;
  gasLimit: string;
  gasPriceWei: string;
  nonce?: string | null;
  rawTransaction?: string | null;
  txHash?: string | null;
  feeRowCount: number;
  leaseUntil: string | number | Date;
}

export interface TreasurySweepStore {
  listEligibleFees(): Promise<TreasuryFeeRow[]>;
  getActiveAttempt(): Promise<TreasurySweepAttempt | null>;
  claimFeesAndCreateAttempt(input: {
    id: string;
    chainId: number;
    payoutAddress: string;
    hotWalletAddress: string;
    maxAmountWei: string;
    gasLimit: string;
    gasPriceWei: string;
    leaseUntil: string;
  }): Promise<
    | { kind: "created"; attempt: TreasurySweepAttempt }
    | { kind: "active"; attempt: TreasurySweepAttempt }
    | { kind: "empty"; feeLiabilityWei: string; reason: string }
  >;
  persistSignedTransaction(input: {
    id: string;
    nonce: string;
    rawTransaction: string;
    txHash: string;
  }): Promise<boolean>;
  markBroadcasting(id: string): Promise<boolean>;
  markPending(id: string, reason?: string): Promise<void>;
  markBlocked(id: string, reason: string): Promise<void>;
  markConfirmed(id: string, txHash: string): Promise<void>;
  markReverted(id: string, txHash: string): Promise<void>;
  abortPreparing(id: string, requireExpiredLease: boolean): Promise<boolean>;
  abortReadyBeforeBroadcast(id: string): Promise<boolean>;
}

export interface TreasuryHotWallet {
  address: string;
  privateKey?: string;
}

export interface TreasuryReceipt {
  status: "success" | "reverted" | string;
  blockNumber: bigint;
}

export interface TreasuryChainClient {
  getChainId(): Promise<number>;
  getBalance(address: string): Promise<bigint>;
  estimateGas(params: { account: string; to: string; value: bigint }): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
  getPendingNonce(address: string): Promise<bigint>;
  signTransaction(params: {
    chainId: number;
    nonce: bigint;
    gas: bigint;
    gasPrice: bigint;
    to: string;
    value: bigint;
  }): Promise<string>;
  hashTransaction(rawTransaction: string): string;
  sendRawTransaction(rawTransaction: string): Promise<string>;
  getTransactionReceipt(hash: string): Promise<TreasuryReceipt | null>;
  getTransaction(hash: string): Promise<{ hash: string } | null>;
  getBlockNumber(): Promise<bigint>;
}

export interface TreasurySweepRuntime {
  store: TreasurySweepStore;
  payoutAddress: string;
  gasReserveWei: bigint;
  requiredConfirmations: bigint;
  leaseDurationMs: number;
  now(): number;
  createAttemptId(): string;
  getExistingWallet(): Promise<TreasuryHotWallet | null>;
  getOrCreateWallet(): Promise<TreasuryHotWallet>;
  createChainClient(walletAddress: string, privateKey?: string): TreasuryChainClient;
}

export function parseBnbWei(value: string): bigint {
  const normalized = value.trim();
  if (!/^\d+(?:\.\d*)?$/.test(normalized)) {
    throw new Error("Treasury fee amount is not a valid non-negative decimal.");
  }
  const [whole, fraction = ""] = normalized.split(".");
  if (fraction.length > 18 && /[1-9]/.test(fraction.slice(18))) {
    throw new Error("Treasury fee amount exceeds BNB precision.");
  }
  const fractionalWei = fraction.slice(0, 18).padEnd(18, "0");
  return BigInt(whole!) * UNIT + BigInt(fractionalWei || "0");
}

export function formatBnbWei(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / UNIT;
  const fraction = (absolute % UNIT).toString().padStart(18, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}${fraction ? `.${fraction}` : ""}`;
}

export function resolveTreasurySweepMode(dryRunRequested: boolean, executeRequested: boolean) {
  if (dryRunRequested && executeRequested) return "invalid" as const;
  return executeRequested ? "execute" as const : "dry-run" as const;
}

export function calculateTreasurySweepPlan(
  rows: TreasuryFeeRow[],
  balanceWei: bigint,
  gasLimit: bigint,
  gasPriceWei: bigint,
  reserveWei: bigint,
) {
  const allowedSources = new Set<string>(SWEEPABLE_FEE_SOURCES);
  const eligibleRows = rows.filter((row) =>
    row.asset.trim().toUpperCase() === TREASURY_FEE_ASSET &&
    allowedSources.has(row.source) &&
    !row.sweptTx &&
    !row.sweepClaimId
  );
  const feeLiabilityWei = eligibleRows.reduce(
    (total, row) => total + parseBnbWei(row.amount),
    0n,
  );
  const gasCostWei = gasLimit * gasPriceWei;
  const maxSendWei = balanceWei > reserveWei + gasCostWei
    ? balanceWei - reserveWei - gasCostWei
    : 0n;

  let remaining = maxSendWei;
  const selectedRows: TreasuryFeeRow[] = [];
  let proposedAmountWei = 0n;
  for (const row of eligibleRows) {
    const amountWei = parseBnbWei(row.amount);
    if (amountWei <= 0n || amountWei > remaining) continue;
    selectedRows.push(row);
    proposedAmountWei += amountWei;
    remaining -= amountWei;
  }

  let reason: string | null = null;
  if (eligibleRows.length === 0) reason = "no unswept BNB fee liability";
  else if (maxSendWei === 0n) reason = "balance cannot cover gas and the protected reserve";
  else if (selectedRows.length === 0) reason = "available balance cannot cover a whole eligible fee row";

  return {
    eligibleRows,
    selectedRows,
    feeLiabilityWei,
    gasCostWei,
    maxSendWei,
    proposedAmountWei,
    reason,
  };
}

function attemptResult(attempt: TreasurySweepAttempt, action = "pending", reason?: string) {
  return {
    configured: true,
    action,
    attemptId: attempt.id,
    status: attempt.status,
    chainId: attempt.chainId,
    payout: attempt.payoutAddress,
    amountBnb: formatBnbWei(BigInt(attempt.amountWei)),
    feeRows: attempt.feeRowCount,
    txHash: attempt.txHash ?? null,
    ...(reason ? { reason } : {}),
    dryRun: false,
  };
}

function isNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found|unknown transaction|transactionreceiptnotfound|transactionnotfound/i.test(message);
}

function leaseExpired(attempt: TreasurySweepAttempt, now: number): boolean {
  const leaseTime = attempt.leaseUntil instanceof Date
    ? attempt.leaseUntil.getTime()
    : typeof attempt.leaseUntil === "number"
      ? attempt.leaseUntil
      : Date.parse(attempt.leaseUntil);
  return Number.isFinite(leaseTime) && leaseTime <= now;
}

async function reconcileAttempt(
  attempt: TreasurySweepAttempt,
  runtime: TreasurySweepRuntime,
) {
  const { store, now } = runtime;
  if (attempt.status === "preparing") {
    if (!leaseExpired(attempt, now())) return attemptResult(attempt, "pending", "sweep preparation is still active");
    const aborted = await store.abortPreparing(attempt.id, true);
    if (aborted) {
      return attemptResult({ ...attempt, status: "aborted" }, "aborted", "expired preparation had no signed transaction");
    }
    const current = await store.getActiveAttempt();
    return current
      ? attemptResult(current, "pending", "another process is resolving the preparation")
      : attemptResult({ ...attempt, status: "aborted" }, "aborted", "preparation was already released");
  }

  if (attempt.status === "ready" && !leaseExpired(attempt, now())) {
    return attemptResult(attempt, "pending", "signed transaction is waiting for its preparation lease");
  }
  if (!attempt.txHash || !attempt.rawTransaction || !attempt.nonce) {
    await store.markBlocked(attempt.id, "signed transaction details are incomplete");
    return attemptResult({ ...attempt, status: "blocked" }, "needs_reconciliation", "signed transaction details are incomplete");
  }

  const client = runtime.createChainClient(attempt.hotWalletAddress);
  let liveChainId: number;
  try {
    liveChainId = await client.getChainId();
  } catch {
    await store.markPending(attempt.id, "chain identity lookup failed");
    return attemptResult(attempt, "pending", "chain identity could not be verified");
  }
  if (liveChainId !== attempt.chainId) {
    await store.markBlocked(attempt.id, "RPC chain identity did not match the signed transaction");
    return attemptResult({ ...attempt, status: "blocked" }, "needs_reconciliation", "RPC chain identity mismatch");
  }

  let receipt: TreasuryReceipt | null;
  try {
    receipt = await client.getTransactionReceipt(attempt.txHash);
  } catch (error) {
    if (!isNotFoundError(error)) {
      await store.markPending(attempt.id, "receipt lookup failed");
      return attemptResult(attempt, "pending", "transaction receipt lookup failed");
    }
    receipt = null;
  }

  if (receipt) {
    let latestBlock: bigint;
    try {
      latestBlock = await client.getBlockNumber();
    } catch {
      await store.markPending(attempt.id, "confirmation lookup failed");
      return attemptResult(attempt, "pending", "transaction confirmation count is unavailable");
    }
    const confirmations = latestBlock >= receipt.blockNumber
      ? latestBlock - receipt.blockNumber + 1n
      : 0n;
    if (confirmations < runtime.requiredConfirmations) {
      await store.markPending(attempt.id, "waiting for required chain confirmations");
      return attemptResult(attempt, "pending", `waiting for ${runtime.requiredConfirmations} confirmations`);
    }
    if (receipt.status === "success") {
      await store.markConfirmed(attempt.id, attempt.txHash);
      return attemptResult({ ...attempt, status: "confirmed" }, "confirmed");
    }
    if (receipt.status === "reverted") {
      await store.markReverted(attempt.id, attempt.txHash);
      return attemptResult({ ...attempt, status: "reverted" }, "reverted", "transaction reverted; fee claims were released");
    }
    await store.markBlocked(attempt.id, "receipt had an unrecognized transaction status");
    return attemptResult({ ...attempt, status: "blocked" }, "needs_reconciliation", "receipt status is unrecognized");
  }

  try {
    const transaction = await client.getTransaction(attempt.txHash);
    if (transaction) {
      await store.markPending(attempt.id, "transaction is visible but not confirmed");
      return attemptResult(attempt, "pending", "transaction is awaiting confirmation");
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      await store.markPending(attempt.id, "transaction lookup failed");
      return attemptResult(attempt, "pending", "transaction status could not be verified");
    }
  }

  let pendingNonce: bigint;
  let balanceWei: bigint;
  try {
    [pendingNonce, balanceWei] = await Promise.all([
      client.getPendingNonce(attempt.hotWalletAddress),
      client.getBalance(attempt.hotWalletAddress),
    ]);
  } catch {
    await store.markPending(attempt.id, "recovery preflight failed");
    return attemptResult(attempt, "pending", "recovery preflight could not be verified");
  }

  const nonce = BigInt(attempt.nonce);
  if (pendingNonce > nonce) {
    await store.markBlocked(attempt.id, "wallet nonce advanced without a visible receipt for this hash");
    return attemptResult({ ...attempt, status: "blocked" }, "needs_reconciliation", "wallet nonce was consumed by an unresolved transaction");
  }
  if (pendingNonce < nonce) {
    await store.markPending(attempt.id, "waiting for an earlier wallet nonce");
    return attemptResult(attempt, "pending", "an earlier wallet transaction is still pending");
  }
  const requiredBalance =
    BigInt(attempt.amountWei) +
    BigInt(attempt.gasLimit) * BigInt(attempt.gasPriceWei) +
    runtime.gasReserveWei;
  if (balanceWei < requiredBalance) {
    await store.markBlocked(attempt.id, "wallet balance fell below the signed transfer plus gas reserve");
    return attemptResult({ ...attempt, status: "blocked" }, "needs_reconciliation", "wallet balance no longer covers the signed transfer and reserve");
  }

  if (attempt.status === "ready") {
    const transitioned = await store.markBroadcasting(attempt.id);
    if (!transitioned) {
      return attemptResult(attempt, "pending", "another process owns the broadcast transition");
    }
  }
  try {
    const submittedHash = await client.sendRawTransaction(attempt.rawTransaction);
    if (submittedHash.toLowerCase() !== attempt.txHash.toLowerCase()) {
      await store.markBlocked(attempt.id, "RPC returned a hash different from the signed transaction");
      return attemptResult({ ...attempt, status: "blocked" }, "needs_reconciliation", "RPC returned a different transaction hash");
    }
  } catch {
    // A send timeout is ambiguous. Keep the claim and retry only this same signed
    // transaction on a later reconciliation; never create a replacement payout.
    await store.markPending(attempt.id, "broadcast result is uncertain");
    return attemptResult({ ...attempt, status: "pending" }, "pending", "broadcast outcome is uncertain; the same transaction will be reconciled");
  }
  await store.markPending(attempt.id, "broadcast accepted; awaiting confirmations");
  return attemptResult({ ...attempt, status: "pending" }, "pending", "broadcast accepted; awaiting confirmations");
}

export async function runTreasurySweep(
  dryRun: boolean,
  runtime: TreasurySweepRuntime,
) {
  const activeAttempt = await runtime.store.getActiveAttempt();
  if (activeAttempt) {
    if (dryRun) {
      const rows = await runtime.store.listEligibleFees();
      const plan = calculateTreasurySweepPlan(rows, 0n, 0n, 0n, 0n);
      return {
        ...attemptResult(activeAttempt, "pending", "an earlier sweep must be reconciled first"),
        feeLiabilityBnb: formatBnbWei(plan.feeLiabilityWei),
        eligibleFeeRows: plan.eligibleRows.length,
        proposedAmountBnb: "0",
        proposedFeeRows: 0,
        dryRun: true,
      };
    }
    return reconcileAttempt(activeAttempt, runtime);
  }

  const dryRunRows = dryRun ? await runtime.store.listEligibleFees() : null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(runtime.payoutAddress)) {
    const plan = calculateTreasurySweepPlan(dryRunRows ?? [], 0n, 0n, 0n, 0n);
    return {
      configured: false,
      action: "skipped",
      reason: "treasury payout address is not configured",
      feeLiabilityBnb: formatBnbWei(plan.feeLiabilityWei),
      eligibleFeeRows: plan.eligibleRows.length,
      proposedAmountBnb: "0",
      dryRun,
    };
  }
  if (runtime.payoutAddress.toLowerCase() === `0x${"0".repeat(40)}`) {
    const plan = calculateTreasurySweepPlan(dryRunRows ?? [], 0n, 0n, 0n, 0n);
    return {
      configured: false,
      action: "skipped",
      reason: "treasury payout address cannot be the zero address",
      feeLiabilityBnb: formatBnbWei(plan.feeLiabilityWei),
      eligibleFeeRows: plan.eligibleRows.length,
      proposedAmountBnb: "0",
      dryRun,
    };
  }

  const wallet = dryRun
    ? await runtime.getExistingWallet()
    : await runtime.getOrCreateWallet();
  if (!wallet) {
    const plan = calculateTreasurySweepPlan(dryRunRows ?? [], 0n, 0n, 0n, 0n);
    return {
      configured: true,
      action: "skipped",
      reason: "no existing hot wallet is configured; dry-run did not create one",
      feeLiabilityBnb: formatBnbWei(plan.feeLiabilityWei),
      eligibleFeeRows: plan.eligibleRows.length,
      proposedAmountBnb: "0",
      dryRun: true,
    };
  }

  const client = runtime.createChainClient(wallet.address, dryRun ? undefined : wallet.privateKey);
  if (wallet.address.toLowerCase() === runtime.payoutAddress.toLowerCase()) {
    return { configured: true, action: "blocked", reason: "treasury payout address matches the hot wallet", payout: runtime.payoutAddress, dryRun };
  }
  const liveChainId = await client.getChainId();
  if (liveChainId !== TREASURY_CHAIN_ID) {
    return {
      configured: true,
      action: "blocked",
      reason: `RPC returned chain ${liveChainId}; expected ${TREASURY_CHAIN_ID}`,
      chainId: liveChainId,
      payout: runtime.payoutAddress,
      dryRun,
    };
  }

  const [balanceWei, gasLimit, gasPriceWei, rows] = await Promise.all([
    client.getBalance(wallet.address),
    client.estimateGas({ account: wallet.address, to: runtime.payoutAddress, value: 0n }),
    client.getGasPrice(),
    dryRunRows ?? runtime.store.listEligibleFees(),
  ]);
  if (gasLimit <= 0n || gasPriceWei <= 0n) {
    return {
      configured: true,
      action: "blocked",
      reason: "RPC returned an invalid gas estimate or price",
      chainId: TREASURY_CHAIN_ID,
      payout: runtime.payoutAddress,
      dryRun,
    };
  }
  const plan = calculateTreasurySweepPlan(
    rows,
    balanceWei,
    gasLimit,
    gasPriceWei,
    runtime.gasReserveWei,
  );

  const summary = {
    configured: true,
    chainId: TREASURY_CHAIN_ID,
    asset: TREASURY_FEE_ASSET,
    payout: runtime.payoutAddress,
    feeLiabilityBnb: formatBnbWei(plan.feeLiabilityWei),
    eligibleFeeRows: plan.eligibleRows.length,
    proposedAmountBnb: formatBnbWei(plan.proposedAmountWei),
    proposedFeeRows: plan.selectedRows.length,
    hotBalanceBnb: formatBnbWei(balanceWei),
    protectedGasReserveBnb: formatBnbWei(runtime.gasReserveWei),
    estimatedGasWei: (gasLimit * gasPriceWei).toString(),
    dryRun,
  };
  if (dryRun) {
    return {
      ...summary,
      action: "dry-run only",
      reason: plan.reason ?? undefined,
    };
  }
  if (plan.reason || plan.proposedAmountWei <= 0n) {
    return { ...summary, action: "skipped", reason: plan.reason ?? "no eligible fee amount" };
  }
  if (!wallet.privateKey) {
    return { ...summary, action: "blocked", reason: "hot wallet signing key is unavailable", dryRun: false };
  }

  const attemptId = runtime.createAttemptId();
  const claimResult = await runtime.store.claimFeesAndCreateAttempt({
    id: attemptId,
    chainId: TREASURY_CHAIN_ID,
    payoutAddress: runtime.payoutAddress,
    hotWalletAddress: wallet.address,
    maxAmountWei: plan.maxSendWei.toString(),
    gasLimit: gasLimit.toString(),
    gasPriceWei: gasPriceWei.toString(),
    leaseUntil: new Date(runtime.now() + runtime.leaseDurationMs).toISOString(),
  });
  if (claimResult.kind === "active") {
    return attemptResult(claimResult.attempt, "pending", "another sweep already owns the eligible fees");
  }
  if (claimResult.kind === "empty") {
    return {
      ...summary,
      feeLiabilityBnb: formatBnbWei(BigInt(claimResult.feeLiabilityWei)),
      action: "skipped",
      reason: claimResult.reason,
    };
  }

  const attempt = claimResult.attempt;
  try {
    const nonce = await client.getPendingNonce(wallet.address);
    const rawTransaction = await client.signTransaction({
      chainId: TREASURY_CHAIN_ID,
      nonce,
      gas: BigInt(attempt.gasLimit),
      gasPrice: BigInt(attempt.gasPriceWei),
      to: attempt.payoutAddress,
      value: BigInt(attempt.amountWei),
    });
    const txHash = client.hashTransaction(rawTransaction);
    const stored = await runtime.store.persistSignedTransaction({
      id: attempt.id,
      nonce: nonce.toString(),
      rawTransaction,
      txHash,
    });
    if (!stored) {
      return attemptResult(attempt, "pending", "signed transaction could not be durably recorded; nothing was broadcast");
    }

    const latestBalance = await client.getBalance(wallet.address);
    const requiredBalance =
      BigInt(attempt.amountWei) +
      BigInt(attempt.gasLimit) * BigInt(attempt.gasPriceWei) +
      runtime.gasReserveWei;
    if (latestBalance < requiredBalance) {
      const aborted = await runtime.store.abortReadyBeforeBroadcast(attempt.id);
      if (aborted) {
        return attemptResult({ ...attempt, status: "aborted" }, "aborted", "balance changed before broadcast; no transfer was sent");
      }
      return attemptResult({ ...attempt, status: "pending" }, "pending", "balance changed while another process may be reconciling the signed transaction");
    }

    const transitioned = await runtime.store.markBroadcasting(attempt.id);
    if (!transitioned) {
      return attemptResult({ ...attempt, status: "pending" }, "pending", "broadcast ownership changed; reconcile the stored transaction");
    }
    const signedAttempt: TreasurySweepAttempt = {
      ...attempt,
      status: "broadcasting",
      nonce: nonce.toString(),
      rawTransaction,
      txHash,
    };
    return reconcileAttempt(signedAttempt, runtime);
  } catch (error) {
    await runtime.store.abortPreparing(attempt.id, false);
    throw error;
  }
}
