import http from "node:http";
import { spawn } from "node:child_process";

export function probeApi(port, timeoutMs = 2_000) {
  return new Promise(resolve => {
    let settled = false;
    const finish = ready => { if (!settled) { settled = true; clearTimeout(deadline); resolve(ready); } };
    const request = http.get({ hostname: "127.0.0.1", port, path: "/api/ping", agent: false }, response => {
      response.resume();
      finish(response.statusCode === 204);
    });
    const deadline = setTimeout(() => { request.destroy(); finish(false); }, timeoutMs);
    request.on("error", () => finish(false));
  });
}

/** Runs in the parent process: a blocked API cannot block this health timer. */
export function superviseApi({
  command, args, cwd, env, port, onReady = () => {}, log = console,
  intervalMs = 5_000, timeoutMs = 2_000, startupMs = 120_000,
  failureLimit = 3, killAfterMs = 5_000, backoffMs = 1_000,
}) {
  let child, timer, retryTimer, killTimer, stopped = false, checking = false;
  let ready = false, booted = false, restarting = false;
  let failures = 0, startedAt = 0, generation = 0, crashes = 0;
  const setReady = value => { ready = value; onReady(value); };
  function terminate() {
    if (!child) return;
    clearTimeout(killTimer);
    const target = child;
    target.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (child === target && target.exitCode === null && target.signalCode === null) target.kill("SIGKILL");
    }, killAfterMs);
  }
  function launch() {
    if (stopped) return;
    failures = 0; booted = false; restarting = false; startedAt = Date.now(); generation++;
    setReady(false);
    const proc = spawn(command, args, { cwd, env, stdio: "inherit" });
    child = proc;
    proc.once("error", error => log.error("[api-supervisor] spawn failed:", error.message));
    // `close` also fires after spawn errors, where `exit` is not guaranteed.
    proc.once("close", (code, signal) => {
      if (child !== proc) return;
      clearTimeout(killTimer);
      child = undefined; setReady(false);
      if (stopped) return;
      if (Date.now() - startedAt > 300_000) crashes = 0;
      const delay = Math.min(30_000, backoffMs * 2 ** Math.min(crashes++, 5));
      log.warn(`[api-supervisor] API exited (${code ?? signal}); retrying in ${delay}ms`);
      retryTimer = setTimeout(launch, delay);
    });
  }
  async function check() {
    if (stopped || checking || restarting || !child) return;
    checking = true;
    const checkedGeneration = generation;
    try {
      const healthy = await probeApi(port, timeoutMs);
      if (stopped || checkedGeneration !== generation || !child) return;
      if (healthy) {
        booted = true; failures = 0; setReady(true);
        return;
      }
      setReady(false);
      failures++;
      // A real 204 is required: the API's startup placeholder is not ready.
      if ((booted || Date.now() - startedAt >= startupMs) && failures >= failureLimit) {
        restarting = true;
        log.error("[api-supervisor] API ping stopped responding; restarting API only; settlement proofs remain durable");
        terminate();
      }
    } finally { checking = false; }
  }
  timer = setInterval(() => {
    void check().catch(error => log.error("[api-supervisor] probe error:", error.message));
  }, intervalMs);
  launch();
  return {
    get pid() { return child?.pid; },
    get ready() { return ready; },
    stop() {
      stopped = true; setReady(false);
      clearInterval(timer); clearTimeout(retryTimer);
      terminate();
    },
  };
}
