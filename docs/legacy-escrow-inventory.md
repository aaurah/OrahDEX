# Legacy escrow inventory and quarantine (E08 / R04)

Status: procedure only. Trading stays disabled until every item below is
evidenced by the operator and a final re-audit passes. Counts, public
addresses and dates only — never secret values.

## Rules in code

- Only the currently configured escrow (`EVM_ORDERBOOK_ESCROW_ETH`)
  can enter matching/settlement, and only with mandatory identity pins:
  `EVM_ORDERBOOK_ESCROW_RUNTIME_CODE_HASH`,
  `EVM_ORDERBOOK_FEE_RECIPIENT` (fresh treasury) and
  `EVM_ORDERBOOK_ESCROW_OWNER` must all be configured and match the
  deployed contract, with fee exactly 10 bps. Missing pins fail closed
  for matching; read/recovery inspection remains possible.
- Historical escrows listed in `EVM_ORDERBOOK_LEGACY_ESCROW_ADDRESSES`
  are cancellation-only: they can prove a maker refund, never matching.
  A malformed entry in that list fails closed.
- Legacy recovered order rows (`evm-recovered:<key>` without the
  `evm-recovered-activated:<key>` nonce from signed activation) are
  excluded from matcher candidate selection and from the matcher claim,
  even if a legacy row still has status `open`.

## Operator inventory (before any pilot)

For each historical escrow deployment, record:

1. Public contract address, deployment block, owner, fee recipient, fee bps.
2. Runtime bytecode hash and whether it is the reviewed relayer/pause
   contract or a legacy anyone-can-settle contract.
3. Count of orders still active on-chain, total remaining escrow per
   token (public chain data), and count already cancelled/refunded.
4. Count of matching DB order rows by status, including
   `recovery_quarantined` and any legacy `open` recovered rows.
5. Disposition per active order: maker cancels on-chain (preferred),
   signed activation into quarantine review, or unresolved liability
   recorded with owner and date. No legacy order is auto-migrated into
   the new escrow or matched.
6. Confirmation that the legacy address is in
   `EVM_ORDERBOOK_LEGACY_ESCROW_ADDRESSES` (cancellation-only) and is
   NOT the configured matching escrow.

Completion evidence: inventory table with counts above, dated, plus a
read-only verifier run showing zero legacy recovered rows are matchable
and zero active legacy obligations are unaccounted for.
