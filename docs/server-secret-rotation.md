# Server encryption-key rotation

The server encryption keys protect internal EVM wallet keys, the exchange hot
wallet, the BSV settlement wallet, HTLC secrets, and encrypted platform
integration credentials. Do not replace an active key until its stored rows can
still be decrypted.

## Rotation sequence

1. Preserve the old active key in its matching `_NEXT` secret.
2. Set the new key as the active key. Both values must be distinct and contain
   at least 32 bytes.
3. Run the matching sweep in dry-run mode against the intended database.
4. Review the status counts. Resolve any unreadable, invalid, or mismatched
   rows before requesting a write.
5. With explicit database approval, rerun with the confirmation flag and the
   exact expected database identity.
6. Run dry-run again. Remove the old `_NEXT` secret only after every row is
   reported under the current key and there are no unresolved rows.

The application decrypts with both active and `_NEXT` keys, but new writes use
the active key. Keep the old key available until the sweep and verification
finish.

## Wallet and HTLC sweep

The sweep defaults to read-only. It reports counts and status names, never
addresses, plaintext values, ciphertext, or keys. A confirmed run updates only
the selected role, in one transaction. It checks the expected database
identity, verifies wallet-key/address or HTLC-secret/hash consistency, uses
compare-and-swap updates, and rolls the transaction back if any row is invalid,
unreadable, mismatched, or conflicts.

Run one role at a time:

```sh
pnpm --filter @workspace/api-server run reencrypt:server-secret-role -- --role internal-evm-wallets
pnpm --filter @workspace/api-server run reencrypt:server-secret-role -- --role exchange-hot-wallet
pnpm --filter @workspace/api-server run reencrypt:server-secret-role -- --role bsv-settlement-wallet
pnpm --filter @workspace/api-server run reencrypt:server-secret-role -- --role evm-htlc-secrets
```

For writes, add
`--confirm-server-secret-reencryption`, `--expected-total` with the exact dry-run total, and provide
`--expected-database-name`, `--expected-schema-name`,
`--expected-server-address`, `--expected-server-port`, and
`--expected-database-user`. Confirm the selected database out of band before a
write; the script will not choose production automatically.

Legacy EVM wallet and hot-wallet ciphertext may require `EVM_WALLET_SECRET`.
Legacy HTLC ciphertext may require `EVM_RELAYER_KEY` or `EVM_WALLET_SECRET`.
If those are unavailable, the sweep fails visibly and leaves all rows unchanged.

## Platform integration secrets

`reencrypt-platform-secrets.mjs` handles the allowlisted encrypted integration
settings. It has its own read-only dry-run default (pass the identity arguments
to verify the target on a dry-run too), confirmation flag
`--confirm-platform-secret-reencryption`, database identity check,
`--expected-total` with the exact dry-run total, compare-and-swap writes in a
single all-or-nothing transaction, and status-only output. Any undecryptable
row, conflict or total mismatch rolls the whole sweep back — keep `_NEXT`
until a confirmed run reports `committed=true`. Run it separately from the
wallet/HTLC role sweeps.

Do not run confirmed sweeps against production until the operator has reviewed
the dry-run results and explicitly approved the database write. Never run a
sweep as part of startup, deployment, or publishing.

## Legacy plaintext HTLC/intent secrets (wipe, not rotation)

`htlc_locks.secret`/`redeem_script` and
`bsv_intent_sessions.secret`/`redeem_script` are plaintext spend material
outside every rotation sweep above. Their writers are hard-disabled (bridge
create returns 503 unconditionally; `BSV_HTLC_INTENTS_ENABLED=false` in
`routes/bsvIntent.ts` and `routes/swaps.ts`), so no new plaintext is written,
but legacy rows retain it indefinitely. A database read is spend material for
any still-funded legacy lock, so these rows must be inventoried and wiped
before any trading/deposit gate closes — rotating encryption keys does
nothing for them.

`wipe-legacy-plaintext-secrets.mjs` is the operator tool. Dry-run by default
(read-only transaction, counts only — secret values are never selected, only
length-checked in SQL):

```sh
node artifacts/api-server/scripts/wipe-legacy-plaintext-secrets.mjs
```

It reports per table: `tableAbsent`, total/secret/redeem/plaintext-bearing
rows, terminal vs active (non-terminal) plaintext rows, and funded
(`funding_txid` present) plaintext rows. Review the funded count first: a
funded active lock's secret may be its only claim path, so settle or refund
funded legacy locks before wiping. A confirmed wipe sets `secret` and
`redeem_script` to `''` (both columns are `NOT NULL`, so `NULL` is not
available) for terminal rows only (`complete`/`refunded`/`expired`;
`CLAIMED`/`EXPIRED`/`REFUNDED`/`CANCELLED`), in one transaction with the
tables locked, and requires `--confirm-plaintext-secret-wipe`,
`--expected-total` with the exact dry-run plaintext-row total, and the five
`--expected-database-*` identity arguments. Active plaintext rows block the
wipe; including them requires the explicit `--include-active` plus
`--expected-active` with the exact dry-run active count, and is irreversible.
An absent table is reported and blocks a confirmed wipe unless
`--acknowledge-absent-tables` is passed (dropped/renamed ≠ never-created).
Rerun the dry-run after a wipe: it must report `total=0`. Note the wipe only
removes the live-database copy — backups, dumps, and quarantined snapshots
(see below) still hold the plaintext until they are purged under C-1.

## Not covered by any sweep: CEX and deposit-address keys

Fail-closed exclusion — there is **no rotation sweep** for:

- `cex_accounts.api_key_enc` / `api_secret_enc` / `passphrase_enc`, encrypted
  under the single `CEX_ENCRYPT_KEY` in `routes/cex.ts` (no `_NEXT` staging
  key is read); and
- `evm_deposit_addresses.encrypted_key`, encrypted under the deposit-address
  secret in `lib/depositAddresses.ts` (likewise single-key).

Rotating either key today would strand every stored row undecryptable.
**Rotation of `CEX_ENCRYPT_KEY` and the deposit-address secret is blocked
until a sweep is built** to the same standard as the role sweeps (dry-run
counts only, identity check, `--expected-total`, single all-or-nothing
transaction, decrypt-with-old/encrypt-with-new verification, and for deposit
addresses a key/address consistency check). Until then: do not change,
delete, or "refresh" either secret; if either is believed exposed, treat the
stored credentials/keys as exposed (revoke the CEX API keys at the exchange;
sweep any deposit-address funds to a fresh wallet) rather than rotating the
encryption key in place.

## Quarantined-row snapshots: retention

`operator_quarantined_rows.row_snapshot` holds verbatim JSONB copies of
quarantined rows, which can include secret-bearing columns (encrypted wallet
keys, and any plaintext column of a quarantined source row). Treat the table
as secret material: never export, print, or copy snapshots out of the
database. Retention policy: keep a snapshot only while its quarantine is
under operator review; once the source row's disposition is final (funds
confirmed zero/recovered and the row will not be restored), delete the
snapshot row in the same operator session that closes the review, and record
only the count and date. Snapshots of rows quarantined during C-1 rotation
must be deleted before C-1 is declared closed, and pre-wipe backups/dumps
containing `htlc_locks`/`bsv_intent_sessions` plaintext fall under the same
purge. There is currently no automated expiry — deletion is a manual
operator step, so check `operator_quarantined_rows` row counts (counts only)
at every operator-gate review.

## Direction warning: BSV quarantine vs rotation sweeps

The two tools use `_NEXT` in opposite directions. In the #120 rotation sweeps
(`reencrypt-server-secret-role.mjs`, `reencrypt-platform-secrets.mjs`), `_NEXT`
holds the OLD key and the active secret holds the fresh key; remove `_NEXT`
only after verification. In `quarantine-undecryptable-bsv-wallets.mjs` (#118),
`BSV_WALLET_SECRET_NEXT` holds the FRESH staged secret and is promoted to
current only after a successful confirmed run. Never copy a value from one
convention into the other.
