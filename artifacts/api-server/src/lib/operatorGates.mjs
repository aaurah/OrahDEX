// Operator-gates status builder (re-audits 12/13).
// Pure function: takes safe aggregate counts (or null when a query failed /
// table absent) and returns an honest status payload. Nothing here may
// report a gate as evidenced from code alone — operator evidence (verifier
// counts, quarantine, baselines, C-1 rotation dates) is only ever
// "unevidenced" until an operator records it. No secrets, no key material,
// no decrypted values ever enter this payload.

import { moneyPathStates } from "./moneyPathState.mjs";

export const RESERVED_IDENTITIES = [
  "BOT_LIQUIDITY_ENGINE",
  "BOT_ARB_ENGINE",
  "EXCHANGE_TREASURY",
];

export function buildOperatorGates(counts = {}) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const reserved = RESERVED_IDENTITIES.map((identity) => ({
    identity,
    rows: num(counts.reservedRows?.[identity]),
    status: "inventory-required",
  }));
  const duplicates = {
    bsvAddressGroups: num(counts.duplicateBsvAddressGroups),
    evmDepositAddressGroups: num(counts.duplicateEvmDepositAddressGroups),
    caseVariantBalanceGroups: num(counts.caseVariantBalanceGroups),
  };
  const dupKnown = Object.values(duplicates).filter((v) => v !== null);
  const dupTotal = dupKnown.length ? dupKnown.reduce((a, b) => a + b, 0) : null;
  // F-8 false-clean: a partial read (some queries failed) must never
  // report no-duplicates-observed.
  const dupIncomplete = dupKnown.length < Object.values(duplicates).length;

  return {
    verdict: "not-safe-for-real-user-funds",
    verdictLabel: "Not safe for real user funds",
    generatedAt: new Date().toISOString(),
    gates: [
      {
        id: "production-verifier",
        label: "Production BSV wallet verifier counts",
        status: "unevidenced",
        detail:
          "Run audit-bsv-wallet-integrity.mjs manually in Termux with hidden prompts; record counts/output only, never secrets. This panel cannot run it.",
      },
      {
        id: "quarantine-baselines",
        label: "Quarantine duplicates/mismatches + seed BSV/EVM baselines",
        status: dupTotal !== null && dupTotal > 0
          ? "action-required"
          : dupIncomplete
            ? "unevidenced"
            : "no-duplicates-observed",
        detail:
          dupTotal !== null && dupTotal > 0
            ? `${dupTotal} duplicate group(s) observed — run scripts/quarantine-duplicate-rows.mjs (dry-run first) before any watcher re-enable.`
            : dupIncomplete
              ? "Duplicate inventory could not be fully read from this database; not evidence of no duplicates."
              : "No duplicate groups observed in this database. Baseline seeding (scripts/seed-bsv-deposit-baseline.mjs, scripts/seed-evm-deposit-baseline.mjs) still requires operator evidence.",
        duplicates,
      },
      {
        id: "reserved-bot-inventory",
        label: "Reserved / bot inventory",
        status: "inventory-required",
        detail: "Reserved-row balances must be inventoried by the operator; row counts below are aggregates only.",
        reserved,
      },
      {
        id: "c1-rotation-purge",
        label: "C-1 credential rotation + history purge",
        status: "unevidenced",
        detail:
          "Production dump remains reachable via archive tag, PR refs and second repo until rotation/purge completion dates are recorded. Dates only, never secret values.",
      },
      {
        id: "envelope-sweep",
        label: "Platform-secret envelope re-encryption sweep",
        status: "unevidenced",
        detail: "Run reencrypt-platform-secrets.mjs dry-run first during rotation; record counts only.",
      },
    ],
    // Read from the same constants the watchers/engines check (F-8).
    moneyPaths: counts.moneyPaths ?? moneyPathStates(),
    findings: [
      { id: "C-1", severity: "critical", status: "open", label: "Production DB dump in public Git history" },
      { id: "C-4-C-7", severity: "partial", status: "partially-closed", label: "Legacy secret / HTLC / escrow tails behind hard stops" },
      { id: "CR-1", severity: "latent", status: "hard-disabled", label: "Gated money handlers disabled at handler level" },
    ],
    tableCounts: {
      userBalances: num(counts.userBalanceRows),
      internalBsvWallets: num(counts.internalBsvWalletRows),
      evmDepositAddresses: num(counts.evmDepositAddressRows),
    },
  };
}
