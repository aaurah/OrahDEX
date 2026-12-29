/**
 * evmDepositWatcher.ts — OrahDEX
 *
 * Polls each configured EVM chain for native-token deposits to per-user custodial
 * deposit addresses (rows in `evm_deposit_addresses`).
 *
 * Strategy: instead of scanning blocks (expensive and bursty), read the
 * confirmed native balance of each uniquely assigned deposit address and
 * credit only deltas beyond its stored sweep baseline and verified transaction
 * credits. An address with no seeded baseline and a balance above its verified
 * transaction total is REFUSED with a distinct unseeded-baseline error (never
 * silently baselined, which would under-credit a real first deposit, and
 * never credited, which could double-credit history). The operator seeds an
 * explicit baseline row `sweep-seeded:{chainId}:{address}:{asset}` in
 * evm_deposits_verified (see scripts/seed-evm-deposit-baseline.mjs) after
 * reconciling history, before the watcher is ever enabled.
 *
 * Sweep-to-hot-wallet is intentionally NOT performed here — funds remain at the
 * per-user deposit address until an operator chooses to sweep. The user's
 * internal exchange balance is credited regardless, so trades and withdrawals
 * can be queued; the operator funds the hot wallet separately for payouts.
 *
 * ERC-20 token deposits are NOT covered by this watcher — only native gas
 * tokens (ETH on Base/Eth/Arb/Op, BNB, MATIC, …). ERC-20 deposits still need
 * the manual `POST /deposit/verify` flow.
 */

import { createPublicClient, http, type Address } from "viem";
import { creditBalanceCanonical } from "./canonicalCredit.js";
import { pool } from "@workspace/db";
import { assertLedgerIdentityAllowed } from "./reservedLedgerIdentity.mjs";
import { logger } from "./logger.js";
import { guardedInterval } from "./selfHealing.js";
import { verifyDepositKeyMatchesAddress } from "./depositAddresses.js";

const POLL_INTERVAL_MS = 90_000;
const MAX_ADDRESSES_PER_CHAIN_PER_TICK = 25;
/** Required block confirmations before crediting an EVM deposit. */
const CONFIRMATIONS = 6;
const WEI_DECIMALS = 18;
// Keep disabled until an independently approved production reconciliation.
import { EVM_DEPOSIT_WATCHER_ACTIVE } from "./moneyPathState.mjs";
import { spotGateDecision } from "./spotTradingFlags.mjs";
import { depositEnvelopeDecision, depositEventDecision } from "./dwPolicy.mjs";

/** Format a wei bigint as a fixed-point decimal string with 18 places (lossless). */
function weiToDecimalString(wei: bigint): string {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const s = abs.toString().padStart(WEI_DECIMALS + 1, "0");
  const intPart = s.slice(0, s.length - WEI_DECIMALS);
  const fracPart = s.slice(s.length - WEI_DECIMALS);
  return (neg ? "-" : "") + intPart + "." + fracPart;
}

/**
 * Atomic, bigint-precise delta credit for an EVM deposit address.
 * Uses an insert-then-lock pattern to prevent the first-credit race.
 * The dedup row in evm_deposits_verified uses synthetic key
 * `sweep:{chainId}:{address}:{asset}` so it never collides with real txid dedup rows.
 * Returns the credited delta in wei (0n = no-op).
 */
export async function applyEvmDeltaCredit(
  params: {
    chainId:    number;
    userWallet: string;
    address:    string;
    asset:      string;
    balanceWei: bigint;
    depositEvent?: Record<string, unknown> | null;
  },
  database: Pick<typeof pool, "connect"> = pool,
): Promise<bigint> {
  if (!EVM_DEPOSIT_WATCHER_ACTIVE) {
    throw new Error("EVM deposit credit is paused until production deposit reconciliation is approved.");
  }
  // Tranche 3B: even if the watcher constant is ever flipped, ledger
  // crediting additionally requires DEPOSIT_CREDITING_ENABLED=true and
  // no active kill switch.
  const spotGate = spotGateDecision("depositCrediting", process.env);
  if (!spotGate.allowed) {
    throw new Error(`EVM deposit credit refused: ${spotGate.code}.`);
  }
  if (!Number.isSafeInteger(params.chainId) || params.chainId <= 0) {
    throw new Error("EVM deposit credit refused: invalid chain ID.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(params.address)) {
    throw new Error("EVM deposit credit refused: invalid deposit address.");
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(params.userWallet)) {
    throw new Error("EVM deposit credit refused: invalid owner wallet.");
  }
  if (params.balanceWei < 0n) {
    throw new Error("EVM deposit credit refused: negative chain balance.");
  }

  if (!/^[A-Z0-9]{2,12}$/.test(params.asset)) {
    throw new Error("EVM deposit credit refused: invalid asset.");
  }
  const address = params.address.toLowerCase();
  const legacySweepKey = `sweep:${params.chainId}:${address}`;
  const scopedSweepKey = `${legacySweepKey}:${params.asset}`;
  const client = await database.connect();
  try {
    await client.query("BEGIN");

    // Hold a share lock while checking the address mapping. It blocks a
    // concurrent assignment insert until this credit commits, without adding
    // a uniqueness constraint before legacy rows are reconciled.
    await client.query("LOCK TABLE evm_deposit_addresses IN SHARE MODE");
    const { rows: owners } = await client.query<{ user_wallet: string; encrypted_key: string }>(
      `SELECT user_wallet, encrypted_key
       FROM evm_deposit_addresses
       WHERE lower(deposit_address) = lower($1)
       FOR SHARE`,
      [params.address],
    );
    if (
      owners.length !== 1 ||
      owners[0]?.user_wallet?.toLowerCase() !== params.userWallet.toLowerCase()
    ) {
      throw new Error("EVM deposit credit refused: address assignment is missing, duplicated, or belongs to another wallet.");
    }
    // Positive key↔address proof inside the credit function (last line):
    // a planted/legacy-misbound row must not credit a funded third-party
    // address to the row's claimed owner.
    if (!verifyDepositKeyMatchesAddress(owners[0].encrypted_key, params.address)) {
      throw new Error("EVM deposit credit refused: stored key does not control the deposit address.");
    }
    const ownerWallet = owners[0].user_wallet;
    assertLedgerIdentityAllowed(ownerWallet);

    // Transaction-level verification already credits these rows directly.
    // Use their total as a floor so the balance watcher cannot credit those
    // same historical transfers a second time. The floor is keyed by deposit
    // address (re-audit 13 N4): a second address for the same owner must not
    // inherit the first address's verified total and be silently baselined.
    // Legacy rows without deposit_address attribution are ambiguous: they
    // block crediting until the operator seeds/reconciles this address.
    const { rows: verifiedRows } = await client.query<{ amount: string; legacy_amount: string }>(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE lower(deposit_address) = lower($4)), 0)::text AS amount,
         COALESCE(SUM(amount) FILTER (WHERE deposit_address IS NULL), 0)::text AS legacy_amount
       FROM evm_deposits_verified
       WHERE chain_id = $1
         AND lower(user_wallet) = lower($2)
         AND asset = $3
         AND tx_hash NOT LIKE 'sweep:%'
         AND tx_hash NOT LIKE 'sweep-seeded:%'`,
      [params.chainId, ownerWallet, params.asset, params.address],
    );
    const verifiedTransactionsWei = decimalToWei(verifiedRows[0]?.amount ?? "0");
    const legacyUnattributedWei = decimalToWei(verifiedRows[0]?.legacy_amount ?? "0");
    const legacySeededKey = `sweep-seeded:${params.chainId}:${address}`;
    const seededKey = `${legacySeededKey}:${params.asset}`;
    const { rows: existingRows } = await client.query<{
      tx_hash: string; user_wallet: string; asset: string; amount: string; deposit_address: string | null;
    }>(
      `SELECT tx_hash, user_wallet, asset, amount::text, deposit_address
       FROM evm_deposits_verified
       WHERE chain_id = $1 AND tx_hash IN ($2, $3, $4, $5)
       FOR UPDATE`,
      [params.chainId, scopedSweepKey, seededKey, legacySweepKey, legacySeededKey],
    );
    for (const row of existingRows) {
      const scoped = row.tx_hash === scopedSweepKey || row.tx_hash === seededKey;
      if (row.user_wallet.toLowerCase() !== ownerWallet.toLowerCase()
          || !/^[A-Z0-9]{2,12}$/.test(row.asset)
          || (row.deposit_address != null && row.deposit_address.toLowerCase() !== address)
          || (scoped && (row.asset !== params.asset || row.deposit_address == null))) {
        throw new Error("EVM deposit credit refused: baseline record does not match its verified owner, address or asset.");
      }
      if (decimalToWei(row.amount) < 0n) throw new Error("EVM deposit credit refused: negative baseline.");
    }
    // Legacy records belong only to the asset recorded on them. Keep using
    // the legacy sweep key when present to preserve its high-water mark.
    const assetRows = existingRows.filter(row => row.asset === params.asset);
    const seeds = assetRows.filter(row => row.tx_hash === seededKey || row.tx_hash === legacySeededKey);
    const sweeps = assetRows.filter(row => row.tx_hash === scopedSweepKey || row.tx_hash === legacySweepKey);
    if (seeds.length > 1 || sweeps.length > 1) {
      throw new Error("EVM deposit credit refused: conflicting legacy and asset-scoped baselines; reconcile manually.");
    }
    const seededRow = seeds[0];
    const existingSweepRow = sweeps[0];
    const sweepKey = existingSweepRow?.tx_hash ?? scopedSweepKey;
    const seededBaselineWei = seededRow ? decimalToWei(seededRow.amount) : null;
    if (legacyUnattributedWei > 0n && seededBaselineWei === null && !existingSweepRow) {
      throw new Error(
        "EVM deposit credit refused: unattributed legacy verified deposits for this owner; operator must seed/reconcile this address baseline before crediting.",
      );
    }
    if (!existingSweepRow && seededBaselineWei === null
        && params.balanceWei > verifiedTransactionsWei) {
      // Fail closed and explicit: retryable every tick until the operator
      // seeds/reconciles. No baseline row is written, so nothing is
      // silently swallowed.
      throw new Error(
        "EVM deposit credit refused: baseline unseeded for this address; operator must seed/reconcile the baseline before crediting.",
      );
    }
    const initialBaselineWei = maxBigInt(
      seededBaselineWei ?? params.balanceWei,
      verifiedTransactionsWei,
    );

    // A zero-balance first observation is positive proof of an empty
    // address: record an explicit seeded-zero baseline so a later first
    // deposit credits normally instead of hitting the ambiguous-zero refusal.
    if (!existingSweepRow && seededBaselineWei === null
        && params.balanceWei === 0n && verifiedTransactionsWei === 0n) {
      await client.query(
        `INSERT INTO evm_deposits_verified (tx_hash, chain_id, user_wallet, asset, amount, deposit_address)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tx_hash, chain_id) WHERE event_index IS NULL DO NOTHING`,
        [seededKey, params.chainId, ownerWallet, params.asset, weiToDecimalString(0n), params.address.toLowerCase()],
      );
    }
    // The first observation is a baseline, not a credit. The unique-key
    // insert serializes concurrent first scans for the same chain/address/asset.
    const inserted = await client.query(
      `INSERT INTO evm_deposits_verified (tx_hash, chain_id, user_wallet, asset, amount, deposit_address)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tx_hash, chain_id) WHERE event_index IS NULL DO NOTHING
       RETURNING tx_hash`,
      [sweepKey, params.chainId, ownerWallet, params.asset, weiToDecimalString(initialBaselineWei), params.address.toLowerCase()],
    );
    if ((inserted.rows.length > 0 || inserted.rowCount === 1) && seededBaselineWei === null) {
      await client.query("COMMIT");
      return 0n;
    }

    const { rows } = await client.query<{
      user_wallet: string;
      asset: string;
      amount: string;
    }>(
      `SELECT user_wallet, asset, amount::text
       FROM evm_deposits_verified
       WHERE tx_hash = $1 AND chain_id = $2
       FOR UPDATE`,
      [sweepKey, params.chainId],
    );
    const sweep = rows[0];
    if (
      !sweep ||
      sweep.user_wallet.toLowerCase() !== ownerWallet.toLowerCase() ||
      sweep.asset !== params.asset
    ) {
      throw new Error("EVM deposit credit refused: sweep record does not match its verified owner or asset.");
    }

    const previousSweepWei = decimalToWei(sweep.amount);
    const previouslyCreditedWei = maxBigInt(
      maxBigInt(previousSweepWei, seededBaselineWei ?? 0n),
      verifiedTransactionsWei,
    );
    const nextBaselineWei = maxBigInt(params.balanceWei, previouslyCreditedWei);
    const deltaWei = params.balanceWei - previouslyCreditedWei;

    // Old zero-valued sweep rows are ambiguous (seeded-zero vs legacy
    // placeholder). Without an explicit seeded row, refuse rather than
    // silently re-baselining over a possible first deposit.
    if (
      previousSweepWei === 0n && verifiedTransactionsWei === 0n
      && seededBaselineWei === null && params.balanceWei > 0n
    ) {
      throw new Error(
        "EVM deposit credit refused: baseline unseeded for this address (ambiguous zero sweep row); operator must seed/reconcile the baseline before crediting.",
      );
    }
    if (deltaWei <= 0n) {
      await client.query(
        `UPDATE evm_deposits_verified
         SET amount = $3, verified_at = now()
         WHERE tx_hash = $1 AND chain_id = $2`,
        [sweepKey, params.chainId, weiToDecimalString(nextBaselineWei)],
      );
      await client.query("COMMIT");
      return 0n;
    }

    // DW-07/DW-08/DW-11: verified event + fresh halt + envelope, in-tx,
    // immediately before baseline update and ledger mutation.
    const deltaText = weiToDecimalString(deltaWei);
    const eventDecision = depositEventDecision({
      event: params.depositEvent, ownerWallet, asset: params.asset, amount: deltaText,
      depositAddress: params.address, minConfirmations: CONFIRMATIONS });
    if (!eventDecision.allowed) throw new Error(`EVM deposit credit refused: ${eventDecision.code}.`);
    const freshGate = spotGateDecision("depositCrediting", process.env);
    if (!freshGate.allowed) throw new Error(`EVM deposit credit refused: ${freshGate.code}.`);
    const envelope = depositEnvelopeDecision({ walletAddress: ownerWallet, amount: deltaText }, process.env);
    if (!envelope.allowed) throw new Error(`EVM deposit credit refused: ${envelope.code}.`);
    // DW-R07: consume the event identity in the SAME transaction as the
    // credit; the journal PK makes replay/double-credit impossible.
    const ev: any = params.depositEvent;
    const consumed = await client.query(
      `INSERT INTO deposit_events_consumed
         (event_key, network, tx_id, output_id, owner_wallet, asset, amount, deposit_address, confirmations)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (event_key) DO NOTHING
       RETURNING event_key`,
      [eventDecision.eventKey, String(ev.network ?? ev.chainId), String(ev.txId),
       String(ev.outputId ?? ev.txId), ownerWallet, params.asset, deltaText,
       params.address.toLowerCase(), ev.confirmations],
    );
    if (consumed.rows.length !== 1) {
      throw new Error("EVM deposit credit refused: deposit event already consumed.");
    }
    await client.query(
      `UPDATE evm_deposits_verified
         SET amount = $3, verified_at = now()
       WHERE tx_hash = $1 AND chain_id = $2`,
      [sweepKey, params.chainId, weiToDecimalString(params.balanceWei)],
    );
    await creditBalanceCanonical(client, ownerWallet, params.asset, deltaText);
    await client.query("COMMIT");
    return deltaWei;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function decimalToWei(value: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{0,18}))?$/.exec(String(value).trim());
  if (!match) throw new Error("EVM deposit credit refused: invalid stored decimal amount.");
  const [, sign, whole, fraction = ""] = match;
  const wei = BigInt(whole) * 10n ** BigInt(WEI_DECIMALS)
    + BigInt((fraction + "0".repeat(WEI_DECIMALS)).slice(0, WEI_DECIMALS) || "0");
  return sign === "-" ? -wei : wei;
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

interface WatchChain {
  id:     number;
  key:    string;
  rpcUrl: string;
  asset:  string;
}

const WATCH_CHAINS: WatchChain[] = [
  { id: 8453,  key: "BASE",   rpcUrl: process.env.BASE_RPC_URL    ?? "https://base.publicnode.com",            asset: "ETH"   },
  { id: 1,     key: "ETH",    rpcUrl: process.env.ETH_RPC_URL     ?? "https://ethereum.publicnode.com",        asset: "ETH"   },
  { id: 42161, key: "ARB",    rpcUrl: process.env.ARB_RPC_URL     ?? "https://arbitrum-one.publicnode.com",    asset: "ETH"   },
  { id: 10,    key: "OP",     rpcUrl: process.env.OP_RPC_URL      ?? "https://optimism.publicnode.com",        asset: "ETH"   },
  { id: 56,    key: "BNB",    rpcUrl: process.env.BSC_RPC_URL     ?? "https://bsc.publicnode.com",             asset: "BNB"   },
  { id: 137,   key: "MATIC",  rpcUrl: process.env.POLYGON_RPC_URL ?? "https://polygon.publicnode.com",         asset: "MATIC" },
];

const _clients = new Map<number, ReturnType<typeof createPublicClient>>();
function clientFor(chain: WatchChain) {
  let c = _clients.get(chain.id);
  if (!c) {
    c = createPublicClient({ transport: http(chain.rpcUrl) });
    _clients.set(chain.id, c);
  }
  return c;
}

const _cursors = new Map<number, number>();
// _busy lock managed by guardedInterval (selfHealing.ts)

async function tableExists(
  name: string,
  database: Pick<typeof pool, "query"> = pool,
): Promise<boolean> {
  const { rows } = await database.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = $1) AS exists`,
    [name],
  );
  return rows[0]?.exists === true;
}

interface WatcherDependencies {
  db?: Pick<typeof pool, "query" | "connect">;
  chains?: WatchChain[];
  clientFor?: (chain: WatchChain) => {
    getChainId(): Promise<number>;
    getBlockNumber(): Promise<bigint>;
    getBalance(args: { address: Address; blockNumber: bigint }): Promise<bigint>;
  };
  applyDeltaCredit?: typeof applyEvmDeltaCredit;
}

async function scanChain(
  chain: WatchChain,
  dependencies: WatcherDependencies,
): Promise<{ scanned: number; credited: number; creditedWei: bigint }> {
  const cursor = _cursors.get(chain.id) ?? 0;
  const database = dependencies.db ?? pool;

  const { rows: targets } = await database.query<{
    user_wallet: string;
    deposit_address: string;
    address_assignment_count: number | string;
  }>(
    `SELECT user_wallet, deposit_address,
            COUNT(*) OVER (PARTITION BY lower(deposit_address)) AS address_assignment_count
     FROM evm_deposit_addresses
     ORDER BY created_at NULLS LAST
     LIMIT $1 OFFSET $2`,
    [MAX_ADDRESSES_PER_CHAIN_PER_TICK, cursor],
  );

  if (targets.length === 0) {
    _cursors.set(chain.id, 0);
    return { scanned: 0, credited: 0, creditedWei: 0n };
  }
  _cursors.set(chain.id, cursor + targets.length);

  const getClient = dependencies.clientFor ?? clientFor;
  const creditDeposit = dependencies.applyDeltaCredit ?? applyEvmDeltaCredit;
  const client = getClient(chain);

  // Read current head once so we can ask for balance at (head - CONFIRMATIONS).
  // This requires the deposit funds to be at least N blocks deep before being
  // credited, giving simple finality protection vs. shallow reorgs.
  let confirmedBlock: bigint | undefined;
  try {
    const actualChainId = await client.getChainId();
    if (actualChainId !== chain.id) {
      logger.error(
        { chain: chain.key, expectedChainId: chain.id, actualChainId },
        "EVM watcher: RPC chain ID mismatch; skipping chain",
      );
      return { scanned: 0, credited: 0, creditedWei: 0n };
    }
    const head = await client.getBlockNumber();
    confirmedBlock = head > BigInt(CONFIRMATIONS) ? head - BigInt(CONFIRMATIONS) : 0n;
  } catch (err) {
    logger.debug({ err, chain: chain.key }, "EVM watcher: chain identity or block lookup failed; skipping chain this tick");
    return { scanned: 0, credited: 0, creditedWei: 0n };
  }

  let scanned = 0, credited = 0, creditedWei = 0n;

  for (const t of targets) {
    if (Number(t.address_assignment_count) !== 1) {
      logger.error(
        { user: t.user_wallet, address: t.deposit_address, assignments: t.address_assignment_count },
        "EVM watcher: ambiguous deposit address assignment; skipping address",
      );
      continue;
    }
    if (
      !/^0x[0-9a-fA-F]{40}$/.test(t.deposit_address) ||
      !/^0x[0-9a-fA-F]{40}$/.test(t.user_wallet)
    ) {
      logger.error(
        { user: t.user_wallet, address: t.deposit_address },
        "EVM watcher: invalid wallet or deposit address; skipping address",
      );
      continue;
    }

    let weiBig: bigint;
    try {
      weiBig = await client.getBalance({ address: t.deposit_address as Address, blockNumber: confirmedBlock });
    } catch (err) {
      logger.debug({ err, chain: chain.key, addr: t.deposit_address }, "EVM watcher: getBalance failed");
      continue;
    }
    scanned++;

    try {
      const delta = await creditDeposit({
        chainId:    chain.id,
        userWallet: t.user_wallet,
        address:    t.deposit_address,
        asset:      chain.asset,
        balanceWei: weiBig,
      }, database);
      if (delta > 0n) {
        credited++;
        creditedWei += delta;
        logger.info(
          {
            user: t.user_wallet, chain: chain.key, addr: t.deposit_address,
            deltaWei: delta.toString(), totalWei: weiBig.toString(), asset: chain.asset,
            confirmations: CONFIRMATIONS,
          },
          "EVM deposit credited",
        );
      }
    } catch (err) {
      logger.warn({ err, chain: chain.key, addr: t.deposit_address }, "EVM deposit credit failed");
    }
  }

  return { scanned, credited, creditedWei };
}

export async function scanTick(
  dependencies: WatcherDependencies = {},
): Promise<{ scanned: number; credited: number; creditedWei: bigint }> {
  if (!EVM_DEPOSIT_WATCHER_ACTIVE) {
    throw new Error("EVM deposit watcher is paused; direct scanTick calls are refused.");
  }
  const database = dependencies.db ?? pool;
  if (!(await tableExists("evm_deposit_addresses", database))) {
    // Table is created lazily on first /deposit/address call; nothing to scan yet.
    return { scanned: 0, credited: 0, creditedWei: 0n };
  }

  const summaries = await Promise.all(
    (dependencies.chains ?? WATCH_CHAINS).map(c =>
      scanChain(c, dependencies).catch(err => {
        logger.warn({ err, chain: c.key }, "EVM watcher: chain scan failed");
        return { scanned: 0, credited: 0, creditedWei: 0n };
      }),
    ),
  );

  const total = summaries.reduce(
    (acc, s) => ({ scanned: acc.scanned + s.scanned, credited: acc.credited + s.credited, creditedWei: acc.creditedWei + s.creditedWei }),
    { scanned: 0, credited: 0, creditedWei: 0n },
  );

  logger.info({ ...total, creditedWei: total.creditedWei.toString() }, "EVM deposit watcher: tick complete");
  return total;
}

export function startEvmDepositWatcher(): void {
  if (!EVM_DEPOSIT_WATCHER_ACTIVE) {
    logger.info("EVM deposit watcher is paused until production deposit reconciliation is approved.");
    return;
  }
  logger.info(
    {
      intervalMs: POLL_INTERVAL_MS,
      chains: WATCH_CHAINS.map(c => c.key),
      batchPerChain: MAX_ADDRESSES_PER_CHAIN_PER_TICK,
      confirmations: CONFIRMATIONS,
    },
    "EVM deposit watcher starting",
  );
  guardedInterval("evm-deposit-watcher", async () => { await scanTick(); }, POLL_INTERVAL_MS, {
    timeoutMs: POLL_INTERVAL_MS - 10_000,
    initialDelayMs: 8_000,
  });
}
