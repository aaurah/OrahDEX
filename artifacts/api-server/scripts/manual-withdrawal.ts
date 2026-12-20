// DISABLED — wallet rotation (2026-12-20).
//
// This one-off operator script restored a Base ETH deposit to the
// compromised former treasury wallet. It is hard-disabled: no confirmation
// flag, injected dependency, or direct invocation can make it open a
// database transaction, debit a balance, or broadcast a withdrawal.
// Do not restore it against the former wallet; any future manual
// restoration must be written fresh for the rotated treasury with its own
// review, idempotency key, and confirmation guard.

const DISABLED_MESSAGE =
  "DISABLED: manual-withdrawal.ts is hard-disabled after the treasury " +
  "wallet rotation. It will not debit balances or broadcast withdrawals.";

export async function runManualRestoration(
  _dependencies: {
    database?: unknown;
    withdrawalProcessor?: unknown;
    parseAmount?: unknown;
    confirmed?: boolean;
  } = {},
): Promise<never> {
  throw new Error(DISABLED_MESSAGE);
}

const directInvocation = /(?:^|[/\\])manual-withdrawal\.(?:[cm]?js|ts)$/.test(
  process.argv[1] ?? "",
);
if (directInvocation) {
  console.error(DISABLED_MESSAGE);
  process.exitCode = 1;
}
