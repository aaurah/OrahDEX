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
