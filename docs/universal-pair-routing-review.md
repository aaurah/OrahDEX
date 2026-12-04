# Multi-chain pair routing — development review

## Status

This is a **partial implementation**, not a production-ready universal execution
engine. It adds exact-chain route discovery, a review UI, targeted financial
safety fixes and a narrow direct Ethereum AMM execution adapter. It does not
activate cross-chain settlement, new escrow networks or provider-deposit execution.

No production deployment, release, GitHub push, contract deployment, wallet
signature, real-fund transaction, production database query/write, global escrow
rescan, or matcher activation was performed for this change.

## Implemented

- `GET /api/trading/routes/assets`: merges the existing canonical asset catalog
  and EVM token/native registries. Identities include the network and token
  contract; duplicate identities with conflicting decimals are excluded. Assets
  are labelled `configured`, **not** on-chain verified or tradable.
- `POST /api/trading/routes`: evaluates an exact source/destination pair and
  atomic integer input. It independently reports funded-limit, market/LI.FI,
  AMM, and optional provider-deposit quote capabilities and blockers. It is a
  read-only discovery endpoint: no reservations, orders, signatures or sends.
- Eligible existing Ethereum escrow markets link to their existing Trade flow.
  Both directions are discovered, but Trade still determines Buy/Sell and repeats
  authorization, funding, gas, contract, and price checks. Discovery does not
  promise a counterparty, executable market price, or immediate fill.
- Native ETH-to-USDC/USDT/DAI/WBTC market swaps have a direct Ethereum Uniswap V2
  adapter. It requires a current direct pool, positive real reserves, exact
  router/factory/WETH identities, on-chain token decimals and a fresh block.
  Unsupported transfer behaviors are not promoted from the general token
  registry. The client rebuilds calldata locally with a fixed router, exact
  native value, output token, minimum output, recipient and on-chain deadline.
  It requires separate in-app consent and wallet authorization, checks the live
  signer/network, budgets padded gas against the native balance, and does not
  switch chains or retry through another wallet. Submitted hashes are retained
  in the existing pending-transaction store. Success requires a successful
  matching receipt, two confirmations and sufficient Transfer evidence to the
  selected recipient. Timeout/ambiguous outcomes do not become fills.
- The existing Exchange page has a searchable exact-chain route explorer.
  Changing pair, input, wallet, provider or network invalidates prior results.
  Delayed responses for an old pair cannot enable the newly selected pair.
- LI.FI explicit chain selection no longer falls back to a token's primary
  network. Decimal-to-atomic conversion uses bounded integer arithmetic.
  Provider quote validation checks both assets' chains/contracts/decimals,
  exact input, sender, recipient, minimum output, transaction chain and native
  value. Missing/altered evidence rejects the quote.
- The legacy LI.FI registry-support response no longer claims two token-list
  entries prove a supported executable pair. Route-comparison results explicitly
  carry `executionReady: false`; display numbers are not execution amounts.
- Settlement intents lock the quote row before reserving it, refuse reuse under
  another idempotency key, validate integer amounts and expiry, and bind refund
  and recipient networks to the quoted assets. Existing signed authorization
  continues to include both recipient/refund addresses and all quote terms.

## Source audit and route boundaries

| Area | Observed implementation | Decision in the new discovery path |
| --- | --- | --- |
| Ethereum orderbook | Existing mainnet orderbook contract, exact-amount helpers, signed order intents, confirmed lock verification, cancellation/recovery and runtime relayer gates | Expose existing funded-limit entry only after current readiness and exact identity checks. Do not enable the matcher. |
| Other EVM orderbooks | Chain/contract configuration is broader than verified orderbook lifecycle support | Keep blocked; deployment metadata alone is insufficient. |
| AMMs | Existing standalone Swap code, legacy chain router configuration, and a separate Orah AMM testnet manifest | Added a separate explicit native-ETH/direct-pool adapter for four approved output contracts. Existing Swap and orderbook flows are unchanged. Other chains, token inputs, wrapped-native conversion and multi-hop AMM paths remain blocked here. |
| LI.FI | Existing live quote client with symbol defaults and previously floating-point amounts | Harden quote terms, but do not treat opaque router calldata as verified recipient-bound settlement. |
| ChangeNOW / SimpleSwap / LetsExchange | Existing exact-network quote sampling and disabled universal execution endpoint | Preserve amount-specific read-only quotes, credential/capability reasons and custody labels. Provider deposits are not atomic orderbook liquidity. |
| 0x / 1inch / Jupiter / THORChain / Changelly | Existing provider registry lists verification/credential or adapter gaps | No new execution permission inferred from a provider name or credential. |
| UTXO / other non-EVM | Wallet and asset catalogs are broader than complete funding, atomic settlement and refund adapters | Remain discoverable where catalogued, but do not advertise an executable wallet-orderbook route. |
| Wallets | Reown/AppKit live connections, imported/passkey wallets, and separate network connections | Discovery uses connection hints only. Existing execution code remains the signer/ownership boundary. No encryption or passkey code changed. |
| Cloudflare / Termux | Separate Worker orderbook/storage ownership and external backend boundary | No Worker routing, Termux backend, deployment settings or database migration changed. External Termux execution was not tested. |

## P0-related safety work and limits

1. **Exact amounts:** executable quote terms retain raw atomic strings. Reject
   malformed, exponential, oversized and overprecision inputs rather than
   rounding or guessing.
2. **Atomic quote reservations:** the quote-row transaction lock serializes
   cooperating callers across processes. The second settlement lookup rejects
   a second idempotency key. The existing state machine still forbids creating
   another provider order after an ambiguous commit.
3. **Recipient binding:** check quote sender/destination terms and bind settlement
   authorization to exact chain-qualified assets and recipient/refund addresses.
   This is **not** a claim that arbitrary provider calldata was audited.
4. **No accidental enablement:** the universal execution endpoint stays disabled.
   Provider registry support, a quote, a wallet balance or a deployed generic
   escrow does not grant execution.
5. **AMM value and recipient protection:** the new native-input adapter never
   grants allowances or credits an internal ledger. Input/minimum output use
   integer units, router calldata is rebuilt locally, and the actual Uniswap
   contract atomically updates pool reserves and enforces recipient, deadline
   and minimum-output terms. This is not a new database-backed matching engine.

The audit found that the legacy chain router table contains an Ethereum router
string missing its last hex character and reuses router fallbacks across several
chains. The new adapter deliberately does not inherit those fallbacks. Its
Ethereum router and factory were checked against the official
[Uniswap v2 deployments](https://developers.uniswap.org/docs/protocols/v2/deployments).
This change does not certify or broadly rewrite the untouched legacy router table.

The historical audit's generic-relayer arbitrary-recipient contract concern,
cross-chain two-leg contract atomicity, public-history exposure/rotation work,
chain-scoped legacy ledger migration, and untouched legacy execution paths are
not resolved by this patch. They must not be described as cleared.

## Actual verification

- API regression suite: **295 passed**.
- Frontend unit regression suite: **128 passed**.
- Browser regression suite: **23 passed** (six new route-explorer checks and
  17 existing order-readiness checks). Route explorer checks cover desktop (1280px) and
  mobile (390px), using mocked responses with outbound third-party requests
  blocked. Checks cover exact input, eligible limit links, unsupported cross-chain
  routes, invalidated results, mismatched-pair responses and the distinct market
  swap review action.
- Existing desktop/mobile order-readiness browser regression checks: 17 passed.
- Backend and frontend TypeScript checks passed.
- Backend and frontend builds passed.
- Anonymous built-page screenshot: the new panel rendered. The API workflow
  was intentionally left stopped rather than starting financial background
  workers; the page correctly displayed catalog-unavailable and disabled its
  route check. Successful interactive behavior was verified in isolated browser
  fixtures, not against a live development backend.
- Quote/provider integrations and settlement-journal tests use fixtures/mocks.
  No live provider quote or blockchain settlement was certified by these tests.
- AMM read/transaction/receipt integrations are mocked. Tests exercise correct
  calldata and receipt evidence, wrong router/RPC/pool/token/recipient rejection,
  slippage/expiry checks, consent refusal, insufficient gas, Reown live-chain
  checks without raw `eth_accounts`, no connector fallback and pending-hash
  retention on receipt timeout. No real wallet or RPC send method is invoked.
- A transaction-lock SQL fixture is not a multi-process PostgreSQL stress test.
  Database-backed concurrent reservation tests remain a review blocker before
  enabling universal settlement intents.
- No funded testnet lifecycle was run. Existing testnet deployment records are
  not evidence of a working pool/orderbook or of ABI compatibility.

Reproducible commands:

```sh
pnpm --filter @workspace/api-server test
cd artifacts/bsv-dex
node --test test/*.test.mjs
pnpm exec playwright test test/e2e/pair-routes.spec.ts
pnpm exec playwright test test/e2e/trading-readiness.spec.ts
```

## Remaining blockers to universal execution

- Broader chain-specific same-chain AMM quote-to-execution adapters with verified
  router/pool identities, token behavior, recipient-bound calldata, fresh quotes,
  exact finite approvals, balance/gas budgets and confirmed output verification.
  The implemented native-input Ethereum path does not generalize automatically
  to ERC-20 inputs, other networks, token transfer behaviors or routing protocols.
- Cross-chain providers need durable authorization, idempotent order creation,
  ambiguous-send recovery, recipient/refund binding, confirmation provenance and
  independently tested refund paths for each chain combination.
- Atomic UTXO/HTLC routes need verified wallet funding, chain-specific scripts,
  both-leg/time-lock safety and recovery. A generic Solidity escrow is not a
  substitute.
- A provider quote expiry must be verified; a locally generated timestamp is not
  a provider execution guarantee. Additional native bridge fees require separate
  verified authorization rather than silently increasing transaction value.
- Testnet/mock integration coverage must be extended to each execution adapter
  before activation. Real-wallet cross-app handoff behavior is not proven by
  browser fixtures.

## Review packaging

Changes remain local for separate GitHub review. No remote push or PR has been
created, and no new release or production route was activated. Review the new
files as well as tracked diffs. Publishing and settlement activation require
separate explicit approval and verified adapter/lifecycle evidence.

GitHub's Main advanced during this work: the local branch is now 30 commits
behind its remote-tracking ref, including overlapping LI.FI changes. This review
diff is based on the existing local HEAD; reconcile it with current GitHub Main
and re-test before creating or merging a PR. Do not overwrite newer security
fixes when resolving that overlap.
