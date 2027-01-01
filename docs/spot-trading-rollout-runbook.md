# Spot trading staged rollout runbook (Tranche 3B)

> **Precedence:** Where historical rollout documentation conflicts with [spot-only readiness](spot-only-readiness.md), the stricter current security controls govern. No document independently authorises real-fund activation. Historical ledger deposit/withdrawal stages and provider-swap descriptions below are superseded unless re-approved against current readiness.

Status at introduction: **trading stays OFF.** This document describes the
flags and the only approved sequence for turning spot trading on. Nothing
here authorises enabling anything by itself — each stage needs its own
explicit operator decision, and the operator gates (production verifier
counts, quarantine/baselines, reserved/bot inventory, C-1 rotation dates)
must be evidenced first. OrahDEX is not safe for real user funds until
those gates close, regardless of flag state.

## Flags (all default OFF, fail-closed)

Only the exact value `true` enables a capability. Unset, `false`, `1`,
`TRUE`, `yes` — all mean off. Implementation:
`artifacts/api-server/src/lib/spotTradingFlags.mjs`, mounted ahead of every
router in `artifacts/api-server/src/routes/index.ts`, with handler-level
re-checks in `orders.ts`, `withdrawals.ts`, `deposit.ts`, and the deposit
watcher credit functions.

| Env var | Default | Gates |
|---|---|---|
| `TRADING_ENABLED` | off | `POST /orders`, advanced-order entry, order retry, `POST /orders/recover-evm` (discovery and activation), `POST /trade/exchange(/advanced)`, `POST /swap` (internal), `POST /universal-liquidity/execute` |
| `DEPOSIT_CREDITING_ENABLED` | off | `POST /deposit/verify`, `/deposit/sweep-wallet`, `/deposit/bsv-verify`, `/deposit/solana-verify`, `POST /trade/wallet/settle`, Lightning invoice creation, watcher ledger credits |
| `WITHDRAWALS_ENABLED` | off | `POST /withdrawals`, `POST /withdraw`, admin withdrawal retry, admin retry-pending, withdrawal status → `processing`/`completed`, Lightning withdraw |
| `TRADING_KILL_SWITCH` | off | `true` blocks **all three** capabilities whatever their flags say |

Blocked requests return `503` with a stable code
(`SPOT_TRADING_DISABLED`, `DEPOSIT_CREDITING_DISABLED`,
`WITHDRAWALS_DISABLED`, `SPOT_KILL_SWITCH_ACTIVE`) before any handler,
nonce consumption, or ledger write.

Deliberately **not** gated, so users can always unwind: order
cancellation (`DELETE /orders/:id`), withdrawal cancellation/refund
(status → `cancelled`), challenge issuance, and all reads.

Flags are an additional gate only. They never resurrect hard-disabled
paths: CR-1 futures/staking/LP/P2P stay handler-disabled, the removed
exchange-deposit endpoints still return `410` even with
`DEPOSIT_CREDITING_ENABLED=true`, internal reference-price swaps stay
`503`, and the deposit watchers stay paused. Re-enabling any of those
needs its own reviewed change.

## Re-audit 15 A1 hard-disabled surfaces

Creator-coin trade (`POST /social/creators/:address/trade` + its challenge),
liquidity add (`POST /liquidity` + add challenge), options order/exercise,
prediction bet/claim, and CopyVault deposit/withdraw/trade/sync-price are
**hard-disabled in code** (`artifacts/api-server/src/lib/unverifiedMoneyPaths.mjs`,
gate mounted ahead of the spot-flag gate, handler-level guards, and
service-layer guards in `ledger.addLiquidity`, the copy orchestrator, the
options debit/credit helpers, and financial-action challenge issuance).
Their funding is unproven — virtual bonding-curve reserves, seeded
prediction pool float, unbacked/non-atomic options exercise, unproven
CopyVault NAV — so no flag, kill-switch state, or cap re-enables them;
blocked requests return `503` with a stable `*_DISABLED` code before any
nonce consumption or ledger write. Trading readiness reports them under
`unverifiedPaths`, and the operator-gates panel lists them hard-disabled.

Two authenticated, reconciled exits stay reachable, including under the
kill switch: liquidity removal (`DELETE /liquidity/:positionId`, returns
exactly the amounts debited atomically at add time) and options-order
cancel (`POST /options/cancel/:orderId`, refunds collateral that was
debited and committed before the order row existed). Creator sells,
options exercise, prediction claims, and CopyVault withdrawals credit
from unproven value, so existing holdings/positions/stakes/shares need
operator reconciliation before any payout path is restored. Re-enabling
any A1 surface requires its own reviewed change proving funding/backing
and atomicity — never an env flip.

Public provider-swap execution (LetsExchange/ChangeNOW/etc. via
`/swap/execute`, `/buy/execute`, `/letsexchange/exchange` and
`/external-swap/execute`) is **hard-disabled in code** with
`503 PROVIDER_SWAP_EXECUTION_DISABLED`, before provider calls, deposit
address creation, DB writes or nonce consumption. No env flag or pilot
state re-enables it. Quotes, estimates, catalogues and existing-order
status remain available and are not orderbook depth. Re-enabling public
provider execution requires a separate reviewed PR proving exact-route
authorisation, caps/allowlists, idempotent recovery, settlement and
refund paths together, followed by re-audit.

Signed Stripe paid-order fulfilment is a separate provider-creation
surface and is not halted by the public provider-swap hard disable; do
not describe the kill switch as halting every provider interaction while
that surface remains live.

## Order-entry safety checks (when trading is on)

Every `POST /orders` must pass, in order, before any funding lock:

1. `TRADING_ENABLED=true` and kill switch off (central gate + handler).
2. Signed intent: external EVM/BSV/Solana wallets must sign the canonical
   order message (nonce single-use, expiry enforced); reserved ledger
   identities and unsupported wallet formats are rejected.
3. Server-priced pair: an active, enabled market row matching the symbol
   base/quote with a positive server `lastPrice`
   (`PAIR_NOT_PRICED` / `PAIR_NOT_ENABLED` otherwise).
4. Rollout allowlists + notional caps (below), priced from the signed
   limit/stop price or the server market price — never a client valuation.
5. Funding lock (`verifyAndLockFunding` / verified Ethereum escrow lock)
   before the order row exists; settlement is ledger/escrow backed.

## Limits config

Per-order notional caps in quote-asset units, exact-decimal arithmetic.
Layers combine by **minimum** (overrides can only tighten):

**Code-pinned pilot envelope (R30 T1):** the maximum envelope lives in
code (`SPOT_PILOT_ENVELOPE` in `spotTradingFlags.mjs`), not env:
A8/ETH only, per-order cap at most `0.01` ETH, per-wallet and system
aggregate caps at most `0.05` ETH, at most 2 distinct EVM trader
wallets, and the settlement relayer (active plus staged `_NEXT`) must
be disjoint from the trader allowlist. Env may only narrow (lower
caps, fewer wallets) or disable. Any env widen attempt — another pair,
a cap above the ceiling, `0`/unlimited, empty allowlists, a third or
non-EVM wallet, an override for a non-pilot pair/wallet, missing
aggregate caps — fails closed with `SPOT_PILOT_ENVELOPE_EXCEEDED` at
readiness, admission, matcher and settlement; it is never
clamped-and-traded. An unknown relayer fails closed
(`SPOT_PILOT_RELAYER_UNKNOWN`); a relayer that is also a trader fails
closed (`SPOT_PILOT_RELAYER_IS_TRADER`, readiness `canPlaceLimit=false`).
Widening beyond the envelope requires a reviewed code change to the
envelope itself, never an env flip.

| Env var | Meaning (narrowing only) |
|---|---|
| `SPOT_MAX_ORDER_NOTIONAL` | Per-order cap, explicit, `0 < cap ≤ 0.01` |
| `SPOT_PER_PAIR_MAX_ORDER_NOTIONAL` | `A8/ETH=0.005` (pilot pair only, `≤ 0.01`) |
| `SPOT_PER_USER_MAX_ORDER_NOTIONAL` | `0xabc…=0.005` (allowlisted wallet only, `≤ 0.01`) |
| `SPOT_TRADING_PAIR_ALLOWLIST` | `A8/ETH` only; empty fails closed |
| `SPOT_TRADING_USER_ALLOWLIST` | 1–2 distinct EVM wallets; empty fails closed |
| `SPOT_MAX_WALLET_AGGREGATE_NOTIONAL` | Required, `0 < cap ≤ 0.05` |
| `SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL` | Required, `0 < cap ≤ 0.05` |

Malformed limit config fails closed (`SPOT_LIMIT_CONFIG_INVALID`): a typo
must never silently drop a cap mid-rollout. Exceeding a cap returns `403`
`SPOT_ORDER_LIMIT_EXCEEDED`; outside an allowlist returns `403`
`PAIR_NOT_IN_ROLLOUT` / `USER_NOT_IN_ROLLOUT`.

The cap is also an **execution cap** (re-audit 15 A4): entry valuation
(limit/last price) does not bound a sell or market fill, so the matcher
re-applies the cap on the actual fill price, cumulatively per order
across partial fills (prior executed notional is persisted in
`orders.total`), for both parties, truncating or skipping fills that
would exceed it. Legacy partially-filled orders whose `total` still
holds the entry valuation over-count prior execution and may need
cancel/replace after a cap is introduced or lowered.

Kill-switch parsing is fail-closed (A6): only unset or exactly
`TRADING_KILL_SWITCH=false` means off; `true` or any ambiguous value
(`TRUE`, `1`, `yes`, whitespace, …) halts trading, deposit crediting,
withdrawals **and** privileged ledger mutations. Readiness reports
`spotFlags.killSwitch.ambiguous` when the value is misspelled.

Privileged ledger mutations (exchange/admin mint-burn, ledger-adjust,
balance-adjust, ledger wipe, seeded-pool reclaim) are default-off
behind `PRIVILEGED_LEDGER_MUTATIONS_ENABLED=true` (emergency only,
then off again), require the owner admin session as before plus a
per-request `confirmPrivilegedLedgerMutation: "PRIVILEGED_LEDGER_MUTATION"`
and a reason, and write the audit row (`mint_burn_log`, with admin
principal) in the same transaction as the balance change.

Current flag/limit state is visible (counts only, no wallet lists) at
`GET /api/trading/readiness?symbol=BTC/USDT` under `spotFlags`.
Readiness `routeAvailable` is route-only evidence; `canPlaceLimit` is
strictly pilot-, pair- and supplied-wallet-bound and still reports
`placeability.orderSizeChecked=false`. Preflight and order entry remain
authoritative for order-size caps, signature and funding lock.

## Stage 0 — Preview simulated (current)

- Preview deployment only (orahweb), empty preview database, no
  production secrets.
- All three flags off, kill switch off. Verify: order/deposit/withdrawal
  mutations return the `503` codes above; readiness shows
  `spotFlags.capabilities.*.allowed=false`; CR-1 routes still `503`.
- Simulated/paper surfaces (Genesis virtual AMM) may run; they are not
  real liquidity and must stay labelled simulated.
- Exit criteria: full api-server suite green, typecheck clean, this
  runbook reviewed. No real funds at any point in this stage.

## Stage 1 — Production limited

Preconditions: operator gates evidenced (verifier counts recorded,
quarantine/baselines done, reserved/bot inventory recorded, C-1 rotation
dates recorded); re-audit of the exact production build; explicit
operator approval naming this stage.

1. Set limits first, flags last, inside the code-pinned envelope:
   `SPOT_TRADING_PAIR_ALLOWLIST=A8/ETH`,
   `SPOT_TRADING_USER_ALLOWLIST` = at most 2 operator/test EVM wallets
   (neither may be the relayer),
   `SPOT_MAX_ORDER_NOTIONAL` ≤ `0.01`, aggregates ≤ `0.05`,
   per-pair/per-user overrides only to tighten.
   `TRADING_KILL_SWITCH=false`.
2. Enable in this order, verifying readiness after each restart:
   `WITHDRAWALS_ENABLED=true` (exit path first, test a small withdrawal
   end-to-end), then `DEPOSIT_CREDITING_ENABLED=true` **only if** a
   verified crediting path has been separately re-enabled (the removed
   endpoints stay `410` otherwise), then `TRADING_ENABLED=true`.
3. Place small signed orders on allowlisted pairs; confirm funding lock,
   fill settlement, ledger balances, and cancellation all reconcile.
4. Watch error rates, settlement failures, and ledger-vs-chain balances
   for an agreed soak period before widening anything.
5. Widening beyond the code-pinned envelope (more pairs/users, higher
   caps) is not an env change: it requires a reviewed code change to
   `SPOT_PILOT_ENVELOPE` after pilot evidence and re-audit. Within the
   envelope, narrow/relax toward the ceiling one change at a time,
   each with a readiness check.

## Stage 2 — Production full

Preconditions: Stage 1 soak clean, reconciliation proven, explicit
operator approval naming this stage.

1. Stage 2 cannot be reached by env: clearing allowlists or raising
   caps past the ceiling fails closed (`SPOT_PILOT_ENVELOPE_EXCEEDED`).
   It requires a reviewed code change widening `SPOT_PILOT_ENVELOPE`
   (or replacing the pilot gate) after re-audit, then env set inside
   the new envelope.
2. Keep a finite cap; `0` (unlimited) is refused by the envelope.
3. Keep per-pair overrides on thin/volatile pairs.
4. CR-1 futures/staking/LP/P2P remain hard-disabled. Full spot rollout
   does not enable them.

## Emergency stop / rollback

- Halt everything now: `TRADING_KILL_SWITCH=true` + restart. Trading,
  deposit crediting and withdrawals all return
  `503 SPOT_KILL_SWITCH_ACTIVE`; cancels/refunds/reads stay up.
- Allow exits only: kill switch off, `TRADING_ENABLED=false`,
  `DEPOSIT_CREDITING_ENABLED=false`, `WITHDRAWALS_ENABLED=true`.
- Full rollback: all three flags `false` (the default), kill switch
  `false`. No code change or redeploy of older builds is needed; env
  state is the rollback.
- After any halt: reconcile open orders/locks and pending withdrawals
  before re-enabling; record what happened and the flag timeline.

## Deferred / not in this tranche

- Daily/aggregate (not just per-order) volume caps per user/pair.
- Deposit/withdrawal amount caps per asset (flags + existing rate limits
  apply today).
- Lightning invoice-claim credit on the status read for invoices created
  before the flag was turned off.
- Any re-enable of CR-1, removed deposit endpoints, internal swaps, or
  watchers — each needs its own tranche and re-audit.
