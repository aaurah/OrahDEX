# Escrow fee recipient and refund availability (ESC-01 / ESC-02)

Scope: `OrahDEXOrderbookEscrow` as deployed for the A8/ETH pilot.
This document is the controlled procedure for two known, accepted
properties of the deployed contract. **Nothing here redeploys, patches
or reconfigures the live escrow, and no code change in this tranche
alters its bytecode.** Trading stays gated to the existing pilot caps
and allowlists.

## ESC-01 — `feeRecipient` is immutable

`feeRecipient` (and `feeBps`) are `immutable` constructor values. There
is deliberately no setter, and transferring contract ownership does not
move the fee destination (pinned by
`artifacts/orahdex-contracts/test/OrahDEXEscrowFeeRefund.test.js`).
Consequences, accepted for the pilot:

- Fees can only ever accrue to the address chosen at deployment. If that
  key is lost, fees keep accruing to it; they cannot be redirected, and
  the escrow cannot be "fixed" in place.
- If the fee recipient is (or becomes) a contract that rejects native
  coin / the quote token, every settle with a non-zero fee reverts
  atomically. Maker escrow is not at risk: orders stay active and
  cancellation refunds remain available, including while paused.

### Controlled rotation = replacement deployment, never mutation

Rotating the treasury is a replacement, executed only as a deliberate,
separately approved operation (not part of any routine publish):

1. Choose an immutable-treasury design for the replacement: a dedicated
   treasury address whose key custody is documented, verified to accept
   native coin and each quote token, and distinct from the owner,
   relayer and any compromised wallet. Prefer an EOA or a simple
   multisig with a plain `receive()`; never a contract that can start
   rejecting transfers.
2. Deploy the replacement **paused**, with the new `feeRecipient`,
   verify bytecode/source, `feeRecipient()`, `feeBps()`, `owner()` and
   `paused() == true` on-chain before authorising any relayer.
3. Halt new orders on the old escrow (owner `pause()`), let open orders
   cancel/expire on the old contract (refunds are pause-exempt), and
   reconcile every open order ID and escrow balance to zero or to an
   explicitly carried-over list. Funds are never migrated by the
   contract; makers re-open on the replacement from their own wallets.
4. Point the API config at the replacement only after step 3, keep the
   pilot caps/allowlists unchanged, run one controlled self-test fill,
   and only then unpause. Keep the old contract paused with relayers
   revoked.
5. Record old/new addresses, deployment transaction, verification
   output and the reconciliation counts in the operator log. Never
   record secret values.

Until that procedure is run, the correct response to a fee-recipient
problem is: pause, let makers cancel, do not attempt to route fees
elsewhere off-chain against escrow accounting.

## ESC-02 — push refunds can revert for a rejecting maker

`_refundRemainder`, `_sendExact` and `cancel` push funds to the maker /
counterparty / fee recipient and revert the whole transaction if the
recipient rejects a native transfer, or if a token transfer does not
deliver the exact amount (fee-on-transfer, rebasing, blocklist). This
is an availability property, not a solvency one — pinned by tests:

- Settle with a rejecting fee recipient or rejecting maker remainder
  reverts atomically: both orders stay active, escrow balances and
  `settledFills` are unchanged. No partial fill is ever recorded.
- Cancel by/for a rejecting maker reverts and the order stays active;
  the refund is delayed, never redirected or forfeited. Anyone may
  trigger cancel after expiry, but the refund still goes only to the
  maker, so a permanently rejecting maker contract can strand its own
  escrow. Makers must use wallets that accept native coin and the
  escrowed token.
- A token that starts taking a transfer fee after orders open blocks
  settle and cancel for that token atomically; exact-amount checks
  mean accounting never silently absorbs the fee.

### Recovery without breaking accounting

1. Identify the rejecting recipient / misbehaving token from the
   reverting transaction. Do not retry settles against it repeatedly.
2. If the maker can accept again (wallet setting, token fee removed,
   blocklist lifted), simply re-run cancel/settle — state was never
   mutated by the failed attempts.
3. If it cannot, pause the escrow to stop new orders, leave the
   affected orders active and fully collateralised, and treat the
   balance as a known liability in operator reconciliation. There is
   no owner sweep and no alternative-recipient refund in the deployed
   contract; inventing one off-chain would break the maker-only
   guarantee.
4. Token admission stays the preventive control: only verified,
   exact-transfer tokens may be allowlisted for pairs. Fee-on-transfer
   or rebasing tokens are unsupported by design.

### Future deployment only (not this tranche)

A future escrow version may adopt a pull pattern (credit a
`claimable[account][token]` balance on settle/cancel; recipients
withdraw separately) and/or a two-step fee-recipient rotation with a
timelock. Either change alters settlement semantics and accounting, so
it requires its own audit, tests (including rejecting-recipient and
reentrancy cases), a paused replacement deployment per ESC-01 above,
and explicit operator approval. It must never be presented as a patch
to the deployed contract.
