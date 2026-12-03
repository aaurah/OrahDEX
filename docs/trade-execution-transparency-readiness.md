# Trade execution transparency — isolated development readiness

## Scope and isolation

Work is on `feature/trade-execution-transparency`, based on the preserved A8
precision/cancellation commit `5a4f5702` and liquidity-engine commit `81e7e31d`.
The initial tracking integration was already committed as `b365a6ff` when work
resumed. Main and its backup remain at `b7a81f64`; the isolated DAL release remains
at `940d8768`. No merge, push, publish, live order, or transaction was performed
as part of verification. Wallet encryption, recovery, passkeys and DNS were not
changed.

**This is a tested tracking foundation, not a completed universal execution engine.**
The development database table is not installed and the limitations below remain.

## Implemented

- Signed, single-use wallet challenges authorize a subject-scoped read session.
  Sessions are short-lived, kept in memory, and not persisted in browser storage.
  Every read and receipt request checks subject scope and current owner again.
- PostgreSQL event schema and unapplied migration: append-only application writes,
  sequence-based replay, subject-level serialization, poll/retry deduplication,
  and repeated A→B→A transitions (including reorg/restoration).
- The journal is not a database-enforced immutable audit log. Existing database
  administrator permissions are unchanged.
- Read-only Ethereum orderbook receipt inspection checks chain identity, the
  currently verified configured escrow, canonical block hash, receipt success,
  decoded order key and original owner. It distinguishes funding, individual
  settlement fills, cancellation/refund, pending confirmations, missing receipts,
  reorgs, unmatched events and RPC failures.
- The existing three-confirmation escrow threshold is disclosed. It is not
  represented as Ethereum's `finalized` checkpoint.
- Raw on-chain amounts remain integer strings. Receipt gas cost is calculated
  from integer `gasUsed × effectiveGasPrice` when available. Backend buy amounts
  use the recorded quote total, not base quantity relabeled as quote currency.
- Provider status reports and BSV watcher reports remain explicitly separate
  from independently verified on-chain receipts and destination delivery.
- Black/green accessible dialogs, exact amount/details display, stage/source
  labels, pending/failure/neutral states, scrolling content with reachable footer,
  authenticated sanitized JSON receipts and explicit close-does-not-cancel copy.
- Desktop/mobile order-history links and local public-ID references reopen
  tracking after reload. References contain no signatures or bearer tokens and
  confer no read access. They are bounded to 40 total references.
- Polling is serial, cursor-based, every 15 seconds, paused when hidden, with no
  stage advanced by a timer. Expired sessions require explicit retry.
- Later unknown/noncanonical evidence removes earlier green receipt status in
  the dialog. Confirmation-triggered wallet balance refresh is a read request,
  never represented as proof the balance refreshed.
- Existing verified cancellation reconciliation is not blocked by history-store
  failure. The response marks `X-Execution-History: unavailable` and logs that
  public order's history failure; existing cancellation verification remains.

## Route readiness

| Route | Current evidence | Not established |
| --- | --- | --- |
| Ethereum orderbook orders | Backend states; read-only canonical funding, fill and cancel/refund receipt verification | Live wallet-authenticated end-to-end flow in this workspace; finalized-checkpoint tracking; complete pre-order signing/broadcast journal |
| BSV HTLC → EVM | Persisted intent IDs, watcher reports and public transaction references | Independent BSV claim/refund receipt verification and destination delivery finality |
| EVM → BSV | Persisted swap IDs and reported lock/delivery hashes, labeled unverified | Full lock mapping/refund eligibility and independently confirmed BSV delivery in this new tracker |
| Persisted provider swaps / LetsExchange rows | Wallet-owner-authorized stored record plus provider-specific status adapter where present | Provider claim is not chain proof; non-signable/third-party recipient addresses cannot authorize this UI; no new execution route enabled |
| Unsupported chains or signing methods | Explicit unsupported/unverified state | No claim of execution capability |

## Database blocker

Read-only development discovery found `orders` and `platform_settings`, but no
`trade_execution_events` table. The running API has existing database access.
Environment-secret existence reported a runtime-managed `DATABASE_URL`, while
the database-classification callback returned `not-connected`; these observations
do not prove an isolated application database mapping.

No table or existing data was changed. The migration and Drizzle schema are
prepared, but migration/real database integration testing remains blocked until
the application's development database target is established. There is no
startup DDL or production migration hook added by this feature. Signed history
reads fail closed instead of substituting fake data when storage is unavailable.

## Actual verification

- **61/61 targeted tests passed**:
  `trade-execution-transparency.test.mjs`, `orderbook-cancellation.test.mjs`,
  `order-matching-precision.test.mjs`, `evm-settlement-recovery.test.mjs`.
  All chain, authorization-provider and database fixtures in these tests are
  explicitly mocked. No real transaction or order was submitted.
- **Offline Chromium component test passed at 1440×1000 and 390×844**:
  dialog bounds, reachable footer, exact displayed values, accessible labels
  and focus, loading/error/unsupported states, receipt callback, retry, Tab and
  Escape/close. This uses the real component with labeled mock data, not a
  production route and not a connected wallet.
- API esbuild and web Vite **builds passed**.
- Full typechecks are **not clean**: API reports 25 inherited errors in
  `universalLiquidity.ts` and `externalSwap.ts`; web reports 35 inherited
  nullability errors in `Exchange.tsx`. The new tracking files report no
  TypeScript diagnostics. The missing `Droplets` import in Spot was corrected.
- After restarting the two development workflows: `/api/health` returned
  **HTTP 200 JSON**. Unsigned execution-history and receipt requests both
  returned **HTTP 401 JSON**.
- Development mobile Trade page screenshot loaded the trading interface without
  authentication; its chart was still loading at capture, and the browser
  reported existing failed resource/quote requests. This is not a verified
  authenticated trading or live execution flow.
- Real-device Android WebView, APK, wallet signatures, testnet execution,
  database concurrency/restart integration and actual provider status
  reconciliation have **not** been verified end to end.

Reproduce the offline checks:

```sh
cd artifacts/api-server
node --test test/trade-execution-transparency.test.mjs \
  test/orderbook-cancellation.test.mjs \
  test/order-matching-precision.test.mjs \
  test/evm-settlement-recovery.test.mjs
cd ../..
pnpm --filter @workspace/bsv-dex run build
node scripts/test-execution-dialog.mjs
```

## Remaining gaps before completion

1. Establish the isolated development database and apply the prepared schema
   using the existing development migration process; test real persistence,
   concurrency, restart and authenticated replay.
2. Capture all lifecycle transitions durably at their authoritative writer.
   Current order hooks and on-read observations cannot recover every transient
   watcher/provider state while no viewer is open. There is no claim of a
   complete historical backfill.
3. Add signed/broadcast stages before an order row exists, with a durable
   order-intent identity. The current dialog starts from a known backend ID;
   it does not invent those prior stages or alter transaction authorization.
4. Complete independently verified BSV/destination-chain/provider receipt
   adapters, current locked/remaining amounts, refund eligibility, and any
   true finality/balance-refreshed stages before marking them verified.
5. Resolve inherited typecheck failures, then run authenticated integration
   tests against isolated development/testnet services with no real funds.
6. Android: web code uses file sharing when supported and otherwise a JSON Blob
   download. Native WebView downloads may require `WebView.setDownloadListener`
   and a restricted app-private cache/FileProvider share implementation on a
   separate Android branch. Any JavaScript/native bridge must allowlist the
   trusted HTTPS origin, JSON MIME, filename and payload size, reject arbitrary
   file paths/URLs, and never accept keys or wallet secrets. No native interface
   or APK was changed or claimed tested here.

The tracker has no execution, retry-broadcast, ledger-credit or refund-send
endpoint. Ambiguous transactions remain unknown; reopening, replaying and
downloading do not resubmit them. Existing execution and escrow safety checks
are not relaxed.
