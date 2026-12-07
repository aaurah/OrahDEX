# Independent OrahDEX read-only previews

These preview builds keep OrahDEX's full React routes and black/green layouts,
but they are not trading environments. The UI blocks wallet connection and
signing; the preview Wagmi config contains no connectors; APIs reject
credentials and all mutations. Do not add settlement secrets, production API
URLs, or live database URLs to these builds.

## GitHub Pages

The GitHub Pages build workflow runs only from `Main` and publishes to the
repository's single shared Pages site. A branch build cannot get a separate
Pages hostname with the current repository configuration. This work does not
publish the branch to that shared site or merge it to `Main`.

The `OrahDEX independent preview validation` workflow builds the complete
`/OrahDEX/` static app and uploads it as an artifact, without deploying Pages.
Download that artifact from the branch workflow run to inspect it. The public
Pages address remains `https://aaurah.github.io/OrahDEX/` and is not updated by
this branch. Publishing a separate Pages URL requires a separately configured
Pages site or a user-approved update to the shared Pages deployment.

## Cloudflare Pages

The existing `orahdex-preview` Pages project is configured for previews from
all branches, with `Main` as its production branch and automatic production
deploys disabled. The normal `pnpm --filter @workspace/bsv-dex build` command
detects Cloudflare's non-`Main` branch builds and switches to the read-only
entry point and isolated market API. It does not change production settings.

After the branch is pushed, Cloudflare Pages should build the branch as a
preview at:

`https://preview-independent-full-app.orahdex-preview.pages.dev`

The exact link is valid only after Cloudflare reports a successful preview
deployment for the branch. The isolated Worker is configured at:

`https://orahdex-preview-market-data.orahdex.workers.dev/api`

To run the isolated Worker locally:

```sh
cd artifacts/github-market-gateway
pnpm dlx wrangler@4 dev --config wrangler.toml
```

To deploy it, use an authorized Cloudflare session and this preview-only
configuration:

```sh
cd artifacts/github-market-gateway
pnpm dlx wrangler@4 deploy --config wrangler.toml
```

The config creates only the `orahdex-preview-market-data` Worker on its
`workers.dev` URL. It defines no routes, databases, secrets, or production
domain bindings. In the current deployed preview Worker, provider requests from
Cloudflare return `503`; `/api/health` and market requests are therefore not
working there yet. The source itself passes local tests against Kraken's public
API, but that does not verify Cloudflare runtime egress. Do not describe Cloudflare
market data as live until `/api/health` and `/api/markets?limit=1` succeed from
the deployed Worker. `POST /api/orders` and
`/api/markets/BTC%2FUSDT/orderbook` remain intentionally rejected.

## Termux Debian ARM64

The Termux backend is a small, separate read-only API. It does **not** start
the production API app, trading engines, bots, order relayers, or migrations.
It requires a dedicated local PostgreSQL database/user named
`orahdex_preview`, binds both servers to loopback, caches only public market
responses for four seconds, and never serves stale cache data after a provider
failure.

Use a Debian ARM64 environment with Node.js 20 or newer, pnpm 10.26.1, Git,
PostgreSQL, and (for remote access) `cloudflared` already available. The
hardware-specific setup has not been run in this workspace. On Debian, install
the base tools with `apt install git curl iproute2 nodejs npm postgresql postgresql-client`;
install or activate pnpm with Corepack below.

1. Clone the branch, install the locked dependencies, and build the read-only
   app for the local API:

   ```sh
   git clone --branch preview/independent-full-app https://github.com/aaurah/OrahDEX.git
   cd OrahDEX
   corepack enable
   corepack prepare pnpm@10.26.1 --activate
   pnpm install --frozen-lockfile
   BASE_PATH=/ VITE_ORAHDEX_READ_ONLY=true VITE_API_BASE=/api \
     pnpm --filter @workspace/bsv-dex build
   ```

2. Inspect local PostgreSQL clusters, then create a **separate** cluster on
   port 5433; do not reuse an existing database or the production cluster:

   ```sh
   pg_lsclusters
   PG_VERSION="$(ls /usr/lib/postgresql | sort -V | tail -1)"
   pg_createcluster --port 5433 --start "$PG_VERSION" orahdex_preview
   sudo -u postgres psql -p 5433 -d postgres
   ```

   If the Debian shell already runs as `root`, omit `sudo` from the previous
   command. In the PostgreSQL prompt, create a role and a database dedicated to this
   preview. Set a fresh 64-character hex password with `\password`, which
   prompts without echoing it:

   ```sql
   CREATE ROLE orahdex_preview LOGIN;
   \password orahdex_preview
   CREATE DATABASE orahdex_preview OWNER orahdex_preview;
   \q
   ```

   PostgreSQL's default local `listen_addresses` should remain loopback-only;
   confirm with `ss -ltnp | grep 5433` and stop if it is listening publicly.
   Do not point this preview at `DATABASE_URL`.

3. In the preview terminal, enter the password privately and start the
   supervised services:

   ```sh
    read -rsp "Fresh preview-only database password: " PREVIEW_DB_PASSWORD
   printf '\n'
    export PREVIEW_DATABASE_URL="postgresql://orahdex_preview:${PREVIEW_DB_PASSWORD}@127.0.0.1:5433/orahdex_preview?sslmode=disable"
   unset PREVIEW_DB_PASSWORD
   PREVIEW_API_PORT=8080 PREVIEW_WEB_PORT=20180 \
     pnpm --filter @workspace/api-server exec node preview-supervisor.mjs
   ```

   Check `http://127.0.0.1:20180/ready` and
   `http://127.0.0.1:20180/api/health`. The first becomes ready only after the
   API's `/api/ping` succeeds against the local database. The supervisor
   restarts a failed API or static server with backoff. Press Ctrl-C to stop.

4. For temporary remote viewing, expose only the web port using a free
   Cloudflare Quick Tunnel. If `cloudflared` is already installed, run:

   ```sh
   cloudflared tunnel --url http://127.0.0.1:20180
   ```

   Use the random HTTPS URL printed by the command. It changes when the tunnel
   restarts. Do not expose ports `5432` or `8080`; only `20180` is the web
   entry. Quick Tunnels are temporary and are not an uptime service.

5. Ollama is optional and not required by the app. If already installed and
   appropriate for the device, bind it locally only:

   ```sh
   OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NUM_PARALLEL=1 \
     OLLAMA_MAX_LOADED_MODELS=1 ollama serve
   ```

    In a second terminal, set `PREVIEW_OLLAMA_PROBE=true` before starting the
    supervisor to include real installed-model readiness in `/api/health`.
    Optionally set `PREVIEW_OLLAMA_MODEL` to an exact name shown by `ollama
    list`; the status reports a missing selected model without failing app
    readiness. `PREVIEW_OLLAMA_URL` is optional and accepts loopback URLs only.
    The UI does not send prompts to Ollama, and the preview downloads no models.

## Market-data boundary

The shared adapter reads current Kraken public spot markets, candles, and
recent trades. Termux invokes this adapter in-process and calls Kraken directly;
it does not depend on Cloudflare Worker egress. GitHub Pages and Cloudflare
Pages call the same allowlisted read-only adapter in the browser; it contacts
only Kraken's public market endpoints and requires their CORS response. The
separately deployed preview Worker currently returns `503` for upstream
requests, but the full static app does not rely on that Worker path. Every
successful response is source-labelled. Perpetual-market data is not configured.
Unsupported venue filters return an error; order-book requests return `501`
because the preview has no executable book. There is no synthetic depth,
guessed price, order fill, wallet balance, or settlement confirmation. Termux
stores only short-lived public market JSON in its own local preview database.
