# Operator runbook — quarantine duplicates + BSV baseline seed (Tranche 3C)

**Verdict: NOT safe for real user funds.** These scripts close operator
Gates 2–3 evidence only. They do not re-enable any watcher, gate, or
engine, and trading/deposit-crediting/withdrawals stay off until every
gate is evidenced and a final re-audit passes.

Scripts (in `artifacts/api-server/scripts/`):

- `quarantine-duplicate-rows.mjs` — Gate 2. Duplicate
  `internal_bsv_wallets.bsv_address` groups, duplicate
  `lower(evm_deposit_addresses.deposit_address)` groups, and case-variant
  `user_balances` groups (`lower(wallet_address)`, `asset_symbol`) — the
  same three counts the admin Operator Gates page shows.
- `seed-bsv-deposit-baseline.mjs` — Gate 3 (BSV half; EVM already has
  `seed-evm-deposit-baseline.mjs`). Seeds one `bsv_deposits_credited`
  baseline so the paused BSV watcher can later credit only deposits above
  the reconciled historical total.

## Safety contract (both scripts)

- **Dry-run by default**, inside a `READ ONLY` transaction. Writes need the
  explicit `--confirm-…` flag.
- **Both modes** require the five `--expected-*` database identity flags
  and a `--minimum-wallet-rows` sanity floor, exactly like
  `audit-bsv-wallet-integrity.mjs`. A wrong (e.g. dev) database fails
  closed with exit 3 instead of reporting false-clean.
- **Counts/reasons only** in output. Never secrets, key material, or
  connection strings. The quarantine report contains no addresses or
  amounts; the BSV seed report echoes only the address/amount arguments
  the operator typed.
- **Idempotent**: re-running after success reports clean / already-seeded
  and writes nothing.
- **Fail closed on ambiguity** (exit 2, nothing written):
  - Quarantine: a BSV/EVM deposit group is actionable only when exactly
    one row's stored key verifies against the duplicated address with the
    current secret, the owner is not duplicated, and no credited/pending/
    verified-deposit row attributes the address to another owner. Balance
    groups merge losslessly (available/locked/seeded sums) into the
    canonical lowercase EVM row; reserved identities, non-EVM wallets,
    negative/malformed amounts, and seeded > available block. If **any**
    group is blocked, a confirmed run writes **nothing at all**.
  - BSV seed: exactly one verified wallet row for the address/owner, no
    pending deposits for the address, and an existing credited row is
    never overwritten (same owner+total = no-op, anything else refuses).
- **Nothing is destroyed by quarantine**: removed rows are copied verbatim
  (`to_jsonb` snapshot, including `encrypted_key` exactly as stored) into
  `operator_quarantined_rows` first. That table is secret-bearing like the
  source tables — never export or print it. Restore is a manual,
  reviewed insert from the snapshot; if a restored row must be
  quarantined again, first rename/delete its archive row, because
  `(source_table, source_key)` is unique by design.
- Exit codes: `0` clean/done, `2` duplicates remain or refused,
  `3` identity/floor mismatch (**stop — do not retry with loosened
  values**), `1` run failed.

## Setup (Termux, as in the gates pack Gate 1)

Use **Production** app secrets only, pasted at hidden prompts. Never send
secret values to anyone; send back counts/dates only.

```bash
cd ~/orah-verify && git pull --ff-only   # or a fresh clone of Main
git rev-parse --short HEAD               # record which build you ran
cd artifacts/api-server
npm install --no-save pg @noble/secp256k1 @noble/hashes
read -rsp "Paste PRODUCTION DATABASE_URL: " DATABASE_URL; echo
read -rsp "Paste PRODUCTION BSV_WALLET_SECRET: " BSV_WALLET_SECRET; echo
read -rsp "Paste PRODUCTION EVM_WALLET_SECRET: " EVM_WALLET_SECRET; echo
export DATABASE_URL BSV_WALLET_SECRET EVM_WALLET_SECRET
```

The five expected-identity values come from inside your `DATABASE_URL`
(database name after the last `/`, user before the first `:` after `://`,
host/port between `@` and `/`; schema normally `public`).
`--minimum-wallet-rows` is a floor you are sure production exceeds
(e.g. `10`; use `1` only if production genuinely has fewer wallets, and
say so in the evidence).

## Gate 2 — quarantine

Order matters: run the Gate 1 verifier first and keep its counts; this
script's dry-run group counts should agree with the Operator Gates page.

```bash
# 1. Dry-run (read-only). Expect exit 2 with duplicates_found/blocked,
#    or exit 0 clean. Review categories + reasons before confirming.
node scripts/quarantine-duplicate-rows.mjs \
  --minimum-wallet-rows 10 \
  --expected-database-name '<db-name>' \
  --expected-schema-name public \
  --expected-server-address '<host-from-DATABASE_URL>' \
  --expected-server-port '<port-from-DATABASE_URL>' \
  --expected-database-user '<user-from-DATABASE_URL>'
echo "EXIT=$?"

# 2. Only if blockedGroups is 0: confirmed run. --expected-groups must be
#    the exact totalGroups from the dry-run. If the dry-run reported any
#    absentTables, add --acknowledge-absent-tables only after confirming
#    those tables were never created (dropped/renamed is not the same).
node scripts/quarantine-duplicate-rows.mjs \
  --confirm-quarantine-duplicates \
  --expected-groups '<totalGroups-from-dry-run>' \
  --minimum-wallet-rows 10 \
  --expected-database-name '<db-name>' \
  --expected-schema-name public \
  --expected-server-address '<host-from-DATABASE_URL>' \
  --expected-server-port '<port-from-DATABASE_URL>' \
  --expected-database-user '<user-from-DATABASE_URL>'
echo "EXIT=$?"

# 3. Re-run the dry-run: expect status clean, exit 0. Then reboot/republish
#    so the conditional unique indexes can enforce, and confirm the admin
#    Operator Gates page shows 0 duplicate groups.
```

Note: balance groups are keyed by exact `asset_symbol`, matching the
Operator Gates count. Asset-symbol case variants (e.g. `usdt` vs `USDT`
for one wallet) are not merged by this script; if the inventory ever
shows them, that is a separate manual decision.

If the dry-run reports `blocked` with reason codes, stop and send the
counts/reasons JSON for a manual resolution plan — do not delete rows ad
hoc. Evidence to close Gate 2: dry-run JSON, confirmed JSON, clean
re-run JSON, Operator Gates 0/0/0, and the date.

## Gate 3 — BSV baseline seed (per funded address)

Reconcile each address's on-chain history yourself first; the baseline is
the historical total already accounted for, in **satoshis**. One address
per run. `--minimum-wallet-rows` must be explicit; `0` is allowed only as
an explicit value (e.g. after all internal wallet rows were quarantined)
and never waives the per-address internal wallet-row/key checks — an
external address with no internal row still refuses
`wallet-row-not-unique`.

```bash
# 1. Dry-run (read-only). Expect status would_seed (or already_seeded).
node scripts/seed-bsv-deposit-baseline.mjs \
  --bsv-address '<bsv-address>' \
  --user-wallet '<owner-evm-wallet>' \
  --baseline-satoshis '<reconciled-historical-satoshis>' \
  --minimum-wallet-rows 10 \
  --expected-database-name '<db-name>' \
  --expected-schema-name public \
  --expected-server-address '<host-from-DATABASE_URL>' \
  --expected-server-port '<port-from-DATABASE_URL>' \
  --expected-database-user '<user-from-DATABASE_URL>'
echo "EXIT=$?"

# 2. Confirmed run: same command plus the confirm flag.
node scripts/seed-bsv-deposit-baseline.mjs \
  --confirm-seed-bsv-baseline \
  --bsv-address '<bsv-address>' \
  --user-wallet '<owner-evm-wallet>' \
  --baseline-satoshis '<reconciled-historical-satoshis>' \
  --minimum-wallet-rows 10 \
  --expected-database-name '<db-name>' \
  --expected-schema-name public \
  --expected-server-address '<host-from-DATABASE_URL>' \
  --expected-server-port '<port-from-DATABASE_URL>' \
  --expected-database-user '<user-from-DATABASE_URL>'
echo "EXIT=$?"
```

`refused` (exit 2) reasons to report, not force: `different-baseline-exists`
(a credited row already disagrees — reconcile manually),
`pending-deposits-present`, `wallet-row-not-unique` (run Gate 2 first),
`wallet-key-unverified`, `wallet-owner-mismatch`. Evidence to close the
BSV half of Gate 3: per-address dry-run + seeded JSON, count seeded vs
funded, and the date. EVM baselines use `seed-evm-deposit-baseline.mjs`
as before.

When finished, clear the shell secrets:

```bash
unset DATABASE_URL BSV_WALLET_SECRET EVM_WALLET_SECRET
```

## Still blocked after these scripts

Gate 0 publish, Gate 1 verifier counts, Gate 4 reserved/bot inventory,
Gate 5 envelope sweep, and Gate 6 C-1 rotation/purge remain operator
evidence. Watchers, deposit crediting, withdrawals, and trading stay off
until all gates close and a final re-audit passes.

## EVM baseline identifier and verification (both modes)

The EVM seed tool requires all five expected database identity arguments, an
explicit `--minimum-wallet-rows` floor over `evm_deposit_addresses` (`0`
allowed only when explicitly passed; assignment/key checks still apply), and
`EVM_WALLET_SECRET` locally in both dry-run and confirmed mode. Dry-run uses a
read-only repeatable-read transaction. The stored encrypted key must derive the
assigned EVM address, and the exact decimal amount must fit NUMERIC(36,18).
CLI stdout contains only dryRun/seeded/alreadySeeded booleans and row counts; errors are
sanitized. Never share credentials.

New seed keys are `sweep-seeded:{chainId}:{lowercase-address}:{asset}`; new
watcher high-water marks are `sweep:{chainId}:{lowercase-address}:{asset}`.
The asset is the canonical uppercase ledger symbol, not an ERC-20 contract
address. Legacy keys are retained for their recorded asset, not copied or
overwritten. Both legacy and scoped records for the same asset/type are an
operator reconciliation blocker. Existing legacy high-water marks remain in
use. Different asset symbols no longer collide. This does not introduce
contract-address-disambiguated token balances or an ERC-20 deposit watcher;
the watcher remains native-token only and paused. Do not seed ambiguous
same-symbol tokens. No operator gate is closed by these code changes.

Example (independently reconciled local arguments; no real database in tests):

```bash
node scripts/seed-evm-deposit-baseline.mjs \\
  --chain-id "$CHAIN_ID" --address "$DEPOSIT_ADDRESS" \\
  --user-wallet "$OWNER_WALLET" --asset "$NATIVE_ASSET" \\
  --baseline "$RECONCILED_BASELINE" --minimum-wallet-rows "$MINIMUM_WALLET_ROWS" "${DB_ARGS[@]}"
```

A confirmed write still requires separate approval and the explicit
`--confirm-seed-evm-baseline` flag. Re-run dry-run afterward to verify
`alreadySeeded=true`. Never enable any watcher as part of this procedure.
