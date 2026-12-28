import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { superviseApi, probeApi } from "./api-supervisor.mjs";
import { runSupervisedApi } from "../artifacts/api-server/run-supervised.mjs";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw Error("Timed out waiting for test process");
    await delay(15);
  }
}
async function port() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const result = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return result;
}
const quiet = { warn() {}, error() {} };

test("probe requires a real 204, never a startup page or timeout", async () => {
  let status = 200, hang = false;
  const server = http.createServer((req, res) => { if (!hang) { res.writeHead(status); res.end(); } });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const target = server.address().port;
    assert.equal(await probeApi(target, 50), false);
    status = 204;
    assert.equal(await probeApi(target, 50), true);
    hang = true;
    assert.equal(await probeApi(target, 50), false);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test("independent supervisor kills a CPU-frozen child and starts exactly one replacement", async () => {
  const target = await port();
  const states = [], pids = new Set();
  const childScript = `
    const http=require('node:http');
    process.on('SIGUSR2',()=>{while(true){}});
    http.createServer((req,res)=>{res.writeHead(204);res.end();}).listen(${target},'127.0.0.1');
  `;
  const manager = superviseApi({
    command: process.execPath, args: ["-e", childScript], env: {}, port: target,
    intervalMs: 35, timeoutMs: 30, startupMs: 1_500, failureLimit: 2,
    killAfterMs: 45, backoffMs: 20, log: quiet,
    onReady: ready => states.push(ready),
  });
  try {
    await until(() => manager.ready);
    const old = manager.pid; pids.add(old);
    process.kill(old, "SIGUSR2");
    await until(() => !manager.ready);
    await until(() => manager.ready && manager.pid !== old);
    pids.add(manager.pid);
    assert.equal(pids.size, 2);
    assert.throws(() => process.kill(old, 0), /ESRCH/);
    assert.ok(states.includes(false));
  } finally {
    const pid = manager.pid;
    manager.stop();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  }
});

test("startup grace does not restart a booting API that has not become ready", async () => {
  const target = await port();
  const manager = superviseApi({
    command: process.execPath,
    args: ["-e", `setTimeout(()=>require('node:http').createServer((q,r)=>{r.writeHead(204);r.end()}).listen(${target},'127.0.0.1'),250)`],
    env: {}, port: target, intervalMs: 25, timeoutMs: 20,
    startupMs: 1_500, failureLimit: 2, killAfterMs: 50, log: quiet,
  });
  const initialPid = manager.pid;
  try {
    await delay(150);
    assert.equal(manager.pid, initialPid);
    assert.equal(manager.ready, false);
    await until(() => manager.ready);
    assert.equal(manager.pid, initialPid);
  } finally {
    manager.stop();
    await until(() => { try { process.kill(initialPid, 0); return false; } catch { return true; } });
  }
});

test("a failed spawn retries without leaving a permanently dead supervisor", async () => {
  let retries = 0;
  const manager = superviseApi({
    command: "/nonexistent-orahdex-test-binary", args: [], env: {},
    port: await port(), intervalMs: 25, backoffMs: 10,
    log: { error() {}, warn() { retries++; } },
  });
  try {
    await until(() => retries >= 2);
    assert.equal(manager.ready, false);
  } finally { manager.stop(); }
});

test("frontend serves explicit readiness and blocks API traffic while the supervised API is unavailable", async () => {
  const target = await port(), apiPort = await port();
  const backend = http.createServer((req, res) => { res.writeHead(204); res.end(); });
  backend.listen(apiPort, "127.0.0.1"); await once(backend, "listening");
  const child = spawn(process.execPath, ["artifacts/bsv-dex/serve-static.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: { PORT: String(target), API_PORT: String(apiPort) },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const get = path => fetch(`http://127.0.0.1:${target}${path}`, { signal: AbortSignal.timeout(1_000) });
  try {
    await until(asyncReady, 3_000);
    assert.equal((await get("/ready")).status, 503);
    assert.equal((await get("/api/ping")).status, 503);
    // Publish healthcheck roots: liveness-only 200 "starting, ready:false"
    // while the API boots — never a 500, never claimed ready.
    for (const root of ["/api", "/api/", "/v1", "/docs", "/rpc"]) {
      const probe = await get(root);
      assert.equal(probe.status, 200, root);
      assert.deepEqual(await probe.json(), { ok: false, status: "starting", ready: false });
    }
    assert.equal((await get("/api/healthz")).status, 503, "readiness stays truthful");
    assert.equal((await get("/api/orders")).status, 503, "trading routes stay blocked");
    assert.equal((await (await get("/health")).json()).apiReady, false);
    child.send({ type: "api-readiness", ready: true });
    await delay(40);
    assert.equal((await get("/ready")).status, 200);
    assert.equal((await get("/api/ping")).status, 204);
    child.send({ type: "api-readiness", ready: false });
    await delay(40);
    assert.equal((await get("/api/orders")).status, 503);
    assert.equal((await get("/api/ping")).status, 503);
    child.send({ type: "api-readiness", ready: true });
    await delay(40);
    backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    assert.equal((await get("/api/ping")).status, 503, "connection refusal must never be reported healthy");
  } finally {
    const exited = once(child, "exit");
    child.kill("SIGTERM"); await exited;
    if (backend.listening) {
      backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve));
    }
  }
  async function asyncReady() { try { await get("/health"); return true; } catch { return false; } }
});

test("managed production entry point supervises its API child with production memory flags", async () => {
  const target = await port();
  const manager = runSupervisedApi({
    entryFile: fileURLToPath(new URL("./fixtures/supervisor-api-child.mjs", import.meta.url)),
    env: { PORT: String(target) },
    options: { intervalMs: 35, timeoutMs: 30, startupMs: 1_500, failureLimit: 2,
      killAfterMs: 45, backoffMs: 20, log: quiet },
  });
  try {
    await until(() => manager.ready);
    const info = await (await fetch(`http://127.0.0.1:${target}/meta`)).json();
    assert.equal(info.environment, "production");
    assert.equal(info.gcEnabled, true);
    const old = manager.pid;
    process.kill(old, "SIGUSR2");
    await until(() => manager.ready && manager.pid !== old);
    assert.throws(() => process.kill(old, 0), /ESRCH/);
    const manifest = await readFile(new URL("../artifacts/api-server/.replit-artifact/artifact.toml", import.meta.url), "utf8");
    assert.match(manifest, /args = \["node", "artifacts\/api-server\/run-supervised.mjs"\]/);
  } finally {
    const pid = manager.pid;
    manager.stop();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  }
});

test("supervised entry binds the public port immediately: probe roots 200-starting, readiness/trading 503 until real ping", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(`${tmpdir()}/orahdex-health-`);
  const entry = `${dir}/slow-api.mjs`;
  await writeFile(entry, `
    import http from "node:http";
    setTimeout(() => {
      http.createServer((req, res) => {
        if (req.url === "/api/ping") { res.writeHead(204); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ real: true, url: req.url, forwardedFor: req.headers["x-forwarded-for"] ?? null }));
      }).listen(Number(process.env.PORT), "127.0.0.1");
    }, 600);
  `);
  const target = await port();
  const manager = runSupervisedApi({
    entryFile: entry,
    env: { PORT: String(target) },
    options: { intervalMs: 35, timeoutMs: 30, startupMs: 5_000, failureLimit: 2, killAfterMs: 50, backoffMs: 20, log: quiet },
  });
  const get = path => fetch(`http://127.0.0.1:${target}${path}`, { signal: AbortSignal.timeout(2_000) });
  try {
    // Port answers immediately, before the child even listens.
    await until(async () => { try { await get("/api"); return true; } catch { return false; } }, 3_000);
    assert.equal(manager.ready, false);
    for (const root of ["/", "/api", "/v1", "/docs", "/rpc"]) {
      const probe = await get(root);
      assert.equal(probe.status, 200, root);
      assert.deepEqual(await probe.json(), { ok: false, status: "starting", ready: false });
    }
    assert.equal((await get("/api/healthz")).status, 503);
    assert.equal((await get("/api/ping")).status, 503);
    assert.equal((await get("/api/orders")).status, 503);
    const post = await fetch(`http://127.0.0.1:${target}/api/orders`, { method: "POST", signal: AbortSignal.timeout(2_000) });
    assert.equal(post.status, 503, "writes never masked as ready");

    await until(() => manager.ready, 5_000);
    assert.equal((await get("/api/ping")).status, 204);
    const real = await (await get("/api")).json();
    assert.equal(real.real, true, "probe root proxies to the real API once ready");
    assert.match(real.forwardedFor, /127\.0\.0\.1/, "client IP forwarded for rate limiting");
  } finally {
    const pid = manager.pid;
    manager.stop();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    await until(async () => { try { await get("/api"); return false; } catch { return true; } }, 3_000);
  }
});
