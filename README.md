# OrahDEX — Multi-chain decentralized exchange

[Website](https://orahdex.com) · [Cloudflare preview](https://orahdex-preview.pages.dev) · [Whitepaper](docs/WHITEPAPER.md) · [GitHub Actions](https://github.com/aaurah/OrahDEX/actions) · [Issues](https://github.com/aaurah/OrahDEX/issues) · [MIT License](LICENSE)

> **Status (20 December 2026):** OrahDEX is under active security remediation. Real-fund trading is **not enabled** and the platform is **not yet cleared as safe for real user funds**. The target model is a decentralised, non-custodial, wallet-to-wallet spot orderbook, rolled out as a restricted pilot (Ethereum escrow limit orders, allowlisted pairs/users, finite caps, kill switch) only after operator gates close and a final re-audit passes. See the [whitepaper](docs/WHITEPAPER.md) and [spot-only readiness](docs/spot-only-readiness.md).

OrahDEX is an open-source multi-chain exchange project that combines market discovery, swap aggregation, wallet-signed transaction routes, order-book infrastructure, and route-specific settlement. It also contains experimental, informational and disabled components including bridge, portfolio, wallet, futures, liquidity, CopyVault and P2P. Availability must be verified separately for each route; the NFT surface has been removed.

**Copyright (c) 2026 Aaurah.** The original OrahDEX software and associated documentation are distributed under the MIT License, subject to the notices and exceptions described in [NOTICE.md](NOTICE.md).

**Important:** Custody depends on the selected route. Wallet-signed transactions differ from provider-custodial swaps, internal-ledger balances and server-managed payouts. A visible market, quote, balance or interface is not evidence of funded liquidity or successful settlement. This repository is not a certification of production readiness or a guarantee of returns.

## Feature and settlement status

| Component | Current documented scope |
| --- | --- |
| Market discovery | External market references; coverage and freshness vary by source. |
| Swap aggregation | Provider quotes and wallet-signable routes where available; verify fees, final output and network. |
| Spot order book | Pilot design only: signed Ethereum escrow limit orders under an explicit pilot envelope; not enabled for real funds yet. Internal-ledger and Cloudflare-Worker matching are disabled for the pilot. |
| Liquidity / VAMM | Deposits and withdrawals are disabled; off-chain or virtual pool records are not funded liquidity. |
| Futures | External Hyperliquid reference data only; OrahDEX orders, margin and settlement are disabled. |
| Bridge / HTLC | Route-specific components for BTC, BSV, BCH, EVM and TRON; funding, claim, refund and recovery require verification. |
| Multichain wallet | EVM, BSV, TRON, Bitcoin and Solana integrations vary by route; native Android seed creation/import is disabled. |
| CopyVault | Interface and API present; live-fund deposits, withdrawals, mirrored execution and proofs are not independently verified. |
| P2P | Posting and fills are disabled; legacy unfunded records cannot be filled. |
| Prediction | Betting and claims are disabled; reference rounds are not funded markets or withdrawable winnings. |
| NFT | Surface removed; NFT API routes return 410, with signed recovery/cancellation exits preserved. |
| Fiat on-ramp | Partial, provider-dependent integration. |
| AI and analytics | Integration components; capabilities depend on configured services. |

Network and pair counts change. Supported-chain catalogs are not a promise that every token, bridge or order-book route is executable. Use the actual provider quote and independently verified chain state.

## Architecture

```text
Browser / PWA / external wallets
    |
    +-- React frontend (Cloudflare Pages build)
    |      +-- market data and provider quotes
    |      +-- wallet signing on supported routes
    |
    +-- Node.js / Express API
    |      +-- PostgreSQL / Drizzle
    |      +-- market discovery and health services
    |      +-- route-specific settlement infrastructure
    |
    +-- Cloudflare Worker API (separate component)
           +-- D1 migrations and staging verification
```

| Directory | Purpose |
| --- | --- |
| [artifacts/bsv-dex](artifacts/bsv-dex) | React/Vite frontend and static server |
| [artifacts/api-server](artifacts/api-server) | Express backend, API routes, background services |
| [artifacts/orahdex-cloud-api](artifacts/orahdex-cloud-api) | Cloudflare Worker API, D1 migrations and tests |
| [artifacts/orahdex-contracts](artifacts/orahdex-contracts) | Contract components and exported order-book artifact |
| [lib](lib) | Shared database schema, validation, API client and integration libraries |
| [scripts](scripts) | Repository automation and security checks |
| [docs](docs) | Architecture, incident and operational documentation |
| [.github/workflows](.github/workflows) | CI, testing and deployment workflows |

## Technology

- Frontend: React 19, TypeScript, Vite 8, Tailwind CSS 4, TanStack Query and Reown AppKit.
- Backend: Node.js 24 (CI baseline), Express 5, TypeScript, Drizzle ORM and PostgreSQL.
- Blockchain integrations: viem, wallet adapters and route-specific contract components.
- Cloud infrastructure: Cloudflare Pages, Workers and D1.
- Workspace: pnpm 10.26.1; root package version 4.9.0. A package version is not proof of a deployed release.

## Local development

Use an isolated development database, test credentials and non-production wallets. Never copy production databases, keys, or authentication secrets into development or preview environments.

Prerequisites: Git, Node.js 24, pnpm 10.26.1, PostgreSQL for the Express backend, and Bash for its development supervisor.

```bash
git clone https://github.com/aaurah/OrahDEX.git
cd OrahDEX
corepack enable
corepack prepare pnpm@10.26.1 --activate
pnpm install --frozen-lockfile
```

Review [.env.example](.env.example) and the relevant application configuration. Provide local environment values through a private environment file or secret manager. Do not commit filled environment files. Configure the isolated PostgreSQL schema using the repository's database tooling before starting the API.

In separate terminals, from the repository root:

```bash
# Isolated API
PORT=8080 pnpm --filter @workspace/api-server run dev

# Frontend
PORT=20180 pnpm --filter @workspace/bsv-dex run dev
```

The frontend development script builds and serves the static app. For the Vite development server, use `pnpm --filter @workspace/bsv-dex run dev:preview`. Set the frontend's `VITE_API_BASE` to your isolated API when appropriate. Keep the preview read-only and mainnet settlement disabled; do not assume a demo flag alone enforces this.

Local API health:

```bash
curl --fail --max-time 10 http://127.0.0.1:8080/api/health
```

### Configuration

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Isolated PostgreSQL connection; server-only |
| `PORT` | Application listener port |
| `VITE_API_BASE` | Frontend API base URL; public build configuration |
| `VITE_REOWN_PROJECT_ID` | Wallet connection project configuration; public build configuration |
| `EVM_WALLET_SECRET`, `EVM_RELAYER_KEY`, `EXCHANGE_HOT_WALLET_KEY` | Sensitive server-side wallet configuration; never expose to frontend builds |
| `*_RPC_URL` | Network-specific RPC configuration; check for credentials before logging |
| `STRIPE_SECRET_KEY`, provider API keys, webhook secrets | Sensitive integration configuration; use test-mode values locally |
| `FUTURES_ENABLED`, `NFT_ENABLED` | Feature configuration; leave unverified features disabled |

See [.env.example](.env.example) for the repository's variable names. Variables prefixed with `VITE_` may be embedded in public browser bundles. Never store private secrets in them.

## API overview

These are repository interface references, not statements that every deployed endpoint is enabled. Authentication and route-specific availability apply. Use read-only requests for operational checks; do not test financial writes against production.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Service health |
| GET | `/api/markets`, `/api/markets/:symbol` | Market discovery |
| GET | `/api/orderbook/:pair` | Order-book information |
| GET | `/api/external-swap/quote` | Provider and on-chain quotes |
| GET | `/api/external-swap/:swapId` | Swap status |
| GET | `/api/lifi/quote`, `/api/lifi/routes` | On-chain routing references |
| GET | `/api/lifi/chains`, `/api/lifi/tokens` | Provider chain/token catalog |
| GET | `/api/lifi/status`, `/api/lifi/supported` | Transaction status and pair coverage |
| GET | `/api/futures/markets`, `/api/futures/funding-rates` | External reference data |
| GET | `/api/futures/positions` | Read-only legacy history, labelled unfunded |
| GET | `/api/v1/bridge/status/:id` | Bridge status |
| GET | `/api/wallet/balance`, `/api/portfolio`, `/api/trades` | Wallet, portfolio and trade records |

Financial write endpoints include order placement/cancellation, swap execution, and HTLC lock/reveal/redeem. These require route-specific authorization, funding and settlement verification. Futures open/close remain disabled until their safety gates are satisfied.

## Build and verification

```bash
pnpm run typecheck
pnpm run test:security-dependencies
pnpm run test:capability-parity
pnpm --filter @workspace/api-server test
pnpm --filter orahdex-cloud-api check
pnpm --filter orahdex-cloud-api test
node --test scripts/cloudflare-deployment-gate.test.mjs
pnpm --filter @workspace/bsv-dex build
```

Frontend build output: `artifacts/bsv-dex/dist/public/`. These commands are repository scripts; a passing build alone does not prove security, wallet funding, or safe settlement.

## Deployment

The default GitHub branch is `Main`. The [Cloudflare Pages workflow](.github/workflows/cloudflare-pages.yml) builds and tests pull requests and Main pushes. Its production deployment step runs only on manual dispatch from `Main` with `confirm_production=true` and the required Cloudflare configuration.

- Production: [orahdex.com](https://orahdex.com).
- Preview: [orahdex-preview.pages.dev](https://orahdex-preview.pages.dev).
- CI: [GitHub Actions](https://github.com/aaurah/OrahDEX/actions).

A successful GitHub build is not a successful Cloudflare deployment. Check the deployed commit, deployment status, API reachability, authentication, SPA navigation and read-only preview isolation separately. Native Cloudflare Git integration can have independent deployment behavior; inspect it before changing production configuration. Do not enable mainnet settlement in staging.

## Security and responsible disclosure

Read [SECURITY.md](SECURITY.md) before reporting vulnerabilities or enabling new financial capabilities. The repository documents an [open historical database-exposure incident](docs/incident-dump-exposure.md); do not assume cleanup or credential rotation has been completed. Do not publish sensitive records in issues or pull requests.

Financial operations must fail closed when funding, chain state, exact amount or settlement cannot be verified. Reference prices must not be represented as executable liquidity, and legacy unfunded records must not be payable.

## Contributing and release history

- [Contribution guide](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Changelog](CHANGELOG.md)
- [Open issues](https://github.com/aaurah/OrahDEX/issues)
- [Pull requests](https://github.com/aaurah/OrahDEX/pulls)

## Copyright and license

Copyright (c) 2026 Aaurah.

OrahDEX is distributed under the [MIT License](LICENSE). Copyright notices and the license must be retained where required by those terms. Third-party software, assets and integrations retain their own applicable terms; see [NOTICE.md](NOTICE.md). No permission to impersonate an official OrahDEX service or use third-party branding is implied.
