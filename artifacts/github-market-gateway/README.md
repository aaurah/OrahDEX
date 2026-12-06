# GitHub Pages public market gateway

`worker.mjs` is deployed as `orahdex-github-markets` on Cloudflare Workers with
compatibility date `2026-11-23`. The GitHub Pages build uses its `/api` origin.

The Worker forwards only listed public GET/HEAD market and status routes to the
live Replit API. It does not forward cookies or authorization headers, and it
rejects order, wallet, admin and mutation routes. GitHub Pages sends app flows
such as trade and swap to `orahdex.com`.

Run `node --test worker.test.mjs` before changing the route boundary. For a
runtime check, use Wrangler's local `dev` command and the same compatibility
date, then request `/api/markets?limit=1` with
`Origin: https://aaurah.github.io`.
