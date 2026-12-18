# OrahDEX — The Universal Multi-Chain DEX

OrahDEX combines user-signed on-chain routes with server-managed settlement, internal-ledger, and hot-wallet payout paths. Custody depends on the feature and route; do not assume every OrahDEX flow is non-custodial.

Live at **[orahdex.com](https://orahdex.com)**

---

## What OrahDEX Covers

| Layer | Coverage |
|---|---|
| **DEX Aggregation** | 36 exchange aggregators across 69 chains |
| **Cross-Chain Bridges** | 34 bridge protocols |
| **EVM Chains** | 69 chains — Ethereum, Base, Arbitrum, Optimism, BNB, Polygon, Avalanche, and more |
| **Instant Swap Venues** | 6 integrated custodial swap venues |
| **Perpetual Futures** | Read-only external market references; OrahDEX execution is disabled |
| **Settlement Layer** | Route-specific; support depends on independently verified wallet settlement |
| **Wallets** | EVM, BSV, TRON, Bitcoin, Solana |

---

## Trading Pairs

OrahDEX discovers pairs from market APIs and swap providers. Counts and prices change over time. A listing or quote is not proof of executable order-book depth, wallet funding, or settlement.

| Source | Pairs | Unique Coins | Live Price |
|---|---|---|---|
| **Market references** | Varies by source | Varies by source | Only when a current priced response is available |
| **Swap providers** | Provider-dependent | Provider-dependent | Returned per provider quote |
| **Spot orderbook** | Enabled per verified pair and network | — | Not implied by market discovery |
| **Perpetual futures** | External Hyperliquid references only | — | No OrahDEX order execution |
| **On-chain routes** | Route-dependent | — | Requires a verified wallet-signing and settlement path |

**Quote currencies:** Shown per available market or provider route.

---

## Core Features

### Universal Swap Router
The router requests and ranks quotes from configured routes; provider availability and quote completeness vary:
- **Custodial route** — provider quotes and deposit-address swaps are available only when the selected provider supports the requested pair
- **Onchain route** — a connected wallet can sign supported transactions where the exact route is available; this does not describe internal-ledger or server-managed payout paths

Quotes are indicative. Compare final wallet-confirmed outputs and fees; OrahDEX does not claim on-chain routes consistently outperform custodial routes.

### Liquidity
OrahDEX liquidity deposits and withdrawals are currently disabled. No virtual or off-chain pool record represents live liquidity, funded deposits, or payable rewards.

### Perpetual Futures
- Read-only Hyperliquid reference prices and funding rates when that feed is available
- OrahDEX futures orders, margin, positions, and settlement are disabled
- External reference data is not an OrahDEX position or an executable order

### Spot Orderbook
- Market discovery shows current priced API and provider references; a listed pair is not proof of an executable orderbook route
- Wallet-funded orders require a verified, enabled settlement route for that exact pair and network
- Unavailable routes fail closed; provider quotes and displayed market prices do not represent escrow depth

### Cross-Chain Swaps
- Provider routes are separate from wallet-funded orderbook trading
- Pair availability and current quotes depend on the selected provider and network

### Cross-Chain Bridge
- Route-specific bridge and HTLC components exist for BTC / BSV / BCH / EVM / TRON
- Do not assume every listed chain has a trustless or live settlement path
- Verify the configured contract, funding, claim/refund, and recovery path for the exact route before use

### OrahDEX Onchain API
```
GET /api/lifi/quote?from=ETH&to=USDC&amount=1    — best onchain route + wallet-signable tx
GET /api/lifi/routes?from=USDC&to=ETH&amount=100 — up to 10 ranked route alternatives
GET /api/lifi/chains                              — 69 supported chains
GET /api/lifi/tokens?chain=arb                   — 1,252+ tokens per chain
GET /api/lifi/status?txHash=0x...&fromChainId=1  — post-swap tx tracking
GET /api/lifi/supported?from=WBTC&to=AVAX        — quick pair coverage check
```

### CopyVault
The copy-trading interface and API are present, but deposits, withdrawals, mirrored execution, and BSV OP_RETURN proofs have not been independently verified for live funds. Do not treat the feature as production-ready.

### P2P Market
P2P offer posting and fills are currently disabled because wallet funding, escrow settlement, and recovery are not verified. No demo offers are shown; older off-chain intents did not move funds and cannot be filled.

### OrahNFT
Social NFT marketplace — posts are BSV inscriptions permanently anchored on-chain. Tradeable creator coins for each profile.

### Multichain Wallet
- EVM: 69+ chains, WalletConnect compatible
- Native Android wallet creation and import are temporarily disabled; external wallet handoff remains separate from a connected native session
- Web passkey wallet access is separate from the native Android wallet
- TRON: full address and transaction support
- Bitcoin: native wallet connectivity
- Solana: integrated

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | React 18, Vite, TypeScript, Tailwind CSS, Radix UI, Zustand, TanStack Query |
| **Backend** | Node.js 20, Express 5, TypeScript, esbuild |
| **Database** | PostgreSQL via Drizzle ORM |
| **EVM** | viem 2.x, wagmi v3, WalletConnect v3, Solidity smart contracts |
| **AI** | GPT-4 (analysis), DALL-E (image generation) |
| **Charts** | Real-time candlestick charts, DEX screener, live pool data |
| **Payments** | Stripe fiat on-ramp |

---

## Architecture

```
orahdex/
├── artifacts/
│   ├── api-server/src/
│   │   ├── app.ts                     — Express setup + background service startup
│   │   ├── routes/
│   │   │   ├── index.ts               — All /api/* route registration
│   │   │   ├── externalSwap.ts        — Parallel custodial + onchain quotes
│   │   │   ├── futures.ts             — Perpetual futures engine
│   │   │   ├── bridge.ts              — Cross-chain bridge
│   │   │   ├── evmSettlement.ts       — HTLC session management
│   │   │   └── ...30+ more routes
│   │   └── lib/
│   │       ├── metaRouter.ts          — Multi-venue quote scoring engine
│   │       ├── liquidityBot.ts        — Genesis market-making
│   │       ├── priceUpdater.ts        — Sovereign price engine
│   │       ├── futuresProfitEngine.ts — Mark price, funding, liquidations
│   │       ├── selfHealing.ts         — guardedInterval worker engine
│   │       ├── htlcWatcher.ts         — Cross-chain atomic swap monitor
│   │       └── arbBot.ts              — Triangular arbitrage engine
│   └── bsv-dex/src/                   — React/Vite frontend
└── lib/
    └── db/src/schema/                 — Drizzle schema (source of truth)
```

### Swap Routing Flow
```
User swap request
       │
       ├── Custodial venues (parallel, scored by net USD output)
       │     6 venues competing simultaneously → best rate wins
       │     2,000,000+ pairs across 3,396 coins
       │
       └── Wallet-signed on-chain routes (where supported)
             69 chains × 36 DEX aggregators × 34 bridge protocols
             → returns wallet-signable transaction

Both quotes returned simultaneously → user chooses custodial or onchain
```

### Self-Healing Engine
All background services run via `guardedInterval()` — automatic lock release, failure tracking with exponential backoff, per-service health registry. `/api/health` returns structured status (healthy/degraded/stuck/dead) with 503 on critical failure.

---

## API Reference

### Swap & Quotes
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/external-swap/quote` | Best custodial + onchain quote in parallel |
| POST | `/api/external-swap/execute` | Execute swap |
| GET | `/api/external-swap/:swapId` | Live swap status |
| GET | `/api/lifi/quote` | Best onchain route + signed tx |
| GET | `/api/lifi/routes` | Up to 10 ranked routes |
| GET | `/api/lifi/chains` | 69 supported chains |
| GET | `/api/lifi/tokens` | Tokens by chain |
| GET | `/api/lifi/status` | Post-swap tx tracking |
| GET | `/api/lifi/supported` | Pair coverage check |

### Spot Trading
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/order/place` | Place limit/stop order |
| POST | `/api/order/cancel` | Cancel an order |
| GET | `/api/orderbook/:pair` | Orderbook depth |
| GET | `/api/markets` | Market discovery; listings and reference prices do not imply trade support |
| GET | `/api/markets/:symbol` | Single market data |

### Futures
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/futures/open` | Disabled until wallet funding and settlement are verified (503) |
| POST | `/api/futures/close` | Disabled until wallet funding and settlement are verified (503) |
| GET | `/api/futures/positions` | Read-only legacy history, labelled as unfunded simulation |
| GET | `/api/futures/funding-rates` | External reference data only; no OrahDEX settlement |
| GET | `/api/futures/markets` | External market references only; not orderbook depth |

### Bridge (HTLC)
| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/v1/bridge/lock` | Initiate atomic lock |
| POST | `/api/v1/bridge/reveal` | Reveal preimage |
| POST | `/api/v1/bridge/redeem` | Redeem locked funds |
| GET | `/api/v1/bridge/status/:id` | Check swap status |

### Wallet & Portfolio
| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/wallet/balance` | Multichain balances |
| GET | `/api/portfolio` | Portfolio summary |
| GET | `/api/trades` | Trade history |

---

## Getting Started

### Prerequisites
- Node.js 20+
- pnpm (`corepack enable`)
- PostgreSQL database

### Install
```bash
git clone https://github.com/aaurah/OrahDEX.git
cd OrahDEX
corepack pnpm install
```

### Run (Development)
```bash
# API server (port 8080)
PORT=8080 pnpm --filter @workspace/api-server run dev

# Frontend (port 20180)
PORT=20180 pnpm --filter @workspace/bsv-dex run dev
```

### Key Environment Variables

| Variable | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `ALCHEMY_API_KEY` | EVM RPC provider |
| `OPENAI_API_KEY` | AI image generation |
| `STRIPE_SECRET_KEY` | Fiat on-ramp |

---

## Security

- **Wallet and account data** — wallet addresses, order and withdrawal records, and administrative records may be stored or processed by the service
- **Custody varies by feature** — direct wallet-signed on-chain routes differ from internal-ledger and server-managed settlement or payout routes
- **Outbound requests** — paymail resolution validates and pins public HTTPS destinations; other integrations require their own review
- **Output rendering** — known AI portfolio output is sanitized before insertion; this is not a claim that every user-generated value is safe
- **Release checks** — run the project's security and dependency checks before each release

---

## Module Status

| Module | Status |
|---|---|
| Spot Orderbook | ⚠️ Only verified, enabled settlement pairs can be traded |
| Genesis VAMM | ⚠️ Not verified for live-fund trading |
| Universal Swap Router (custodial + onchain) | ⚠️ Provider quotes and wallet-signable routes depend on the exact pair and network |
| Onchain Routing | ⚠️ Provider catalog coverage does not mean every route is executable or verified |
| Custodial Venues | ⚠️ Quotes and pair availability depend on each provider; no fill or settlement is implied |
| Perpetual Futures | ⚠️ External references only; execution and background settlement are disabled |
| Cross-Chain Bridge (HTLC) | ⚠️ Route-specific; verify the route before use |
| Multichain Wallet | ⚠️ Route-specific support; native Android creation and import are disabled |
| CopyVault | ⚠️ Live-fund deposits, execution, and settlement are not independently verified |
| P2P Market | ⚠️ Posting and fills are disabled; saved records are read-only |
| OrahNFT | 🚧 In Progress |
| Fiat On-Ramp | ⚠️ Partial |

---

## License

MIT License — see [LICENSE](LICENSE) for details.
