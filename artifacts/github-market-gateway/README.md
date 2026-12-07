# OrahDEX public read-only preview market gateway

`worker.mjs` is the shared, stateless read-only adapter used by the isolated
`orahdex-preview-market-data` Worker, Termux preview API, and static preview
browser builds. It reads public Kraken spot tickers, paged listings, candles,
and aggregate trades. It has no database, secrets, account bindings, or wallet
connectors.

The Worker never proxies through the Replit API and never returns fabricated
order books, swap quotes, or fills. Unsupported venue filters return an explicit
error. Perpetual markets and unsupported candle intervals return explicit
errors. All non-market routes, credentials, and mutations are rejected.

The deployed Worker currently returns `503` when it tries to reach its upstream
provider. Static Pages do not depend on that Worker: they run this same adapter
in-browser and call Kraken's allowlisted CORS-enabled public endpoints. Termux
runs it in-process on the local read-only API. Run `node --test worker.test.mjs`
before changing the route boundary. Use `wrangler.toml` to run locally or deploy
only this isolated preview Worker.
