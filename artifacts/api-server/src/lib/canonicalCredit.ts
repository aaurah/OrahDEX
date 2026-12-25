/**
 * canonicalCredit.ts — credit a user_balances row without manufacturing
 * case-variant duplicates.
 *
 * Legacy rows may carry checksummed EVM casing while new credits canonicalise
 * to lowercase; a plain INSERT ... ON CONFLICT (wallet_address, asset_symbol)
 * then creates a lowercase twin, and later canonical debits 409 on the pair.
 * This helper locks and credits the single existing case-insensitive row when
 * one exists, inserts the canonical row only when none does, and fails closed
 * when duplicates already exist (operator quarantine required).
 */

export interface QueryClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export function canonicalWalletAddress(addr: string): string {
  return addr.startsWith("0x") || addr.startsWith("0X") ? addr.toLowerCase() : addr;
}

function assertCreditInput(walletAddress: string, asset: string, amount: string): void {
  if (typeof walletAddress !== "string" || !walletAddress.trim() || walletAddress.length > 256) {
    throw new Error("INVALID_CANONICAL_CREDIT_WALLET");
  }
  if (typeof asset !== "string" || !/^[A-Z0-9][A-Z0-9._:-]{0,31}$/.test(asset)) {
    throw new Error("INVALID_CANONICAL_CREDIT_ASSET");
  }
  if (typeof amount !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount) ||
      !amount.replace(".", "").split("").some((digit) => digit !== "0")) {
    throw new Error("INVALID_CANONICAL_CREDIT_AMOUNT");
  }
}

export async function creditBalanceCanonical(
  client: QueryClient,
  walletAddress: string,
  asset: string,
  amount: string,
): Promise<void> {
  assertCreditInput(walletAddress, asset, amount);
  const canonical = canonicalWalletAddress(walletAddress);
  const { rows } = await client.query(
    `SELECT wallet_address FROM user_balances
      WHERE LOWER(wallet_address) = LOWER($1) AND asset_symbol = $2
      FOR UPDATE`,
    [canonical, asset],
  );
  if (rows.length > 1) {
    throw new Error(
      `DUPLICATE_BALANCE_ROWS:${canonical}:${asset}: case-variant duplicate rows require operator quarantine before crediting`,
    );
  }
  if (rows.length === 1) {
    await client.query(
      `UPDATE user_balances
          SET available = available + $3, updated_at = now()
        WHERE wallet_address = $1 AND asset_symbol = $2`,
      [rows[0].wallet_address, asset, amount],
    );
    return;
  }
  await client.query(
    `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
     VALUES ($1, $2, $3, '0', now())
     ON CONFLICT (wallet_address, asset_symbol)
     DO UPDATE SET available = user_balances.available + $3, updated_at = now()`,
    [canonical, asset, amount],
  );
}

/** Ensure a zero row exists, reusing any existing case-variant row. */
export async function ensureBalanceCanonical(
  client: QueryClient,
  walletAddress: string,
  asset: string,
): Promise<string> {
  const canonical = canonicalWalletAddress(walletAddress);
  const { rows } = await client.query(
    `SELECT wallet_address FROM user_balances
      WHERE LOWER(wallet_address) = LOWER($1) AND asset_symbol = $2
      FOR UPDATE`,
    [canonical, asset],
  );
  if (rows.length > 1) {
    throw new Error(
      `DUPLICATE_BALANCE_ROWS:${canonical}:${asset}: case-variant duplicate rows require operator quarantine`,
    );
  }
  if (rows.length === 1) return rows[0].wallet_address as string;
  await client.query(
    `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
     VALUES ($1, $2, '0', '0', now())
     ON CONFLICT (wallet_address, asset_symbol) DO NOTHING`,
    [canonical, asset],
  );
  return canonical;
}

/**
 * Credit a seeded (platform-owned, non-withdrawable) amount without
 * manufacturing a case-variant twin (re-audit 14 F-7). Mirrors
 * creditBalanceCanonical but books into `seeded` as well as `available`
 * when `alsoAvailable` — bot settlement credits available separately, so
 * its seeded booking passes alsoAvailable=false to preserve prior totals.
 */
export async function creditSeededCanonical(
  client: QueryClient,
  walletAddress: string,
  asset: string,
  amount: string,
  alsoAvailable: boolean,
): Promise<boolean> {
  const canonical = canonicalWalletAddress(walletAddress);
  const { rows } = await client.query(
    `SELECT wallet_address FROM user_balances
      WHERE LOWER(wallet_address) = LOWER($1) AND asset_symbol = $2
      FOR UPDATE`,
    [canonical, asset],
  );
  if (rows.length > 1) {
    throw new Error(
      `DUPLICATE_BALANCE_ROWS:${canonical}:${asset}: case-variant duplicate rows require operator quarantine before crediting`,
    );
  }
  if (rows.length === 1) {
    // Demo seeding must not top up an existing (possibly real) row.
    if (alsoAvailable) return false;
    await client.query(
      `UPDATE user_balances
          SET seeded = COALESCE(seeded, 0) + $3, updated_at = now()
        WHERE wallet_address = $1 AND asset_symbol = $2`,
      [rows[0].wallet_address, asset, amount],
    );
    return true;
  }
  await client.query(
    `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, seeded, updated_at)
     VALUES ($1, $2, $4, '0', $3, now())
     ON CONFLICT (wallet_address, asset_symbol)
     DO UPDATE SET seeded = COALESCE(user_balances.seeded, 0) + $3, updated_at = now()`,
    [canonical, asset, amount, alsoAvailable ? amount : "0"],
  );
  return true;
}
