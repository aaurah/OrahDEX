# 18 December 2026 audit follow-up

## Scope

This is a repository-only follow-up to the attached 18 December 2026 static
audit. The audit inspected public `Main` at `bfc1002ecc71cf8b84c95d48850873e7a040e6e4`;
this follow-up checked the current workspace, which may contain later changes.
No production database, live secrets, published service, GitHub refs beyond the
previously documented C-1 metadata check, or deployed contract was accessed.
No history rewrite, rotation, notification, deployment, or fund movement was
performed. “Fixed” below means the current source/tests address the repository
finding; it does not certify production or on-chain state.

## Findings and disposition

| Finding | Current disposition |
| --- | --- |
| C-1 — Production database dump in public history | **Open; owner action required.** The public archive tag remains a known exposure. Rotation, history cleanup, cache/fork review, and required notices were not performed. Tracked by existing history/rotation/notification tasks. |
| C-2 — Withdrawal asset/network mismatch | **Fixed in current code.** The route and processor enforce supported asset/network pairs. Withdrawal amounts now remain exact decimal strings through challenge, ledger debit, retries, and chain submission; unsupported precision is rejected before database access or broadcast. Regression coverage is in the API financial-mutation suite. Past withdrawals were not audited. |
| C-3 — Unauthenticated options, prediction, and CopyVault debits | **Fixed in current code.** These mutation routes require one-use financial-action proof; tests assert rejection before database access. |
| C-4 — Plaintext hot-wallet key and provider secrets | **Partially fixed; migration/rotation unverified.** Current BSV settlement and platform-secret paths encrypt new writes, but compatibility with legacy plaintext rows remains. Existing rows and live secret rotation were not inspected or migrated. |
| C-5 — Legacy v1 passkey backups | **Partially mitigated.** Credential-ID-only backup retrieval returns 410 and legacy restore is refused. Existing local v1 wallets still need a safe, tested migration or sweep path. |
| C-6 — BSV HTLC signature and refund safety | **Source partially corrected; live settlement unresolved.** The current script builder requires a recipient signature to claim and a sender signature after CLTV to refund. Existing outputs, historical recovery, funding behavior, and mainnet use were not independently verified. |
| C-7 — Generic escrow relayer can choose any recipient | **Confirmed design risk; external contract decision.** The legacy generic escrow remains separate from the recipient-bound orderbook escrow. No deployed contracts or balances were checked. |
| C-8 — Private key sent to backend by manual import | **Fixed in current UI.** Manual linking is watch-only, and a regression test rejects private-key submission paths. |
| H-1 — Permissionless cross-chain hook | **Mitigated in source.** The current hook has no permissionless receive entry point and gates legacy refunds; offline contract tests cover both. Deployment state was not checked. |
| H-2 — Session-key selector scope bypass | **Fixed in current source/tests.** Offline contract tests verify exact target, selector, canonical calldata, expiry, and value cap. |
| H-3 — Synthetic native mobile wallet | **Mitigated by disabling native wallet creation.** A real BIP39/BIP32 signing wallet has not been restored or independently tested. |
| H-4 — Six-digit PIN can be brute-forced offline | **Confirmed and unresolved.** The web wallet accepts a six-digit minimum. Raising the requirement without a migration can lock users out, so no policy change was made here. |
| H-5 — Internal-wallet impersonation | **Mitigated while affected features are disabled; re-enable blocker remains.** P2P posting/fill mutations return 503 and the web controls are disabled; staking writes also return 503. Before re-enabling P2P, internal EVM and non-EVM wallet ownership must be bound to an authenticated session or signature. |
| H-6 — Admin session weaknesses | **Partially mitigated.** TOTP checks and permission enforcement exist, and sessions now use an eight-hour TTL. The login response still exposes a token in JSON; production CSP and every login path were not tested end-to-end. |
| H-7 — Fake staking/LP positions | **Mitigated by write gates.** Staking writes return 503 and regression tests verify disabled routes. LP/funding behavior remains disabled pending separate verification. |
| H-8 — Mock data in production paths | **Partially fixed.** The P2P page no longer mixes fabricated offers or trader/volume statistics with live intents; posting and fill controls are disabled, matching the API's 503 gate. The mobile markets list displays only API-backed prices, but the native `/trade/[symbol]` screen still generates a mock price, order book, and trades. Disable or rebuild that screen before presenting it as live trading. |
| H-9 — CI covers only API | **CI wiring expanded.** Pull requests to `Main` now run API checks, frontend typecheck/build, offline contract tests, and mobile typecheck/tests. Local checks passed in this workspace. There is still no frontend interaction suite or database-backed financial integration suite, and GitHub Actions has not run this workflow. |
| H-10 — CSP/security headers absent or weak | **Repository configuration corrected; deployment unverified.** A canonical strict policy is present and static tests compare the deployment configs. Published response headers were not probed. |
| H-11 — Signing confirmation does not decode payloads | **Open/partial.** Verified token amount display is covered by a focused existing task, but WalletConnect, LiFi, and internal signing flows are not all decoded and bound to the reviewed payload. |
| H-12 — Custodial internal wallet keys share server-held secrets | **Partially mitigated.** Separate role-specific encryption keys and staged rotation code exist. Legacy ciphertext migration, user/address binding, and secret rotation remain unverified. |
| M-1 — Unauthenticated account reads | **Open.** Order-read signatures remain opt-in through `REQUIRE_ORDER_READ_SIG`; other account-history reads were not made proof-required by this change. |
| M-2 — Rate-limit and validation gaps | **Open/partial.** Route-specific protections exist, but route validation is inconsistent; no `safeParse` calls were found in API routes during this check. |
| M-3 — API keys do not gate anything | **Disproven for the current `/v1` boundary.** `apiKeyAuth` and `requireApiKey` are mounted before the versioned router, and tests cover key scope/owner/rate limits. Per-action user control remains tracked separately. |
| M-4 — Disabled routes retain dangerous handlers | **Mitigated, not removed.** The covered features fail closed at router boundaries, with regression tests. Underlying handlers remain and must not be re-enabled without review. |
| M-5 — Floating-point financial arithmetic | **Partially fixed.** Withdrawal sends/debits/retries and admin balance adjustments now use exact decimal strings and integer units. The API tree still has 595 source lines containing `parseFloat`, so other markets remain open. |
| M-6 — Funding/matcher/escrow atomicity | **Partially mitigated; broader work remains.** Settlement proof recovery and rollback tests exist, but database-backed financial integration coverage and several cross-transaction workflows remain unresolved. |
| M-7 — Contract issues and missing tests | **Partially mitigated.** The offline contract suite now runs in CI and passed 29 tests locally. Legacy contract variants, every audit finding, deployed bytecode, and an independent third-party audit remain unverified. |
| M-8 — Bearer tokens in browser storage | **Not fully resolved.** The current HandCash store is in-memory and its OAuth query parameter is removed after callback handling; other token lifecycles and support-chat flows still need a complete review. |
| M-9 — Dependency hygiene | **Partially fixed; two scanner findings remain.** `vite` was raised to 8.1.7 and vulnerable `semver` versions are overridden to patched releases. The current production audit reports one moderate `glob@7.2.3` under Expo/React Native tooling and one low `elliptic@6.6.1` covered by the repository patch/test. CI action references remain tag-pinned. |
| M-10 — README readiness claims | **Open.** This follow-up adds security caveats, but it does not reconcile every README, landing-page, and feature-count claim with current verified capabilities. |
| M-11 — Broad code-quality debt | **Open; broad refactor deferred.** Strictness, duplicated surfaces, large route files, and empty catches were not comprehensively changed in this security task. |
| L-1 — Error leakage and Swagger configuration | **Open/partial.** This follow-up did not audit every client error or change the Swagger delivery path. |
| L-2 — Credentialed CORS and Reown project ID | **Partially fixed.** Localhost and Replit development origins are now enabled only in explicit development/test environments; production can use an explicit allowlist. Public hard-coded Reown identifiers remain in history-read paths. |
| L-3 — Clipboard, auto-lock, and iframe behavior | **Partially mitigated.** The prior review records iframe isolation/removal fixes. Timed clipboard clearing and a complete auto-lock event audit remain open. |
| L-4 — Contract low findings | **Open; deployment/ownership decisions required.** No contract deployment or admin-control change was made. |
| L-5 — Repository clutter and hosting-target duplication | **Open; operational cleanup deferred.** No broad repository cleanup was performed. |
| L-6 — Key-file ignores and disclosure policy | **Partially fixed.** `.gitignore` now excludes common private-key and service-account files. `SECURITY.md` documents private reporting guidance and known policy gaps, but maintainers still need to configure a security contact, supported-version policy, and response timeline. |

## Verification performed

- Frozen-lockfile installation, API typecheck, and all 403 API regression tests passed under Node 24.
- API build passed.
- Frontend typecheck and production build passed after the P2P listing/metrics cleanup and disabled-action updates.
- Offline contract suite passed: 29 tests.
- Mobile typecheck and all 12 tests passed after the exact-string withdrawal request change.
- Workspace security dependency rules passed: 7 tests.
- The latest `pnpm audit --prod` reports 0 critical/high, 1 moderate, and 1 low finding. The low `elliptic` alert is covered by the existing local patch and regression test; the moderate `glob@7.2.3` finding remains in Expo/React Native tooling.

## Operating decision

This static review is not production, deployment, wallet, or contract verification.
Do not enable real-fund volume based on these checks. Complete the open
credential/history, legacy wallet, HTLC recovery, contract, and integration-test
items and verify them in the environment where funds are held before changing
that posture.

## Re-audit 5 follow-up

The attached re-audit pinned public `Main` at `ab223b52`. The changes below are
repository-only repairs made after that snapshot. They do not inspect or repair
existing production rows, and they do not change the paused state of either BSV
deposit watcher.

| Finding | Current disposition |
| --- | --- |
| N-2 — Overwritten BSV key still trusted as a legitimate wallet | **Fixed in current source/tests.** Wallet address reads and both BSV scanner paths now verify the decrypted private key against the stored BSV address. Deposit credits also reject missing, duplicate, wrong-owner, or mismatched key rows; SPV deposits remain pending when credit is refused. No historical production rows were inspected, repaired, or quarantined. |
| Withdrawal retry amount precision | **Fixed in operator scripts.** The retry and manual-restoration paths preserve database/input decimal strings and use integer units for balance checks. The manual script now requires an explicit confirmation flag and blocks duplicate restorations. These scripts skip or retain ambiguous outcomes for reconciliation rather than automatically broadcasting again. Neither script was executed. |
| Vault-to-hot-wallet fallback | **Fixed in current source/tests.** A vault error no longer triggers a second hot-wallet transfer; an uncertain outcome is queued for reconciliation. |
| CORS allowlist validation | **Fixed in current source/tests.** Explicit origins must be bare HTTP(S) origins; production rejects local and development hosts. Local preview origins require an explicit development opt-in and are not enabled in deployment. |
| README CopyVault readiness claim | **Corrected.** The README now distinguishes the existing UI/API from live-fund settlement, which has not been independently verified. |
| C-1 — Public backup in repository history | **Still open; owner action required.** No key rotation, history rewrite, cache/fork review, production audit, or user/provider notification was performed. Existing owner-action tasks remain the path to those external actions. |

The fixes above are not production or on-chain verification. In particular, the
BSV watchers remain paused, legacy wallet rows still require an approved
read-only inventory and remediation plan, and the public-history exposure still
requires separate owner-controlled response.

Verification for this follow-up: API typecheck/build passed; all 410 API tests
passed under Node 24; the manual restoration script passed an isolated
TypeScript check, and the withdrawal retry script passed `node --check`.
No withdrawal/operator script or production repair was run.

## Re-audit 6 follow-up

The attached re-audit pinned public `Main` at `0ef826c0`. The changes below are
repository-only repairs made after that snapshot. They do not inspect or repair
production rows, alter secrets, enable the BSV watchers, or move funds.

| Finding | Current disposition |
| --- | --- |
| BSV verification failures consume SPV retries | **Fixed in current source/tests.** Failed wallet verification no longer increments `proof_tries`; an unverified old mempool row is not marked stale before its retry budget is used. A repaired row can be selected and credited after a valid proof. |
| Case-sensitive EVM owner matching | **Fixed in current source/tests.** Internal wallet lookup and the BSV mempool join compare EVM addresses case-insensitively; ledger ownership is normalized for the balance key. |
| Manual restoration can run twice after its note changes | **Fixed in the operator script.** The restoration uses a stable operation ID, duplicate detection also matches the exact wallet/asset/amount/network/recipient tuple rather than the mutable note, and successful completion preserves the original note. The script was not executed. |
| Retry script validates amount after claiming | **Fixed in the operator script.** The query selects `amount::text`, and the exact-string check happens before the row is claimed. The script was not executed. |
| BSV marker variants and direct overwritten-key credits lacked coverage | **Covered in API tests.** Tests now include marker variants, `NULL`, direct overwritten-key refusal, retry recovery after key repair, and checksum-case owner rows. |
| README implies every HTLC/provider route is live or trustless | **Corrected.** The README now describes route-specific support and distinguishes provider catalog/quote availability from verified execution. |
| Duplicate BSV addresses and production inventory | **Verifier built; production review still required.** The opt-in read-only verifier reports key/marker status, duplicate BSV addresses and EVM owners, unverified credited baselines, and pending deposits without printing encrypted keys. It was tested against fixtures but not run on production. Duplicate rows have not been quarantined, and no unique index was added because unknown duplicates could make startup or migration fail. |
| C-1 — Public backup in repository history | **Still open; owner action required.** No key rotation, history rewrite, cache/fork review, or user/provider notification was performed. |

The BSV deposit watchers remain paused. No production secret was read and no
production database query or mutation was run. Running the verifier requires
explicit owner approval and the production database/current BSV secret context.

Verification for this follow-up: API typecheck passed with the manual restoration
script included; all 415 API tests passed under Node 24; API build passed;
`retry_withdrawals.mjs` passed `node --check`; `git diff --check` passed; the API
workflow restarted and served requests. No operator script was executed.

## Re-audit 7 follow-up

The attached re-audit pinned `Main` at `20cdcd5e`. The changes below are local
source/test updates only. No production inventory, requeue, baseline repair,
secret operation, watcher activation, or fund movement was performed.

| Finding | Current disposition |
| --- | --- |
| Proof-exhausted or stale deposits have no requeue path | **Controlled operator path added.** The new requeue script requires an exact transaction ID and BSV address, a confirmation flag, one current-secret-verified wallet row, and a stale/mempool row with all eight proof attempts used. It resets only that pending row. The script was tested with fixtures but not run on a database. |
| Production verifier could report false-clean or unclear results | **Hardened in source/tests.** It requires an expected database name and minimum wallet-row floor, emits database identity and snapshot time, uses a repeatable-read read-only transaction, separates malformed/key-ID/decryption/address-mismatch reasons, includes pending transaction IDs, and exits nonzero for suspects or failed safety checks. It has not been run on production. |
| `scanTick`, marker/NULL discovery, and manual double-run lacked behavioral coverage | **Covered in tests.** `scanTick` now accepts injected dependencies; tests cover valid wallets and marker/`NULL` rows in both scanners. A manual restoration double-run test verifies one debit and one processor call. |
| README still overstates router performance | **Corrected.** The README now describes configured quote aggregation and avoids claiming on-chain routes consistently outperform custodial routes. |
| Duplicate BSV addresses and public-history exposure | **Still open; owner action required.** No rows were quarantined and no unique index was added because production duplicates remain unknown. C-1 rotation, history cleanup, and notifications remain undone. |
| Deployed BSV watcher state | **Unverified; discrepancy requires owner review.** Local source has both watchers disabled, but the deployment-log feed included a `BSV deposit watcher: tick complete` entry at `2026-12-18T09:41:54`. No production investigation or change was made. |

The verifier requires `--confirm-production-readonly-audit`, all five
`--expected-*` identity values, and `--minimum-wallet-rows`; it uses only the
current BSV secret. The requeue script requires
`--confirm-bsv-pending-requeue`, the same expected identity, `--txid`, and
`--bsv-address`; neither command was run.
The identity flags are `--expected-database-name`, `--expected-schema-name`,
`--expected-server-address`, `--expected-server-port`, and
`--expected-database-user`.

Verification for this follow-up: API typecheck and build passed; all 430 API
tests passed under Node 24; all three operator `.mjs` files passed `node --check`;
`git diff --check` passed; both BSV watcher pause gates have regression tests;
the API workflow restarted and served `/` successfully. No production database
query, operator script, or withdrawal was executed.

## Re-audit 8 pre-verifier fixes

The attached re-audit requested local safeguards before an operator runs the
production verifier. Watchers, futures, staking, liquidity, P2P, and funding or
profit engines remain off. No production query, verifier, requeue, repair, or
deployment action was performed.

| Finding | Current disposition |
| --- | --- |
| Suspect pending deposits did not report transaction IDs | **Fixed in source/tests.** The pending query selects `txid` and `status`; serialized suspect output is tested with a fixture transaction. |
| Database identity relied on name alone | **Strengthened in source/tests.** Both operator tools require database, schema, server address/port, and database user; each pins `search_path` to the expected schema and rejects mismatches before reading or changing rows. The verifier retains its read-only snapshot, row floor, exit codes, and current-secret-only behavior. |
| Imported `scanTick` could bypass the pause gate | **Fixed in source/tests.** A direct call now throws before touching dependencies while the watcher is paused; interval registration remains disabled. |
| Requeue lacked an auditable result | **Fixed in source/tests.** A successful result logs the exact transaction ID, BSV address, previous status and proof-attempt count, and database timestamp. Identity mismatch prevents wallet lookup and mutation. |

Verification for this follow-up: Node 24 API typecheck and build passed; all 436
API tests passed; the verifier, requeue, and shared identity scripts passed
`node --check`; `git diff --check` passed; and the local API workflow restarted
successfully. No production database query, verifier, requeue, or deployment
action was performed.
