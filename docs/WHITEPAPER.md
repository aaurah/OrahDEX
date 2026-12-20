# OrahDEX Whitepaper

**Version:** 1.0 — 20 December 2026
**Copyright (c) 2026 Aaurah.** Distributed under the [MIT License](../LICENSE); see [NOTICE.md](../NOTICE.md) for third-party and branding notices.

> **Status notice:** OrahDEX is under active security remediation. As of this
> version, real-fund trading is **not enabled** and the platform is **not yet
> cleared as safe for real user funds**. This document describes the intended
> design and the staged rollout plan; it is not an offer, a guarantee of
> returns, or evidence that any route is live. Always verify the current
> deployment, contract addresses and operator gates before trusting funds to
> any route.

## 1. Vision

OrahDEX aims to be a decentralised, non-custodial, wallet-to-wallet Web3
peer-to-peer orderbook exchange: users keep custody of their assets in their
own wallets, sign their own orders, and settle directly against a counterparty
through audited escrow contracts — without depositing funds into a centralised
exchange account.

## 2. Design principles

1. **Non-custodial first.** The target model is wallet-signed orders with
   on-chain escrow locks. Internal-ledger balances, where they exist for
   legacy reasons, are not the pilot settlement model and must not be
   represented as wallet funds.
2. **Fail closed.** Financial mutations must refuse to run when funding,
   chain state, ownership, exact amounts or settlement cannot be verified.
   Feature flags default off; ambiguous configuration is treated as disabled
   or killed, never as enabled.
3. **Verified exits.** Even while trading is halted, users must retain a
   verified cancellation/refund path for their own escrowed funds.
4. **No fake liquidity or provenance.** Seeded, mock or virtual records must
   never be presented as funded liquidity, on-chain inscriptions or settled
   trades.
5. **Independent verification.** Code changes land through reviewed pull
   requests with CI; security claims require re-audit against the exact
   integrated revision, not against a branch or a report.

## 3. Architecture overview

- **Frontend** (`artifacts/bsv-dex`): React/TypeScript PWA; wallet connection
  and signing via external wallets; market discovery and provider quotes.
- **API server** (`artifacts/api-server`): Node.js/Express with PostgreSQL;
  signed order admission, escrow-lock verification, matching under strict
  pilot policy, operator gates and audit tooling.
- **Escrow contracts** (`artifacts/orahdex-contracts`): Ethereum orderbook
  escrow. The reviewed design restricts settlement to authorised relayers,
  supports an emergency pause that preserves maker cancellation/refunds,
  binds settlement IDs to exact fill parameters, and derives order IDs from
  maker + nonce. The settlement fee is 10 bps (0.10%) to a configured fee
  recipient; fee parameters are immutable per deployment, so treasury
  rotation requires a new, verified deployment.
- **Cloudflare Worker API** (`artifacts/orahdex-cloud-api`): a separate
  component. Its independent matcher is **disabled** for the pilot; the API
  server is the single authoritative settlement engine.
- **Preview infrastructure:** a Termux-hosted preview mirrors Main for
  testing with an empty local database and no production secrets. Preview
  availability is not production readiness.

## 4. Spot trading model (pilot)

The first real-fund stage, once operator gates close and a final re-audit
passes, is a **restricted spot-only pilot**:

- Ethereum mainnet, signed **limit** orders only, funded by verified
  on-chain escrow locks from both counterparties. No internal-ledger orders,
  no market orders, no other chains in the pilot.
- Explicit pilot envelope: finite non-zero per-order notional cap (in quote
  units), non-empty pair and user allowlists, deposit crediting and
  withdrawals off, kill switch checked at admission, matching and settlement
  preparation.
- Execution-price caps are enforced cumulatively across partial fills for
  both parties.
- Recovered EVM orders are quarantined and require signed ownership proof
  plus fresh escrow/pair/cap checks before activation.
- Expansion (more pairs, more users, deposits, withdrawals) is staged, each
  step gated on reconciliation and review. "All pairs active" is the
  long-term goal, not the launch configuration.

## 5. Disabled and deferred products

Until independently verified and explicitly enabled, the following remain
hard-disabled at handler level: creator-coin trading, options, prediction
markets, CopyVault financial mutations, liquidity add/remove against
unverified pools, paid NFT mint/marketplace actions, virtual-AMM swaps,
futures/staking/P2P fills, Lightning deposit crediting outside the signed
claim flow, and privileged ledger/treasury mutations outside the audited
emergency policy. Interface presence is not availability.

NFT/social features are off-chain records unless a real, verified on-chain
asset registry and atomic settlement exist; no inscription or provenance
claim is made without a verified transaction.

## 6. Fees

- Escrow settlement fee: 10 bps, paid on-chain to the deployment's fee
  recipient (the operator treasury wallet).
- Any displayed fee estimate must match the verified contract/backend
  configuration; a mismatch is a defect, not a marketing choice.
- Third-party swap/bridge providers charge their own fees, shown in quotes.

## 7. Security programme

OrahDEX has undergone repeated independent re-audits (December 2026). The
programme includes: signed-challenge authentication for financial mutations,
hard-disable registries for unverified money paths, strict kill-switch and
flag parsing, privileged-mutation policy with transactional audit, deposit
baseline reconciliation, operator quarantine tooling, and regression tests
for every confirmed bypass class, including sibling paths.

Known open items at this version include the C-1 historical
database-exposure incident (credential rotation, history/PR-reference/cache
cleanup and backup-repository assessment — see
[incident-dump-exposure.md](incident-dump-exposure.md)), production operator
gates (BSV row quarantine, baselines, reserved/bot inventory, envelope
sweep), a new escrow deployment signed by the operator, and a final
re-audit of the exact production revision. Trading stays off until these
close.

## 8. Roadmap (staged, gated)

1. Merge the security queue; re-audit the integrated Main revision.
2. Close operator gates; rotate credentials; complete C-1 remediation.
3. Deploy and independently verify the new escrow (authorised relayer,
   pause, fee recipient = current treasury wallet).
4. Restricted A8/ETH spot pilot: allowlisted wallets, small caps, kill
   switch tested, deposits/withdrawals off.
5. Widen pairs/users in stages with aggregate exposure limits; then
   deposits; withdrawals last.
6. Revisit deferred products (NFT atomic settlement, creator markets,
   multi-chain escrow) only with verified funding and fresh audits.
7. Additional treasury addresses for other chains (BSV, TRON, DOGE, XRP,
   LTC, SOL) after trading is live and reconciled.

## 9. Licensing and copyright

Copyright (c) 2026 Aaurah. The original OrahDEX software and documentation
are distributed under the MIT License. Third-party packages, assets and
integrations retain their own licences and terms; see
[NOTICE.md](../NOTICE.md). The MIT licence does not grant rights to
impersonate the official OrahDEX service or to access any production
system, database, keys or user data.

## 10. Disclaimer

This whitepaper is a technical description of a work in progress. It does
not constitute financial advice, a securities offering, or a promise that
any feature, pair, route or return will be available. Cryptocurrency
trading is high-risk; never trade funds you cannot afford to lose, and
never share a seed phrase or private key with anyone — including anyone
claiming to represent OrahDEX.
