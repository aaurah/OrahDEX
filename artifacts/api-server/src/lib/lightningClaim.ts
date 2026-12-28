// Transaction-scoped, idempotent Lightning credit. No network calls in this function.
import type { QueryClient } from "./canonicalCredit.js";

type Client = QueryClient & { release(): void };
type Gate = { allowed: boolean; code: string | null; error: string | null };
type Dependencies = {
  connect(): Promise<Client>;
  gate(): Gate;
  /** DW-R05: deposit envelope (cap + allowlist), evaluated INSIDE the
   *  claim transaction after the invoice row lock, before crediting. */
  envelope(wallet: string, amountBtc: string): Gate;
  credit(client: Client, address: string, amount: string): Promise<void>;
};
export type LightningClaimResult =
  | { ok: true; alreadyCredited: boolean }
  | { ok: false; status: number; code: string; error: string };

function denied(gate: Gate): LightningClaimResult {
  return { ok: false, status: 503, code: gate.code ?? "DEPOSIT_CREDITING_DISABLED",
    error: gate.error ?? "Deposit crediting is disabled." };
}

export async function claimLightningInvoice(deps: Dependencies, input: {
  rHash: string; wallet: string; amountSat: number;
}): Promise<LightningClaimResult> {
  const initial = deps.gate();
  if (!initial.allowed) return denied(initial);
  if (!/^[0-9a-f]{64}$/.test(input.rHash) || !/^0x[0-9a-f]{40}$/.test(input.wallet) ||
      !Number.isSafeInteger(input.amountSat) || input.amountSat <= 0) {
    return { ok: false, status: 400, code: "INVALID_CLAIM", error: "Invalid invoice claim." };
  }
  const client = await deps.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "SELECT wallet_address, amount_sat, status FROM lightning_invoices WHERE r_hash = $1 FOR UPDATE", [input.rHash],
    );
    const row = rows[0];
    const checked = deps.gate();
    if (!checked.allowed) { await client.query("ROLLBACK"); return denied(checked); }
    if (!row || row.wallet_address !== input.wallet || Number(row.amount_sat) !== input.amountSat) {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: "INVOICE_MISMATCH", error: "Invoice owner or payment amount changed." };
    }
    if (row.status === "credited") {
      await client.query("COMMIT");
      return { ok: true, alreadyCredited: true };
    }
    if (row.status !== "pending") {
      await client.query("ROLLBACK");
      return { ok: false, status: 409, code: "RECONCILIATION_REQUIRED", error: "Invoice requires reconciliation." };
    }
    const sat = BigInt(input.amountSat);
    const amount = `${sat / 100000000n}.${String(sat % 100000000n).padStart(8, "0")}`;
    // DW-R05: envelope inside the atomic claim — a cap/allowlist change
    // after invoice creation or settlement still binds the credit.
    const envelope = deps.envelope(input.wallet, amount);
    if (!envelope.allowed) {
      await client.query("ROLLBACK");
      return { ok: false, status: 403, code: envelope.code ?? "DW_ENVELOPE_DENIED",
        error: envelope.error ?? "Deposit exceeds the configured envelope." };
    }
    await deps.credit(client, input.wallet, amount);
    const marked = await client.query(
      "UPDATE lightning_invoices SET status = 'credited' WHERE r_hash = $1 AND status = 'pending' RETURNING r_hash", [input.rHash],
    );
    if (marked.rows.length !== 1) throw new Error("Invoice claim changed during credit");
    const finalGate = deps.gate();
    if (!finalGate.allowed) { await client.query("ROLLBACK"); return denied(finalGate); }
    await client.query("COMMIT");
    return { ok: true, alreadyCredited: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
