# OrahDEX

Unified sovereign multi-chain wallet + non-custodial exchange — users hold their own keys; trades settle on-chain via HTLC and Escrow contracts.

## Run & Operate

```bash
PORT=8080 pnpm --filter @workspace/api-server run dev   # API on port 8080
PORT=20180 pnpm --filter @workspace/bsv-dex run dev     # Frontend on port 20180
```

Workflows are configured: **"API Server"** (port 8080, console) and **"OrahDEX Frontend"** (port 20180, webview).

DB schema: see `docs/db-migrations.md` — baseline via drizzle-kit push (dev/disposable only), then versioned migrations in `lib/db/drizzle/` via `runMigrations`. Also create `internal_bsv_wallets` via raw SQL (see `lib/internalBsvWallet.ts`).

Required env vars:
- `EVM_WALLET_SECRET` — relayer private key
- `STRIPE_SECRET_KEY`, `SIMPLESWAP_API_KEY`, `LETSEXCHANGE_API_KEY`
- `COINBASE_API_KEY/SECRET/PROJECT_ID`

Server-side encrypted storage uses distinct, high-entropy Replit Secrets:
- `EVM_WALLET_ENCRYPTION_KEY` — internal EVM wallet ciphertext
- `EXCHANGE_HOT_WALLET_ENCRYPTION_KEY` — exchange hot-wallet ciphertext
- `BSV_SETTLEMENT_ENCRYPTION_KEY` — BSV settlement WIF ciphertext
- `EVM_HTLC_SECRET_ENCRYPTION_KEY` — HTLC secret ciphertext
- `PLATFORM_SECRETS_ENCRYPTION_KEY` — admin-managed integration credentials
- Each role accepts a matching `_NEXT` secret for staged rotation. Use a unique random value of at least 32 bytes for each role; never reuse signing keys. Existing database rows are not automatically re-encrypted.

Optional RPC env vars (all fall back to public nodes if unset):
- `ETH_RPC_URL`, `ETH_WS_URL` — Ethereum mainnet
- `SEPOLIA_RPC_URL`, `BASE_RPC_URL`, `ARB_RPC_URL`, `OP_RPC_URL`
- `BSC_RPC_URL`, `POLYGON_RPC_URL`, `AVAX_RPC_URL`

Optional webhook env vars:
- `EVM_WEBHOOK_SECRET` — HMAC secret for `/api/webhooks/evm` payload verification
- `EVM_WATCHED_CONTRACTS` — comma-separated extra contract addresses to watch

AI image gen uses Replit AI Integration (auto-provisioned: `AI_INTEGRATIONS_OPENAI_BASE_URL`, `AI_INTEGRATIONS_OPENAI_API_KEY`).

## Stack

- **Runtime**: Node.js 20, esbuild bundler
- **API**: Express 5, Drizzle ORM, PostgreSQL (Replit DB)
- **Frontend**: React 18, Vite 8, TailwindCSS, Zustand, TanStack Query, Wouter
- **Wallet**: wagmi v3 + Reown AppKit; @scure/bip32/bip39; @noble/hashes/curves
- **EVM**: viem ^2.47.6 (public + wallet clients)
- **Validation**: Zod + drizzle-zod

## Where things live

```
artifacts/
  api-server/src/
    app.ts                  — Express setup, middleware order, background service startup
    routes/
      index.ts              — Main router (all /api/* routes)
      admin.ts              — Admin panel + EVM webhook/RPC config info endpoints
      evmSettlement.ts      — HTLC session routes
      evmWebhookRouter.ts   — POST /api/webhooks/evm (provider-agnostic EVM log receiver)
    lib/
      evmHtlc.ts            — EVM HTLC sessions, polling watcher, triggerEvmHtlcCheckByLockId
      escrowRelayer.ts      — OrahDEXEscrow contract relayer (release/cancel)
      evmWebhook.ts         — HMAC verification, event topic constants, log extraction
      evmDepositWatcher.ts  — Fallback 90 s polling for native-token deposits
      htlcWatcher.ts        — BSV HTLC adaptive polling watcher
  bsv-dex/src/
    pages/mobile/MobileTrade.tsx  — Main trade UI (non-custodial banners, order flow)
    components/trading/OrderForm.tsx
lib/
  db/src/schema/            — Drizzle schema files (source of truth); index.ts re-exports all
  db/src/schema/staking.ts  — staking_positions table
```

## Architecture decisions

- **Non-custodial first**: EVM self-custody wallets read on-chain balances via viem; internal Orah wallets use API ledger. `usesApiBalance = isOrahWallet && !isEvm`.
- **Provider-agnostic EVM webhook**: `POST /api/webhooks/evm` receives HTLC `Locked`/`Revealed`/`Refunded` and Escrow `OrderReleased` events in real time. Compatible with Alchemy Notify, Infura, Tenderly, self-hosted relays, or any provider posting the standard EVM log format. The legacy `/api/webhooks/quicknode` path is kept as an alias. Polling watchers remain as fallback (belt-and-suspenders). No QuickNode SDK or API key required.
- **Self-healing worker engine** (`lib/selfHealing.ts`): all background services run via `guardedInterval()` — force-releases stuck locks, tracks consecutive failures with exponential skip-backoff, reports per-service health to a central registry. `/api/health` returns structured status (healthy/degraded/stuck/dead) with 503 when dead. An order reconciler auto-cancels orders stuck open >30 min every 5 min. Services that have never run yet correctly show "healthy" (pending first run) rather than "dead".
- **Data-integrity reconcilers** (`lib/selfHealingReconcilers.ts`): five additional guardedInterval services — `le-status-sync` (re-checks non-terminal LE swaps every 10min), `ghost-order-detector` (flags processing/settlement_pending orders >2h), `stripe-le-reconciler` (flags LE swaps stuck in 'waiting' >30min), `db-watchdog` (pings DB every 2min, alerts on slow queries), `price-watchdog` (fires alerts if price engine is dead/stuck).
- **Alert bus** (`lib/alertBus.ts`): in-memory ring buffer (500 events) + DB persistence for critical/high alerts. `emit(severity, category, message)` with 5-min dedup. Categories: rpc/le/stripe/db/webhook/reconciler/admin/order/price/system. Hydrated from DB on startup. Exposed via `/api/admin/alerts` and `/api/admin/alerts/summary`.
- **Subsystem probe** (`lib/subsystemProbe.ts`): active external health probes — 8 EVM RPC chains, LetsExchange API, Stripe API, BSV/WoC, DB latency, price engine freshness, webhook HMAC config, LE pairs count. Used by `/api/admin/diagnostics` and `/api/admin/diagnostics/rpc`.
- **Webhook registered before express.json()**: Raw body buffer is required for HMAC-SHA256 signature verification (`x-webhook-signature` or `x-qn-signature` headers both accepted).
- **Keep settlement contracts distinct**: the generic `OrahDEXEscrow`, SHA-256 HTLC, and `OrahDEXOrderbookEscrow` have different interfaces and security roles. The generic escrow address in `artifacts/orahdex-contracts/deployments/*.json` is not an orderbook escrow.
- **Order funding refs**: `evm-sig:` or `evm-balance:` prefix → skip internal ledger settlement; `bothEvmExternal` path emits `settlement_pending` instead.
- **Stripe webhook** also registered before express.json() (separate route at `/api/stripe/webhook`).

## Product

- Market discovery spans EVM and non-EVM assets, but wallet-funded orderbook trading is available only on a verified, enabled settlement route. Provider swaps remain a separate route.
- EVM HTLC swaps are chain-specific; a contract address in a manifest does not by itself enable settlement.
- `OrahDEXOrderbookEscrow` is the same-chain orderbook contract. Ethereum mainnet is recorded at `0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9` with a 10 bps immutable fee recipient of `0x67C7f23eE49B6417661748F23F743C0B274039e2`. Other EVM orderbook chains remain disabled until a wallet-signed deployment and on-chain verification.
- **Wallet rotation (2026-12-20) — superseded:** the fee recipient above is the compromised former treasury. That escrow's fee recipient is immutable, so the deployment is superseded and must not be enabled; historical deployment JSONs and the line above are retained unchanged for audit. A new escrow deployment is required with the rotated treasury `0xEEEB1f1e14532E81151BF01355ef237AFAD47F15` as immutable fee recipient, followed by on-chain verification, before escrow/matching can be re-enabled. Until then `.replit` holds `EVM_ORDERBOOK_ESCROW_ENABLED=false`, `EVM_ORDERBOOK_MATCHING_ENABLED=false`, and a blank `VAULT_CONTRACT_ADDRESS` (no real vault deployed yet).
- The generic `OrahDEXEscrow` is separate from orderbook escrow. Existing deployments record relayer `0x5A391a3A2d6d885C412FE24be624126694de08dA`; do not claim those contracts are wallet-owned or enable them as orderbook routes.
- Historical Ethereum fill discovery is disabled by default. `EVM_ORDERBOOK_SETTLEMENT_DISCOVERY_ENABLED=true` explicitly opts into bounded receipt-only backfill for existing local order pairs; obtain separate approval before enabling production data repair. It never broadcasts transactions or imports unknown wallets' orders.
- BSV and other non-EVM settlement paths must be verified independently; provider quotes do not count as wallet-to-wallet escrow.
- CopyVault ERC4626-style copy trading
- AMM liquidity deposits and withdrawals are disabled until funded balances and real settlement are verified; legacy pool records are not funds or rewards
- Native Android wallet create/import is disabled because the former derivation did not create secure signing keys; external wallet handoff remains available, and browser passkey wallets are a separate session
- Fiat on-ramp via Stripe → LetsExchange / SimpleSwap
- Social NFT marketplace (BSV inscriptions)
- **Staking Hub** (`/staking`): native staking deposits, withdrawals, and rewards are disabled until wallet funding and settlement are verified; legacy position rows are marked as simulations. External provider terms and rates are not verified by OrahDEX.
- Futures execution and P2P offer posting/fills are disabled until wallet-funded settlement and recovery are verified; any external futures data is reference-only.
- Market prices, listings, and provider quotes are not order-book depth or proof of trade readiness; do not restore static mock fallbacks.
- Admin panel with routing profiles, fee management, and system health

## User preferences

- Iterative development; ask before sweeping refactors.
- Do not modify `lib/api-spec` folder.
- `artifacts/bsv-dex/src/lib/seedPhrase.ts` is safe to modify (XRP/LTC/DOGE derivation added).
- Clear and concise communication.

## Recent changes (v4.8.0 · 16 May 2026)

- **BSV withdrawal signing** — `@noble/curves` v2.0.1 changed `secp256k1.sign()` to return a raw 64-byte `Uint8Array` directly. Removed the stale `.toCompactRawBytes()` call in `bsvTx.ts`. Withdrawals now sign, broadcast, and confirm on-chain.
- **Withdrawal success card** — `WithdrawSheet.tsx` shows a structured green card post-submission: "Withdrawal submitted" header, full txid with copy button, per-chain explorer link (WhatsOnChain / Mempool.space / Blockchair / Solana Explorer / XRPScan / TronScan).
- **WithdrawSheet mobile sizing** — `DialogContent` uses `w-[calc(100vw-2rem)]` + `max-w-md` + `max-h-[90dvh] overflow-y-auto` — dialog no longer clips at screen edges or overflows on narrow phones.
- **Named wallet import** — "Wallet name" `<input>` added to the protect step in `WalletChooserDialog.tsx`; label passed to `importPasskeyWallet()` (biometric) and `storeWithPin()` (PIN) — no longer hardcoded.
- **Admin login redirect** — `RequireAdminAuth` passes `?redirect=` param; `Login.tsx` reads it and returns to origin after auth.
- **WhitePaper** bumped to v4.8.0; **Admin Dashboard** "Recent Updates" card updated to v4.8.0.

## Gotchas

- `triggerEvmHtlcCheckByLockId` is called from the webhook handler — it needs `notInArray` from drizzle-orm and `TERMINAL_STATUSES` const; both are in `evmHtlc.ts`.
- Admin EVM endpoints: `/api/admin/evm/topics`, `/api/admin/evm/rpc-config`, `/api/admin/evm/webhook-info`, `/api/admin/evm/filter-fn` (all protected by `requireAdminToken`). Legacy `/api/admin/quicknode/…` paths also work.
- esbuild bundles everything; TypeScript imports at the bottom of a file still work at runtime but tsc will reject them — keep all imports at file top.
- LetsExchange Partner ID: `1692`.
- EVM HTLC watcher polls every 30 s; webhook supplements it (not replaces).
- DB schema must be applied before first run: see `docs/db-migrations.md` (no push-force; versioned migrations only for production).
- LE/SimpleSwap/Stripe routes return errors gracefully when API keys are missing; reference-price internal swaps remain disabled until verified funded liquidity and settlement are available.
- Stripe apiVersion pinned to `"2025-03-31.basil"` in both `stripeClient.ts` and `webhookHandlers.ts` — keep in sync.
- `LE_COIN_NETWORK` map lives in `src/lib/leCoinNetwork.ts` (single source-of-truth); both `stripeCheckout.ts` and `webhookHandlers.ts` import from there.
- Fallback price self-call in `stripeCheckout.ts` uses `http://127.0.0.1:${PORT ?? 8080}` with a 5 s timeout — not `localhost`.
- `EVM_WEBHOOK_SECRET` is the new canonical env var; `QUICKNODE_WEBHOOK_SECRET` is still accepted as a fallback so existing deployments don't break.

## Pointers

- Ethereum mainnet orderbook escrow: `0x70109f4319d2c1e2220d3e938f6002c4db608e2d` (deployed paused 2026-12-24, block 26699492, supersedes `0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9`; flags false pending final re-audit/pilot)
- Legacy generic EVM escrow (not orderbook): `0xeE234cEb85697b64800E696699b7841e00413B4f`
- Sepolia generic escrow (not orderbook): `0x4deb6023abD9E1C640aDa35201be8ff591d21cF2`
- Admin `/contracts` registry is the place to store public contract addresses and verification evidence. Never store private keys, seed phrases, or API credentials there.
- WhatsOnChain BSV API: `https://api.whatsonchain.com/v1/bsv/main`
- EVM webhook docs: register `POST /api/webhooks/evm` with your provider; set `EVM_WEBHOOK_SECRET` to the shared HMAC secret
