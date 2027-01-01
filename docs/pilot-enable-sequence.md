# Staged pilot — config and enable sequence

State: **production pilot enabled in committed config (operator
approved 2026-12-24), escrow still paused until owner unpause.**
`[userenv.shared]` (development) keeps every enable flag `false` and
the kill switch `true`; `[userenv.production]` overrides exactly the
five enable flags. Nothing settles until the escrow is unpaused.

## Secrets precedence (learned live 2026-12-24)

`[userenv.shared]` values in `.replit` **override same-name Replit
secrets**. Setting `TRADING_ENABLED=true` etc. as secrets and
republishing changed nothing in production: readiness still reported
kill switch active, trading/escrow/matching disabled, relayer not
checked, A8/ETH route unavailable. Pilot flags therefore live in
`[userenv.production]` in this repo. Delete any same-name flag
secrets to avoid confusion; the relayer key secret
`EVM_ORDERBOOK_RELAYER_KEY` stays (it has no userenv entry).

## Pilot envelope (committed, non-secret)

- Pair allowlist: `A8/ETH` only (Ethereum mainnet, wallet-funded escrow).
- User allowlist: at most 2 distinct EVM trader wallets (committed
  config names the owner wallet
  `0xEEEB1f1e14532E81151BF01355ef237AFAD47F15` plus a second wallet;
  see `.replit` / pilot-config test for the current pair).
- Caps are quote-asset (ETH) units: per-order `0.01`, per-pair `0.01`,
  per-user `0.01`, per-wallet aggregate `0.05`, system aggregate `0.05`.
- **Code-pinned envelope (R30 T1):** those maxima live in code
  (`SPOT_PILOT_ENVELOPE`); env may only narrow or disable. Any env
  widen attempt fails closed (`SPOT_PILOT_ENVELOPE_EXCEEDED`) at
  readiness, admission, matcher and settlement. The settlement
  relayer (active plus staged `_NEXT`) must be disjoint from the
  trader allowlist: relayer-as-trader or an unknown relayer reads
  not placeable (`SPOT_PILOT_RELAYER_IS_TRADER` /
  `SPOT_PILOT_RELAYER_UNKNOWN`). An independent-seed relayer wallet
  is therefore required before the pilot can place orders under T1.
- Escrow `0x70109f4319d2c1e2220d3e938f6002c4db608e2d` (block 26699492),
  deployed **paused**; owner = fee recipient = owner wallet, fee 10 bps,
  relayer `0x1b6eE849f0336c6891f3Be11b90eb3C7d778781A`.
- `DEPOSIT_CREDITING_ENABLED=false`, `WITHDRAWALS_ENABLED=false`
  (shared, not overridden in production): wallet-to-wallet only, no
  ledger deposits or payouts in the pilot.
- Relayer key lives only in the production secret
  `EVM_ORDERBOOK_RELAYER_KEY` (operator-entered, never in repo/chat).
  The owner key never goes on the server.

## Enable sequence (operator, in order)

1. Merge the production-env PR; re-sync Replit workspace; publish.
   Verify `/api/health` ok.
2. Verify readiness with the owner wallet supplied
   (`/api/trading/readiness?symbol=A8/ETH&walletChainId=1&walletAddress=<owner>`):
   trading/escrow/matching enabled, kill switch off, escrow
   interface verified, `pilotEligible=true`, `walletEligible=true`,
   `canPlaceLimit=false`, and placeability/relayer reason
   `escrow_paused` (relayer readiness is only checked after the escrow
   unpauses). No-wallet and non-allowlisted-wallet readiness must also
   report `canPlaceLimit=false`. Public provider-swap execution must
   return `503 PROVIDER_SWAP_EXECUTION_DISABLED` without creating an
   order; quotes/status remain read-only comparison surfaces.
3. Owner unpauses escrow (owner-signed transaction, separate step).
4. Re-verify readiness: `relayerGasReady=true`, A8/ETH route
   available, owner-wallet `canPlaceLimit=true`, and wrong-pair,
   wrong-wallet and over-cap preflight all reject before any lock.
   Readiness does not check order size (`orderSizeChecked=false`).
5. First trade: one small A8/ETH limit order from the owner wallet,
   inside the 0.01 ETH cap; verify lock, match, settlement, fee to
   owner wallet, and refund path on a cancelled order.
6. Kill-switch drill: flip `[userenv.production]`
   `TRADING_KILL_SWITCH` to `"true"`, publish, verify trading halts;
   only then flip back to `"false"` and republish to resume.
   (A same-name secret will not override userenv — see above.)

## Halt / rollback

- Emergency: `[userenv.production]` `TRADING_KILL_SWITCH="true"` +
  publish halts spot trading, deposit crediting, withdrawals and
  recovery discovery/activation. Public provider-swap execution stays
  separately hard-disabled in code. Owner can also re-pause escrow
  immediately on-chain. Signed Stripe paid-order fulfilment is a
  separate provider surface and is not halted by this switch.
- Full rollback: remove the five `[userenv.production]` overrides
  (shared flags-off/kill-on apply again), republish. Caps/allowlists
  may stay; they only restrict.
- Widening (more pairs/users, higher caps, deposits, withdrawals) is a
  separate reviewed change after pilot evidence, never a flag flip.

## Deployed build identity (audit gap, 29 Dec 2026)

Set `BUILD_COMMIT_SHA` (public commit SHA only, never a secret) in the
production environment at publish time. Verify after publish:
`GET /api/version` and `GET /api/health` must report `build.commit`
equal to the approved Main commit; `build.configured=false` means the
deployed revision is unproven and the publish must not be called verified.
