import { pool } from "@workspace/db";
import { processWithdrawal } from "../src/lib/withdrawalProcessor.js";
import { parseUnits } from "../src/lib/money.js";

const WALLET = "0x67C7f23eE49B6417661748F23F743C0B274039e2";
const ASSET = "ETH";
const AMOUNT = "0.0093"; // leave ~0.00006 ETH buffer for gas
const NETWORK = "base";
const RECIPIENT = WALLET;
const NOTE = "Manual restoration of un-credited Base ETH deposit";
const RESTORATION_ID = "manual-base-eth-restoration-2026-12-18-v1";
const CONFIRMATION_FLAG = "--confirm-manual-base-eth-restoration";

export async function runManualRestoration(dependencies: {
  database?: typeof pool;
  withdrawalProcessor?: typeof processWithdrawal;
  parseAmount?: typeof parseUnits;
  confirmed?: boolean;
} = {}) {
  const database = dependencies.database ?? pool;
  const withdrawalProcessor = dependencies.withdrawalProcessor ?? processWithdrawal;
  const parseAmount = dependencies.parseAmount ?? parseUnits;
  const confirmed = dependencies.confirmed ?? process.argv.includes(CONFIRMATION_FLAG);
  if (!confirmed) {
    throw new Error(`Refusing to run without ${CONFIRMATION_FLAG}.`);
  }
  const id = RESTORATION_ID;
  const amountRaw = parseAmount(AMOUNT, 18);
  const client = await database.connect();
  try {
    await client.query("BEGIN");

    const { rows: balRows } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances WHERE wallet_address=$1 AND asset_symbol=$2 FOR UPDATE`,
      [WALLET, ASSET],
    );
    const available = balRows[0]?.available ?? "0";
    if (parseAmount(available, 18) < amountRaw) {
      throw new Error(`Insufficient balance: ${available} < ${AMOUNT}`);
    }

    const { rows: existing } = await client.query<{ id: string; status: string; txid: string | null }>(
      `SELECT id, status, txid FROM withdrawal_requests
       WHERE id = $1
          OR (wallet_address = $2 AND asset = $3 AND amount = $4::numeric
              AND network = $5 AND recipient = $6)
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [id, WALLET, ASSET, AMOUNT, NETWORK, RECIPIENT],
    );
    if (existing.length > 0) {
      throw new Error(
        `This manual restoration already exists (${existing[0].id}, ${existing[0].status}). ` +
        "Reconcile that request before creating another.",
      );
    }

    await client.query(
      `UPDATE user_balances SET available = available - $1, updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [AMOUNT, WALLET, ASSET],
    );

    await client.query(
      `INSERT INTO withdrawal_requests
         (id, wallet_address, asset, amount, network, network_label, recipient, status, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing', $8, now())`,
      [id, WALLET, ASSET, AMOUNT, NETWORK, "Base", RECIPIENT, NOTE],
    );
    await client.query("COMMIT");
    console.log(`Created withdrawal_request id=${id}, debited ${AMOUNT} ${ASSET}`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  console.log(`Submitting on-chain transfer to ${RECIPIENT} on ${NETWORK} for ${AMOUNT} ${ASSET}…`);
  const result = await withdrawalProcessor({
    asset: ASSET,
    amount: AMOUNT,
    network: NETWORK,
    recipient: RECIPIENT,
  });
  console.log("processWithdrawal result:", JSON.stringify(result, null, 2));

  if (result.status === "completed" && result.txid) {
    await database.query(
      `UPDATE withdrawal_requests SET status='completed', txid=$1, processed_at=now()
       WHERE id=$2 AND status='processing'`,
      [result.txid, id],
    );
    console.log(`✅ DONE — txid: ${result.txid}`);
  } else {
    const uncertain = Boolean(result.txid) || result.note?.startsWith("Auto-processing failed:");
    const status = uncertain ? "processing" : "pending";
    const note = uncertain
      ? `Outcome uncertain; reconcile on-chain before retrying. ${result.note ?? ""}`.trim()
      : result.note ?? "No transaction was broadcast; request remains pending.";
    await database.query(
      `UPDATE withdrawal_requests SET status=$1, note=$2 WHERE id=$3 AND status='processing'`,
      [status, note, id],
    );
    console.log(`⚠️  ${uncertain ? "Reconciliation required" : "Still pending"}; ${note}`);
  }
  return result;
}

async function main() {
  try {
    await runManualRestoration();
  } finally {
    await pool.end();
  }
}

const directInvocation = /(?:^|[/\\])manual-withdrawal\.(?:[cm]?js|ts)$/.test(process.argv[1] ?? "");
if (directInvocation) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
