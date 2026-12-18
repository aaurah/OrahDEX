# Security Notes

## Reporting a vulnerability

Do not post exploit details, credentials, or user data in a public issue. Use
GitHub's private vulnerability reporting or Security Advisories for this
repository if the feature is enabled. This repository does not currently
publish a dedicated security contact, supported-release policy, or response
timeline; maintainers must configure those before promising a reporting SLA.
Until then, do not assume older releases receive security fixes.

## Known data-exposure incident

`docs/incident-dump-exposure.md` records a production database dump that
remains reachable from public Git history. Until history cleanup, credential
rotation, and required user notifications are independently confirmed, treat
the affected records and credentials as exposed. No production credentials,
history rewrite, or notification should be changed through this document.

## Critical Open Items (from audit)

- **Financial arithmetic**: Withdrawal debits, sends, retries, and admin balance adjustments now use exact decimal strings and `money.ts` (BigInt / `parseUnits` / `formatUnits`). Residual `Number`/`parseFloat`/`toFixed` uses remain elsewhere.
- **Settlement atomicity**: HTLC lock + session + order visibility must be atomic or fail closed. BSV HTLC amounts must be bound to the full trade value.
- **Demo financial records**: Do not rely on `DEMO_MODE` alone. Staking, liquidity, futures, and P2P write paths are blocked until wallet funding and settlement are verified; legacy off-chain records are explicitly marked unfunded and non-payable.
- **Native mobile wallet**: Native seed-phrase creation/import is disabled. The old native address derivation was not BIP-39/BIP-44 and did not create signing keys; old synthetic `aura-wallet` sessions are cleared during hydration.
- **Market and offer data**: Live screens must not fall back to static mock prices, candles, order books, P2P offers, ratings, or volume. External market feeds are reference data, not OrahDEX liquidity or executable order depth.
- **Concurrency**: Matching and advanced orders need hard expiry + lease/version columns.
- **RPC trust**: Multi-RPC agreement or `UNKNOWN` for critical chain reads.
- **BSV types**: UTXO and balance fields should be `bigint` end-to-end.

See GitHub issues #12, #13, #14, #17, #18, #19, #20, #21, #22.

Do not enable real-fund volume until the P0 items are closed with tests.

## Applied in this change

- `artifacts/api-server/src/lib/ledger.ts`:
  - `getBalances` filter now uses `parseUnits` instead of `parseFloat`.
  - `ensureSeedForAsset` amount comparisons and credit calculation now use `parseUnits` / `formatUnits`.
