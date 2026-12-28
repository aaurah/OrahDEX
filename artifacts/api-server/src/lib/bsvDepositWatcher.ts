/**
 * bsvDepositWatcher.ts — OrahDEX
 *
 * When explicitly enabled, polls WhatsOnChain every 60 s for server-managed
 * BSV wallet addresses. It remains disabled until the deposit-credit route is
 * independently verified.
 *
 * When a user's on-chain confirmed balance exceeds the amount we have already
 * credited to them, the delta is credited atomically to `user_balances` (asset
 * "BSV") and the running total is recorded so the same coins never double-credit.
 *
 * Sweep-to-hot-wallet is intentionally NOT performed here. The watcher checks
 * encrypted-key/address ownership before querying a provider or crediting funds.
 *
 * Schema (auto-created on first run):
 *   bsv_deposits_credited (
 *     bsv_address     TEXT PRIMARY KEY,
 *     user_wallet     TEXT NOT NULL,
 *     total_satoshis  BIGINT NOT NULL DEFAULT 0,
 *     last_seen_at    TIMESTAMPTZ DEFAULT NOW()
 *   )
 */

import { pool } from "@workspace/db";
import { creditBalanceCanonical } from "./canonicalCredit.js";
import { assertLedgerIdentityAllowed } from "./reservedLedgerIdentity.mjs";
import { logger } from "./logger.js";
import { BSV_NET } from "./bsvNetworkConfig.js";
import { guardedInterval } from "./selfHealing.js";
import { formatUnits } from "./money.js";
import { verifyInternalBsvWalletRecord } from "./internalBsvWallet.js";

// Keep direct in-process calls paused as well as interval registration.
import { BSV_DEPOSIT_WATCHER_ACTIVE } from "./moneyPathState.mjs";
import { spotGateDecision } from "./spotTradingFlags.mjs";
import { depositEnvelopeDecision, depositEventDecision } from "./dwPolicy.mjs";
const POLL_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
/** Max addresses to scan per tick — protects WoC rate limits. */
const MAX_ADDRESSES_PER_TICK = 50;
interface WocBalance {
  confirmed:   number;  // satoshis
  unconfirmed: number;
}

async function ensureTable(db: Pick<typeof pool, "query"> = pool): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS bsv_deposits_credited (
      bsv_address    TEXT PRIMARY KEY,
      user_wallet    TEXT NOT NULL,
      total_satoshis BIGINT NOT NULL DEFAULT 0,
      last_seen_at   TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS bsv_deposits_credited_user_idx
    ON bsv_deposits_credited (user_wallet)
  `);
}

export async function fetchBalance(addr: string): Promise<WocBalance | null> {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
    const res = await fetch(`${BSV_NET.wocBase}/address/${addr}/balance`, {
      signal: ctl.signal,
      headers: { "User-Agent": "OrahDEX/1.0" },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    return (await res.json()) as WocBalance;
  } catch {
    return null;
  }
}

/**
 * Atomically credit a delta to a user's BSV balance and bump the running total.
 * If the on-chain confirmed balance has not increased since the last tick, no
 * credit is applied. Refused rows remain distinguishable from valid no-ops so
 * SPV processing cannot mark an unverified wallet deposit as confirmed.
 */
export type DeltaCreditResult = {
  status: "credited" | "unchanged" | "refused";
  deltaSat: number;
};

export async function applyDeltaCredit(params: {
  userWallet:   string;
  bsvAddress:   string;
  confirmedSat: number;
  // DW-07: verified tx-level event; watermark delta alone never credits.
  depositEvent?: Record<string, unknown> | null;
}): Promise<DeltaCreditResult> {
  if (!BSV_DEPOSIT_WATCHER_ACTIVE) {
    throw new Error("BSV deposit watcher is paused; direct applyDeltaCredit calls are refused.");
  }
  // Tranche 3B: even if the watcher constant is ever flipped, ledger
  // crediting additionally requires DEPOSIT_CREDITING_ENABLED=true and
  // no active kill switch.
  const spotGate = spotGateDecision("depositCrediting", process.env);
  if (!spotGate.allowed) {
    throw new Error(`BSV deposit credit refused: ${spotGate.code}.`);
  }
  if (!Number.isSafeInteger(params.confirmedSat) || params.confirmedSat < 0) {
    return { status: "refused", deltaSat: 0 };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock and verify every row for this address. A marker check alone is not
    // proof of ownership: an overwritten or duplicate row must never receive
    // an internal ledger credit.
    const { rows: boundWallets } = await client.query<{
      evm_address: string;
      bsv_address: string;
      encrypted_key: string;
    }>(
      `SELECT evm_address, bsv_address, encrypted_key
       FROM internal_bsv_wallets
       WHERE bsv_address = $1
       FOR UPDATE`,
      [params.bsvAddress],
    );
    const boundWallet = boundWallets[0];
    const walletVerified =
      boundWallets.length === 1 &&
      boundWallet !== undefined &&
      boundWallet.evm_address.toLowerCase() === params.userWallet.toLowerCase() &&
      verifyInternalBsvWalletRecord(boundWallet);
    if (!walletVerified) {
      await client.query("ROLLBACK");
      logger.warn(
        { userWallet: params.userWallet, bsvAddress: params.bsvAddress },
        "BSV deposit credit refused: wallet key/address binding is missing, duplicated, or unverified",
      );
      return { status: "refused", deltaSat: 0 };
    }
    const ownerWallet = boundWallet.evm_address.toLowerCase();
    assertLedgerIdentityAllowed(ownerWallet);

    // Insert a zero row first if absent so the subsequent SELECT FOR UPDATE
    // actually has something to lock. Without this, two concurrent ticks could
    // both compute the full delta and both credit (race on first deposit).
    await client.query(
      `INSERT INTO bsv_deposits_credited (bsv_address, user_wallet, total_satoshis, last_seen_at)
       VALUES ($1, $2, 0, now())
       ON CONFLICT (bsv_address) DO NOTHING`,
      [boundWallet.bsv_address, ownerWallet],
    );

    const { rows } = await client.query<{ user_wallet: string; total_satoshis: string }>(
      `SELECT user_wallet, total_satoshis::text FROM bsv_deposits_credited
       WHERE bsv_address = $1 FOR UPDATE`,
      [boundWallet.bsv_address],
    );
    const creditedRow = rows[0];
    if (
      !creditedRow ||
      creditedRow.user_wallet.toLowerCase() !== ownerWallet.toLowerCase()
    ) {
      await client.query("ROLLBACK");
      logger.warn(
        { userWallet: ownerWallet, bsvAddress: boundWallet.bsv_address },
        "BSV deposit credit refused: credited-balance owner does not match verified wallet",
      );
      return { status: "refused", deltaSat: 0 };
    }
    const previouslyCredited = BigInt(creditedRow.total_satoshis);
    if (previouslyCredited < 0n) {
      await client.query("ROLLBACK");
      logger.error(
        { userWallet: ownerWallet, bsvAddress: boundWallet.bsv_address },
        "BSV deposit credit refused: stored credited balance is invalid",
      );
      return { status: "refused", deltaSat: 0 };
    }
    const confirmedSat = BigInt(params.confirmedSat);
    const deltaSat = confirmedSat - previouslyCredited;

    if (deltaSat <= 0n) {
      // Touch last_seen_at even on no-op so we know the address is being scanned.
      await client.query(
        `INSERT INTO bsv_deposits_credited (bsv_address, user_wallet, total_satoshis, last_seen_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (bsv_address) DO UPDATE SET last_seen_at = now()`,
        [boundWallet.bsv_address, ownerWallet, params.confirmedSat],
      );
      await client.query("COMMIT");
      return { status: "unchanged", deltaSat: 0 };
    }

    const deltaBsv = formatUnits(deltaSat, 8);
    // DW-07/DW-08/DW-11: verified event + fresh halt + envelope, in-tx,
    // immediately before the ledger mutation.
    const eventDecision = depositEventDecision({
      event: params.depositEvent, ownerWallet, asset: "BSV", amount: deltaBsv,
      depositAddress: boundWallet.bsv_address, minConfirmations: 1 });
    if (!eventDecision.allowed) throw new Error(`BSV deposit credit refused: ${eventDecision.code}.`);
    const freshGate = spotGateDecision("depositCrediting", process.env);
    if (!freshGate.allowed) throw new Error(`BSV deposit credit refused: ${freshGate.code}.`);
    const envelope = depositEnvelopeDecision({ walletAddress: ownerWallet, amount: deltaBsv }, process.env);
    if (!envelope.allowed) throw new Error(`BSV deposit credit refused: ${envelope.code}.`);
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
       String(ev.outputId ?? ev.txId), ownerWallet, "BSV", deltaBsv,
       boundWallet.bsv_address, ev.confirmations],
    );
    if (consumed.rows.length !== 1) {
      throw new Error("BSV deposit credit refused: deposit event already consumed.");
    }

    await client.query(
      `INSERT INTO bsv_deposits_credited (bsv_address, user_wallet, total_satoshis, last_seen_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (bsv_address) DO UPDATE
         SET total_satoshis = EXCLUDED.total_satoshis, last_seen_at = now()`,
      [boundWallet.bsv_address, ownerWallet, params.confirmedSat],
    );

    await creditBalanceCanonical(client, ownerWallet, 'BSV', deltaBsv);

    await client.query("COMMIT");
    return { status: "credited", deltaSat: Number(deltaSat) };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// _busy lock managed by guardedInterval (selfHealing.ts)
let _cursor = 0;

export async function scanTick(dependencies: {
  db?: Pick<typeof pool, "query">;
  fetchBalance?: typeof fetchBalance;
  applyDeltaCredit?: typeof applyDeltaCredit;
  verifyWalletRecord?: typeof verifyInternalBsvWalletRecord;
} = {}): Promise<void> {
  if (!BSV_DEPOSIT_WATCHER_ACTIVE) {
    throw new Error("BSV deposit watcher is paused; direct scanTick calls are refused.");
  }
  const db = dependencies.db ?? pool;
  const getBalance = dependencies.fetchBalance ?? fetchBalance;
  const creditDeposit = dependencies.applyDeltaCredit ?? applyDeltaCredit;
  const verifyWalletRecord = dependencies.verifyWalletRecord ?? verifyInternalBsvWalletRecord;
  await ensureTable(db);

  // Round-robin over addresses so a large user count doesn't blow up WoC quotas
  // Never scan legacy rows that were bound to caller-supplied external
  // addresses (encrypted_key = 'phantom-native'). Those rows could credit a
  // third-party address's pre-existing balance to the caller.
  const { rows: targets } = await db.query<{
    evm_address: string;
    bsv_address: string;
    encrypted_key: string;
  }>(
    `SELECT evm_address, bsv_address, encrypted_key
     FROM internal_bsv_wallets
     WHERE bsv_address IS NOT NULL AND bsv_address <> ''
       AND encrypted_key <> 'phantom-native'
     ORDER BY created_at NULLS LAST
     LIMIT $1 OFFSET $2`,
    [MAX_ADDRESSES_PER_TICK, _cursor],
  );

  if (targets.length === 0) {
    _cursor = 0;
    return;
  }
  _cursor += targets.length;

  let scanned = 0;
  let credited = 0;
  let creditedSat = 0;

  for (const t of targets) {
    if (!verifyWalletRecord(t)) {
      logger.error(
        { user: t.evm_address, bsvAddress: t.bsv_address },
        "BSV deposit watcher skipped an unverified wallet before provider lookup",
      );
      continue;
    }
    const bal = await getBalance(t.bsv_address);
    if (!bal) continue;
    scanned++;
    if (bal.confirmed <= 0) continue;
    try {
      const result = await creditDeposit({
        userWallet:   t.evm_address,
        bsvAddress:   t.bsv_address,
        confirmedSat: bal.confirmed,
      });
      if (result.status === "refused") {
        logger.error(
          { user: t.evm_address, bsvAddress: t.bsv_address },
          "BSV deposit watcher: wallet verification refused credit",
        );
        continue;
      }
      if (result.deltaSat > 0) {
        credited++;
        creditedSat += result.deltaSat;
        logger.info(
          { user: t.evm_address, bsvAddress: t.bsv_address, deltaSat: result.deltaSat, totalSat: bal.confirmed },
          "BSV deposit credited",
        );
      }
    } catch (err) {
      logger.warn({ err, bsvAddress: t.bsv_address }, "BSV deposit credit failed");
    }
  }

  logger.info(
    { scanned, credited, creditedSat, batchSize: targets.length, cursor: _cursor },
    "BSV deposit watcher: tick complete",
  );
}

export function startBsvDepositWatcher(): void {
  if (!BSV_DEPOSIT_WATCHER_ACTIVE) {
    logger.info("BSV deposit watcher is paused until deposit credit verification is complete.");
    return;
  }
  logger.info(
    { intervalMs: POLL_INTERVAL_MS, batch: MAX_ADDRESSES_PER_TICK },
    "BSV deposit watcher starting",
  );
  guardedInterval("bsv-deposit-watcher", scanTick, POLL_INTERVAL_MS, {
    timeoutMs: POLL_INTERVAL_MS - 5_000,
    initialDelayMs: 5_000,
  });
}
