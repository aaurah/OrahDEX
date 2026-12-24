# Staged pilot — config and enable sequence

State: **prepared, not enabled.** Committed `.replit` config carries the
pilot envelope with every enable flag `false` and the kill switch `true`.
Nothing trades until the operator completes the sequence below.

## Pilot envelope (committed, non-secret)

- Pair allowlist: `A8/ETH` only (Ethereum mainnet, wallet-funded escrow).
- User allowlist: owner wallet
  `0xEEEB1f1e14532E81151BF01355ef237AFAD47F15` only.
- Caps are quote-asset (ETH) units: per-order `0.01`, per-pair `0.01`,
  per-user `0.01`, per-wallet aggregate `0.05`, system aggregate `0.05`.
- Escrow `0x70109f4319d2c1e2220d3e938f6002c4db608e2d` (block 26699492),
  deployed **paused**; owner = fee recipient = owner wallet, fee 10 bps,
  relayer `0x1b6eE849f0336c6891f3Be11b90eb3C7d778781A`.
- `DEPOSIT_CREDITING_ENABLED=false`, `WITHDRAWALS_ENABLED=false`:
  wallet-to-wallet only, no ledger deposits or payouts in the pilot.
- Relayer key lives only in the production secret
  `EVM_ORDERBOOK_RELAYER_KEY` (operator-entered, never in repo/chat).
  The owner key never goes on the server.

## Enable sequence (operator, in order, separate approval)

1. Publish current Main; verify `/api/health` ok and escrow/matching
   flags still `false` in production.
2. Verify on-chain: escrow `paused=true`, owner/fee recipient/feeBps/
   relayer and runtime code hash match `.replit` pins.
3. Set production env (Replit secrets/config, not repo):
   `EVM_ORDERBOOK_ESCROW_ENABLED=true`,
   `EVM_ORDERBOOK_MATCHING_ENABLED=true`,
   `EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED=true`,
   `TRADING_ENABLED=true`, `TRADING_KILL_SWITCH=false`.
   Caps/allowlists/deposit/withdrawal values stay exactly as committed.
4. Restart/republish; verify pilot decision admits only A8/ETH +
   allowlisted wallet and rejects everything else.
5. Owner unpauses escrow (owner-signed transaction, separate step).
6. First trade: one small A8/ETH limit order from the owner wallet,
   inside the 0.01 ETH cap; verify lock, match, settlement, fee to
   owner wallet, and refund path on a cancelled order.
7. Kill-switch drill: set `TRADING_KILL_SWITCH=true`, restart, verify
   trading halts; only then set back to `false` to resume.

## Halt / rollback

- Emergency: `TRADING_KILL_SWITCH=true` + restart halts trading,
  matching and settlement admission. Owner can also re-pause escrow.
- Full rollback: kill switch `true`, `TRADING_ENABLED=false`,
  escrow/matching `false`, republish. Caps/allowlists may stay; they
  only restrict.
- Widening (more pairs/users, higher caps, deposits, withdrawals) is a
  separate reviewed change after pilot evidence, never a flag flip.
