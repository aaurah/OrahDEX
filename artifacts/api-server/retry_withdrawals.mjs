// DISABLED — wallet rotation (2026-12-20).
//
// This operator script retried pending withdrawals for the compromised
// former treasury wallet. It is hard-disabled: it must not read the
// database, claim withdrawal rows, or broadcast anything. Do not restore
// it against the former wallet; any future retry tooling must be written
// fresh for the rotated treasury with its own review and confirmation
// guard. Historical withdrawal rows are reconciled manually, on-chain,
// before any new broadcast is even considered.
throw new Error(
  "DISABLED: retry_withdrawals.mjs is hard-disabled after the treasury " +
    "wallet rotation. It will not query the database or broadcast withdrawals.",
);
