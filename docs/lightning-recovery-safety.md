# F-09 / F-10 recovery safety contract

Review only. This change does not authorize deployment or trading. All existing
readiness flags retain their default-off semantics.

## Lightning

The existing invoice GET endpoint (including the historical double-mounted
`/api/lightning/lightning/invoice/:rHash`) reads invoice and LND status only.
`settled` describes the payment; `credited` describes the new atomic ledger claim.

For a pending invoice, the owner requests a single-use wallet challenge
(`POST /api/wallet-request/challenge`, resource `financial-action`, method
`POST`, context `{ action: "lightning.claim", rHash }`, lowercase 64 hex hash,
and walletAddress). Send the returned challenge ID and wallet signature in
the existing wallet proof headers to `POST /api/lightning/lightning/invoice/:rHash/claim`
with `{ walletAddress }`. Credit is blocked unless deposit crediting is enabled
and the kill switch is off. Amount must match paid sats exactly, and the
invoice row and ledger are committed in one transaction. Retry with a
fresh signature after an uncertain response; a credited invoice cannot
credit again.

Legacy `settled` rows are ambiguous due to the old two-transaction behavior.
They require independent reconciliation, not automatic replay. Non-EVM
legacy invoice owners require manual reconciliation because legacy Base58
addresses were lowercased; new invoice creation is EVM-only until a verified
non-EVM claim path exists. No old invoices are migrated by this change.

## EVM order recovery

Request a wallet challenge with action `orders.recover-evm`, context
`{ action: "orders.recover-evm", lockTxHash: "" }` (or the exact lowercase
lock hash), and send signed headers to `POST /api/orders/recover-evm` with
walletAddress and optional lockTxHash. Discovery writes only quarantined
orders and never activates them. Previously admitted orders and in-flight
proofs are preserved; legacy unprotected recovered open rows are quarantined
when rediscovered without execution evidence.

Activation is a separate explicit request to the same endpoint:
`{ walletAddress, lockTxHash, activateOrderKey }`. Its signed context is
`{ action: "orders.activate-recovered-evm", lockTxHash, orderKey }` with exact
lowercase hashes. The existing row must be quarantined; current verified
escrow, expiry, Ethereum pair support, active market, allowlists, notional
caps and trading flag/kill-switch checks are required. A compare-and-swap
promotes only an unchanged quarantined record; no new lock or chain
transaction is issued. Verified cancellation/refund remains reachable.

The independent Cloudflare Worker recovery route fails closed until it
implements equivalent signed quarantine/activation. The preview proxy
must not be used to bypass that block. This branch adds no activation UI;
mobile discovery uses signed authorization and displays its quarantine status.

## Test and operational notes

No production database or on-chain transaction is used in the regression
tests. Existing historically recovered open orders need a separate
read-only reconciliation before any release. No watcher or trading flag
is enabled by this patch.
