import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { superviseApi } from "../../scripts/api-supervisor.mjs";
import { isProbeRoot, isReadinessPath, startingBody } from "./src/lib/healthProbe.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));

/**
 * Used by the managed API artifact in production, independent of start.mjs.
 *
 * This parent binds the public port immediately and proxies to the API child
 * on an internal port. Before this, nothing listened until the child bound
 * its placeholder, so Replit's publish healthcheck hit a dead port and
 * logged "healthcheck failed ... returned status 500" for /, /api, /v1,
 * /docs and /rpc on every publish.
 *
 * Truthfulness: while the child is not ready, only the bare probe roots
 * (which return 200 once Express loads) answer 200 with an explicit
 * {status:"starting", ready:false} liveness body. Readiness paths
 * (/api/healthz, /api/ping) and every real API/trading route stay 503
 * until the supervisor's real 204 ping succeeds — trading gates are never
 * masked as ready.
 */
export function runSupervisedApi({
  entryFile = path.join(directory, "dist/index.mjs"),
  env = process.env,
  options = {},
} = {}) {
  const heap = Number(env.API_MAX_OLD_SPACE_MB ?? "1024");
  const port = Number(env.PORT ?? "8080");
  if (!Number.isSafeInteger(heap) || heap < 512 || heap > 16_384) {
    throw Error("API_MAX_OLD_SPACE_MB must be an integer between 512 and 16384.");
  }
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw Error("Invalid API port.");
  const internalPort = env.API_INTERNAL_PORT !== undefined
    ? Number(env.API_INTERNAL_PORT)
    : (port < 65_535 ? port + 1 : port - 1);
  if (!Number.isSafeInteger(internalPort) || internalPort < 1 || internalPort > 65_535 || internalPort === port) {
    throw Error("Invalid API internal port.");
  }

  const log = options.log ?? console;
  let api;
  let stopped = false;

  function starting(req, res) {
    if (isProbeRoot(req.method, req.url)) {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(startingBody());
      return;
    }
    res.writeHead(503, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Retry-After": "5",
    });
    res.end(JSON.stringify({
      error: "API is starting. No new transaction should be started.",
      code: "API_NOT_READY",
      status: "starting",
      ready: false,
    }));
  }

  const server = http.createServer((req, res) => {
    if (!api?.ready) {
      req.resume();
      starting(req, res);
      return;
    }
    const forwardedFor = [req.headers["x-forwarded-for"], req.socket.remoteAddress]
      .filter(Boolean)
      .join(", ");
    const proxyReq = http.request({
      hostname: "127.0.0.1",
      port: internalPort,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        "x-forwarded-for": forwardedFor,
        "x-forwarded-host": req.headers["x-forwarded-host"] ?? req.headers.host ?? `localhost:${port}`,
        "x-forwarded-proto": req.headers["x-forwarded-proto"] ?? "http",
      },
    }, proxyRes => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    });
    proxyReq.on("error", err => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      // Readiness raced a child restart: probe roots stay liveness-only,
      // readiness stays 503, real routes get a truthful 502.
      if (isProbeRoot(req.method, req.url) || isReadinessPath(req.url)) {
        starting(req, res);
      } else {
        log.error("[api-supervisor] API proxy error:", err.message);
        res.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "API unavailable", code: "API_UNAVAILABLE" }));
      }
    });
    req.on("aborted", () => proxyReq.destroy());
    res.on("close", () => { if (!res.writableEnded) proxyReq.destroy(); });
    // No proxy timeout: SSE streams and long receipt-wait POSTs are
    // legitimate; the API's own request timeout bounds non-streaming work.
    req.pipe(proxyReq, { end: true });
  });

  api = superviseApi({
    ...options,
    command: process.execPath,
    args: ["--enable-source-maps", `--max-old-space-size=${heap}`, "--expose-gc", entryFile],
    cwd: directory,
    env: {
      ...env,
      PORT: String(internalPort),
      NODE_ENV: env.NODE_ENV ?? "production",
      // Router -> this loopback proxy -> API: two trusted hops so req.ip
      // (rate limiting) still resolves to the real client.
      TRUST_PROXY_HOPS: env.TRUST_PROXY_HOPS ?? "2",
    },
    port: internalPort,
  });

  const manager = {
    get pid() { return api.pid; },
    get ready() { return api.ready; },
    port,
    internalPort,
    server,
    stop() {
      if (stopped) return;
      stopped = true;
      server.closeAllConnections?.();
      server.close(() => {});
      api.stop();
    },
  };

  server.on("error", err => {
    log.error("[api-supervisor] health proxy failed to bind:", err.message);
    manager.stop();
  });
  server.listen(port, "0.0.0.0", () => {
    log.info?.(`[api-supervisor] health proxy listening on port ${port}, API internal port ${internalPort}`);
  });
  return manager;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const api = runSupervisedApi();
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    api.stop();
    // The supervisor allows five seconds for graceful shutdown before SIGKILL.
    setTimeout(() => process.exit(0), 6_000);
  });
}
