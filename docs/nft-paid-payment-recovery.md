# Paid NFT payment recovery and refund procedure (NFT02)

Paid NFT mint/marketplace settlement is hard-disabled
(`PAID_NFT_DISABLED`, no env re-enable) until settlement is atomic and
backed by a verified on-chain asset registry. This procedure covers
payments made **before** the disable, or sent despite it.

## Two cases

1. **Recorded payment, lost response** — the mint/sale row exists.
   The signed recovery retry returns the original result idempotently
   (`idempotent: true`); no second payment is taken and no new funds
   are required to retry. Retrieval is signer-bound (the challenge
   binds actor + payment tx hash, and the recorded row must name that
   actor) and runs ahead of the paid/spot-only hard stops, since it is
   read-only; a retry with no matching recorded row is a new paid
   action and still refuses `503 PAID_NFT_DISABLED`.
2. **Unrecorded payment** — funds moved on-chain but no mint/sale row
   was committed (crash, sold-out race, signature rejection after
   payment). There is **no automatic delivery or refund**: the payment
   went wallet-to-wallet, so only the recipient can return it. These
   cases are reconciled manually per below. Never re-enable paid
   flows to "fix" them.

## Operator reconciliation (unrecorded payments)

1. Collect from the payer: tx hash, chain, payer address, intended
   listing/mint, amount. Never ask for seed phrases or private keys.
2. Verify on-chain: tx confirmed at the chain's required depth,
   sender = payer, recipient = seller/creator, value matches the
   listed price, timestamp within the sale window.
3. Check the database for any matching row (`post_mints.tx_hash`,
   `nft_activity` sale rows, listing status). If a row exists, use
   case 1 — do not refund a delivered purchase.
4. If no delivery occurred, contact the recipient with the verified
   evidence and request a refund tx to the payer's original address
   for the full amount. Record the refund tx hash against the case.
5. If the recipient refuses or is unreachable, record the case as an
   unresolved liability with amounts and dates; do not credit internal
   ledger balances as compensation (that creates unbacked liabilities).
6. Close the case only with either a delivery record or a refund tx
   hash. Report open-case counts (not addresses) in operator gates.

## Prevention

- Frontend persists the pending tx hash before broadcast and offers
  recovery retry without a balance check.
- Backend preflight runs before any wallet payment; paid actions now
  refuse with `503 PAID_NFT_DISABLED` before payment.
- Re-enabling requires atomic settlement (escrow/contract) plus a
  verified asset registry, reviewed in a new PR — not a flag flip.
